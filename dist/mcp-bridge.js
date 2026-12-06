#!/usr/bin/env node
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { JCODE_DIR, getPackageVersion } from "./lib/paths.js";
import { buildT3HeadersMap, readBridgeStateFromPath, } from "./lib/mcp-state.js";
const BRIDGE_STATE_PATH = process.env.JCODE_T3_BRIDGE_STATE_PATH || path.join(JCODE_DIR, "t3-mcp-bridge.json");
function parseTimeoutEnv(name, fallbackMs) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "")
        return fallbackMs;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackMs;
}
const META_TIMEOUT_MS = parseTimeoutEnv("MCP_BRIDGE_META_TIMEOUT_MS", 30_000);
const CALL_TIMEOUT_MS = parseTimeoutEnv("MCP_BRIDGE_CALL_TIMEOUT_MS", 600_000);
const PACKAGE_VERSION = getPackageVersion();
function buildTimeoutSignal(timeoutMs) {
    return timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
}
function isMetaMethod(method) {
    if (!method)
        return true;
    return (method === "initialize" ||
        method === "notifications/initialized" ||
        method === "ping" ||
        method.endsWith("/list"));
}
function getTimeoutForMethod(method) {
    return isMetaMethod(method) ? META_TIMEOUT_MS : CALL_TIMEOUT_MS;
}
function writeOut(msg) {
    try {
        process.stdout.write(`${JSON.stringify(msg)}\n`);
    }
    catch { }
}
function respondError(id, message, code = -32603) {
    if (id === undefined || id === null)
        return;
    writeOut({ jsonrpc: "2.0", id, error: { code, message } });
}
function splitCompleteSseBlocks(buffer) {
    const blocks = [];
    let remaining = buffer;
    for (;;) {
        const match = /\r?\n\r?\n/.exec(remaining);
        if (!match || match.index === undefined)
            break;
        blocks.push(remaining.slice(0, match.index));
        remaining = remaining.slice(match.index + match[0].length);
    }
    return { blocks, rest: remaining };
}
function parseSseBlock(block) {
    let eventName = "message";
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(":"))
            continue;
        const colonIdx = rawLine.indexOf(":");
        const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
        const rawValue = colonIdx === -1 ? "" : rawLine.slice(colonIdx + 1);
        const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
        if (field === "event") {
            eventName = value || "message";
        }
        else if (field === "data") {
            dataLines.push(value);
        }
    }
    if (dataLines.length === 0)
        return null;
    return { event: eventName, data: dataLines.join("\n") };
}
async function consumeSseStream(res, onEvent) {
    if (!res.body) {
        const text = await res.text().catch(() => "");
        for (const block of text.split(/\r?\n\r?\n/)) {
            const ev = parseSseBlock(block);
            if (ev)
                onEvent(ev);
        }
        return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            const { blocks, rest } = splitCompleteSseBlocks(buffer);
            buffer = rest;
            for (const block of blocks) {
                const ev = parseSseBlock(block);
                if (ev)
                    onEvent(ev);
            }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
            for (const block of buffer.split(/\r?\n\r?\n/)) {
                const ev = parseSseBlock(block);
                if (ev)
                    onEvent(ev);
            }
        }
    }
    finally {
        try {
            reader.releaseLock();
        }
        catch { }
    }
}
function parseSseJsonPayloads(data) {
    const trimmed = data.trim();
    if (!trimmed || trimmed === "[DONE]")
        return [];
    try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : [parsed];
    }
    catch {
        return [];
    }
}
async function consumeMcpHttpResponse(res, onPayload) {
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/event-stream")) {
        await consumeSseStream(res, (ev) => {
            for (const payload of parseSseJsonPayloads(ev.data)) {
                onPayload(payload);
            }
        });
        return;
    }
    const text = await res.text();
    if (!text.trim())
        return;
    try {
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list)
            onPayload(item);
    }
    catch { }
}
// Primary T3 Code Streamable HTTP session state
let mcpSessionId = null;
let mcpProtocolVersion = null;
let initNegotiatedKey = null;
let primaryUpstreamCapabilities = null;
let primarySseAbort = null;
let primarySseKey = null;
function stopPrimaryNotificationStream() {
    if (primarySseAbort) {
        try {
            primarySseAbort.abort();
        }
        catch { }
        primarySseAbort = null;
    }
    primarySseKey = null;
}
function buildPrimaryHeaders(state, accept, includeContentType) {
    const customHeaders = buildT3HeadersMap(state);
    const headers = {
        ...customHeaders,
        accept,
    };
    if (includeContentType)
        headers["content-type"] = "application/json";
    if (mcpSessionId)
        headers["mcp-session-id"] = mcpSessionId;
    if (mcpProtocolVersion)
        headers["mcp-protocol-version"] = mcpProtocolVersion;
    return headers;
}
async function postToPrimary(state, bodyStr, timeoutMs) {
    const res = await fetch(state.endpoint, {
        method: "POST",
        headers: buildPrimaryHeaders(state, "application/json, text/event-stream", true),
        body: bodyStr,
        signal: buildTimeoutSignal(timeoutMs),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid)
        mcpSessionId = sid;
    return res;
}
function maybeStartPrimaryNotificationStream(state) {
    if (!state.endpoint || !mcpSessionId)
        return;
    const key = `${state.endpoint}|${mcpSessionId}`;
    if (primarySseKey === key && primarySseAbort && !primarySseAbort.signal.aborted) {
        return;
    }
    stopPrimaryNotificationStream();
    const ac = new AbortController();
    primarySseAbort = ac;
    primarySseKey = key;
    void (async () => {
        try {
            const res = await fetch(state.endpoint, {
                method: "GET",
                headers: buildPrimaryHeaders(state, "text/event-stream", false),
                signal: ac.signal,
            });
            if (!res.ok) {
                await res.body?.cancel().catch(() => { });
                return;
            }
            const ct = (res.headers.get("content-type") || "").toLowerCase();
            if (!ct.includes("text/event-stream")) {
                await res.body?.cancel().catch(() => { });
                return;
            }
            await consumeSseStream(res, (ev) => {
                for (const payload of parseSseJsonPayloads(ev.data)) {
                    if (payload.method && payload.id === undefined) {
                        if (payload.method === "notifications/tools/list_changed") {
                            toolRouteMap.clear();
                        }
                        writeOut(payload);
                    }
                }
            });
        }
        catch {
            // Best-effort notification stream: ignore 405/404/406/abort/network drops cleanly
        }
        finally {
            if (primarySseAbort === ac) {
                primarySseAbort = null;
                primarySseKey = null;
            }
        }
    })();
}
function getEndpointSessionKey(state) {
    return JSON.stringify([state.endpoint, buildT3HeadersMap(state)]);
}
async function ensurePrimaryInitialized(state) {
    if (!state.endpoint)
        return;
    const key = getEndpointSessionKey(state);
    if (initNegotiatedKey === key)
        return;
    stopPrimaryNotificationStream();
    mcpSessionId = null;
    primaryUpstreamCapabilities = null;
    const initBody = JSON.stringify({
        jsonrpc: "2.0",
        id: "__bridge_init__",
        method: "initialize",
        params: {
            protocolVersion: mcpProtocolVersion || "2025-03-26",
            capabilities: {},
            clientInfo: { name: "jcode-t3-mcp-bridge", version: PACKAGE_VERSION },
        },
    });
    const res = await postToPrimary(state, initBody, META_TIMEOUT_MS);
    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`T3 Code MCP initialize HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    await consumeMcpHttpResponse(res, (payload) => {
        const result = payload.result;
        if (result?.protocolVersion)
            mcpProtocolVersion = result.protocolVersion;
        if (result?.capabilities && typeof result.capabilities === "object") {
            primaryUpstreamCapabilities = result.capabilities;
        }
    });
    await postToPrimary(state, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), META_TIMEOUT_MS)
        .then((r) => r.body?.cancel().catch(() => { }))
        .catch(() => { });
    initNegotiatedKey = key;
    maybeStartPrimaryNotificationStream(state);
}
async function requestPrimary(state, msg, timeoutMs) {
    await ensurePrimaryInitialized(state);
    const bodyStr = JSON.stringify(msg);
    let res = await postToPrimary(state, bodyStr, timeoutMs);
    if (!res.ok && (res.status === 400 || res.status === 404) && mcpSessionId) {
        await res.body?.cancel().catch(() => { });
        initNegotiatedKey = null;
        await ensurePrimaryInitialized(state);
        res = await postToPrimary(state, bodyStr, timeoutMs);
    }
    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`T3 Code MCP HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    maybeStartPrimaryNotificationStream(state);
    const payloads = [];
    await consumeMcpHttpResponse(res, (payload) => {
        const result = payload.result;
        if (result?.protocolVersion)
            mcpProtocolVersion = result.protocolVersion;
        payloads.push(payload);
    });
    return payloads;
}
function sanitizeServerPrefix(name) {
    const cleaned = name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "");
    return cleaned || "mcp";
}
class UpstreamHttpClient {
    serverName;
    signature;
    url;
    headers;
    sessionId = null;
    protocolVersion = "2025-03-26";
    initialized = false;
    reqSeq = 0;
    constructor(server, signature) {
        this.serverName = server.name;
        this.signature = signature;
        this.url = server.url;
        this.headers = server.headers ? { ...server.headers } : {};
    }
    buildHeaders() {
        const out = {
            ...this.headers,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        };
        if (this.sessionId)
            out["mcp-session-id"] = this.sessionId;
        if (this.protocolVersion)
            out["mcp-protocol-version"] = this.protocolVersion;
        return out;
    }
    async post(body, timeoutMs) {
        const res = await fetch(this.url, {
            method: "POST",
            headers: this.buildHeaders(),
            body: JSON.stringify(body),
            signal: buildTimeoutSignal(timeoutMs),
        });
        const sid = res.headers.get("mcp-session-id");
        if (sid)
            this.sessionId = sid;
        return res;
    }
    async ensureInitialized() {
        if (this.initialized)
            return;
        this.sessionId = null;
        const initId = `extra_init_${++this.reqSeq}`;
        const res = await this.post({
            jsonrpc: "2.0",
            id: initId,
            method: "initialize",
            params: {
                protocolVersion: this.protocolVersion,
                capabilities: {},
                clientInfo: { name: "jcode-t3-mcp-bridge", version: PACKAGE_VERSION },
            },
        }, META_TIMEOUT_MS);
        if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
        }
        await consumeMcpHttpResponse(res, (payload) => {
            const pv = payload.result?.protocolVersion;
            if (typeof pv === "string" && pv)
                this.protocolVersion = pv;
        });
        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, META_TIMEOUT_MS)
            .then((r) => r.body?.cancel().catch(() => { }))
            .catch(() => { });
        this.initialized = true;
    }
    async sendRequest(method, params, timeoutMs) {
        await this.ensureInitialized();
        const id = `extra_${++this.reqSeq}`;
        const body = { jsonrpc: "2.0", id, method, params };
        let res = await this.post(body, timeoutMs);
        if (!res.ok && (res.status === 400 || res.status === 404) && this.sessionId) {
            await res.body?.cancel().catch(() => { });
            this.initialized = false;
            await this.ensureInitialized();
            res = await this.post(body, timeoutMs);
        }
        if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
        }
        let matched = null;
        await consumeMcpHttpResponse(res, (payload) => {
            if (payload.id === id) {
                matched = payload;
            }
            else if (payload.method && payload.id === undefined) {
                writeOut(payload);
            }
        });
        if (!matched) {
            throw new Error(`Empty response from HTTP MCP server "${this.serverName}"`);
        }
        return matched;
    }
    async listTools() {
        const resp = await this.sendRequest("tools/list", {}, META_TIMEOUT_MS);
        if (resp.error) {
            throw new Error(resp.error.message || "tools/list error");
        }
        const tools = resp.result?.tools;
        return Array.isArray(tools) ? tools : [];
    }
    async callTool(toolName, args) {
        return await this.sendRequest("tools/call", { name: toolName, arguments: args ?? {} }, CALL_TIMEOUT_MS);
    }
    close() {
        this.initialized = false;
        this.sessionId = null;
    }
}
class UpstreamSseClient {
    serverName;
    signature;
    url;
    headers;
    postEndpoint = null;
    abortController = null;
    initialized = false;
    initPromise = null;
    reqSeq = 0;
    pending = new Map();
    constructor(server, signature) {
        this.serverName = server.name;
        this.signature = signature;
        this.url = server.url;
        this.headers = server.headers ? { ...server.headers } : {};
    }
    rejectAll(err) {
        for (const [id, entry] of this.pending.entries()) {
            if (entry.timer)
                clearTimeout(entry.timer);
            entry.reject(err);
            this.pending.delete(id);
        }
    }
    resolvePending(msg) {
        if (msg.id === undefined || msg.id === null)
            return;
        const entry = this.pending.get(msg.id);
        if (!entry)
            return;
        this.pending.delete(msg.id);
        if (entry.timer)
            clearTimeout(entry.timer);
        entry.resolve(msg);
    }
    async connectStream() {
        this.close();
        const ac = new AbortController();
        this.abortController = ac;
        const res = await fetch(this.url, {
            method: "GET",
            headers: {
                ...this.headers,
                accept: "text/event-stream",
            },
            signal: ac.signal,
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`SSE connect HTTP ${res.status}: ${errText.slice(0, 200)}`);
        }
        let resolveEndpoint;
        let rejectEndpoint;
        const endpointPromise = new Promise((resolve, reject) => {
            resolveEndpoint = resolve;
            rejectEndpoint = reject;
        });
        const endpointTimer = setTimeout(() => {
            rejectEndpoint(new Error(`Timed out waiting for SSE endpoint from "${this.serverName}"`));
        }, META_TIMEOUT_MS);
        void consumeSseStream(res, (ev) => {
            if (ev.event === "endpoint") {
                const rawEp = ev.data.trim();
                if (rawEp) {
                    try {
                        const resolved = new URL(rawEp, this.url).toString();
                        clearTimeout(endpointTimer);
                        resolveEndpoint(resolved);
                    }
                    catch (err) {
                        clearTimeout(endpointTimer);
                        rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
                    }
                }
                return;
            }
            for (const payload of parseSseJsonPayloads(ev.data)) {
                if (payload.id !== undefined && payload.id !== null) {
                    this.resolvePending(payload);
                }
                else if (payload.method) {
                    writeOut(payload);
                }
            }
        })
            .catch((err) => {
            clearTimeout(endpointTimer);
            const error = err instanceof Error ? err : new Error(String(err));
            rejectEndpoint(error);
            this.rejectAll(error);
        })
            .finally(() => {
            clearTimeout(endpointTimer);
            this.initialized = false;
            this.postEndpoint = null;
            if (this.abortController === ac) {
                this.abortController = null;
            }
            this.rejectAll(new Error(`SSE stream closed for "${this.serverName}"`));
        });
        this.postEndpoint = await endpointPromise;
    }
    async ensureInitialized() {
        if (this.initialized && this.postEndpoint && this.abortController)
            return;
        if (this.initPromise)
            return this.initPromise;
        this.initPromise = (async () => {
            await this.connectStream();
            const initResp = await this.sendRawRequest("initialize", {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "jcode-t3-mcp-bridge", version: PACKAGE_VERSION },
            }, META_TIMEOUT_MS);
            if (initResp.error) {
                throw new Error(initResp.error.message || "SSE initialize error");
            }
            await this.sendNotification("notifications/initialized");
            this.initialized = true;
        })();
        try {
            await this.initPromise;
        }
        finally {
            this.initPromise = null;
        }
    }
    async sendNotification(method) {
        if (!this.postEndpoint)
            return;
        await fetch(this.postEndpoint, {
            method: "POST",
            headers: {
                ...this.headers,
                "content-type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", method }),
            signal: buildTimeoutSignal(META_TIMEOUT_MS),
        })
            .then((r) => r.body?.cancel().catch(() => { }))
            .catch(() => { });
    }
    async sendRawRequest(method, params, timeoutMs) {
        if (!this.postEndpoint) {
            throw new Error(`SSE post endpoint missing for "${this.serverName}"`);
        }
        const id = `sse_${++this.reqSeq}`;
        const responsePromise = new Promise((resolve, reject) => {
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pending.delete(id);
                    reject(new Error(`Timed out waiting for "${method}" on "${this.serverName}"`));
                }, timeoutMs)
                : undefined;
            this.pending.set(id, { resolve, reject, timer });
        });
        responsePromise.catch(() => { });
        try {
            const res = await fetch(this.postEndpoint, {
                method: "POST",
                headers: {
                    ...this.headers,
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
                signal: buildTimeoutSignal(timeoutMs),
            });
            if (!res.ok) {
                const errText = await res.text().catch(() => "");
                throw new Error(`SSE POST HTTP ${res.status}: ${errText.slice(0, 200)}`);
            }
            await consumeMcpHttpResponse(res, (payload) => {
                if (payload.id !== undefined && payload.id !== null) {
                    this.resolvePending(payload);
                }
                else if (payload.method) {
                    writeOut(payload);
                }
            });
        }
        catch (err) {
            const entry = this.pending.get(id);
            if (entry) {
                this.pending.delete(id);
                if (entry.timer)
                    clearTimeout(entry.timer);
                entry.reject(err instanceof Error ? err : new Error(String(err)));
            }
        }
        return responsePromise;
    }
    async listTools() {
        await this.ensureInitialized();
        const resp = await this.sendRawRequest("tools/list", {}, META_TIMEOUT_MS);
        if (resp.error)
            throw new Error(resp.error.message || "tools/list error");
        const tools = resp.result?.tools;
        return Array.isArray(tools) ? tools : [];
    }
    async callTool(toolName, args) {
        await this.ensureInitialized();
        return this.sendRawRequest("tools/call", { name: toolName, arguments: args ?? {} }, CALL_TIMEOUT_MS);
    }
    close() {
        this.initialized = false;
        this.postEndpoint = null;
        if (this.abortController) {
            try {
                this.abortController.abort();
            }
            catch { }
            this.abortController = null;
        }
        this.rejectAll(new Error(`SSE client "${this.serverName}" closed`));
    }
}
class UpstreamStdioClient {
    serverName;
    signature;
    command;
    args;
    env;
    child = null;
    rl = null;
    initialized = false;
    initPromise = null;
    reqSeq = 0;
    pending = new Map();
    constructor(server, signature) {
        this.serverName = server.name;
        this.signature = signature;
        this.command = server.command;
        this.args = server.args ? [...server.args] : [];
        this.env = server.env ? { ...server.env } : {};
    }
    rejectAll(err) {
        for (const [id, entry] of this.pending.entries()) {
            if (entry.timer)
                clearTimeout(entry.timer);
            entry.reject(err);
            this.pending.delete(id);
        }
    }
    spawnChild() {
        this.close();
        const child = spawn(this.command, this.args, {
            stdio: ["pipe", "pipe", "ignore"],
            env: { ...process.env, ...this.env },
        });
        this.child = child;
        child.stdin.on("error", () => { });
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.rl = rl;
        rl.on("line", (line) => {
            if (!line.trim())
                return;
            try {
                const msg = JSON.parse(line);
                if (msg.id !== undefined && msg.id !== null) {
                    const entry = this.pending.get(msg.id);
                    if (entry) {
                        this.pending.delete(msg.id);
                        if (entry.timer)
                            clearTimeout(entry.timer);
                        entry.resolve(msg);
                    }
                }
                else if (msg.method) {
                    writeOut(msg);
                }
            }
            catch { }
        });
        child.on("error", (err) => {
            this.initialized = false;
            this.rejectAll(err instanceof Error ? err : new Error(String(err)));
        });
        child.on("exit", (code) => {
            this.initialized = false;
            this.child = null;
            this.rejectAll(new Error(`Stdio MCP server "${this.serverName}" exited (${code ?? "signal"})`));
        });
    }
    async ensureInitialized() {
        if (this.initialized && this.child && !this.child.killed)
            return;
        if (this.initPromise)
            return this.initPromise;
        this.initPromise = (async () => {
            this.spawnChild();
            const initResp = await this.sendRawRequest("initialize", {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "jcode-t3-mcp-bridge", version: PACKAGE_VERSION },
            }, META_TIMEOUT_MS);
            if (initResp.error) {
                throw new Error(initResp.error.message || "Stdio initialize error");
            }
            this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
            this.initialized = true;
        })();
        try {
            await this.initPromise;
        }
        finally {
            this.initPromise = null;
        }
    }
    sendRawRequest(method, params, timeoutMs) {
        if (!this.child || this.child.killed) {
            return Promise.reject(new Error(`Stdio MCP server "${this.serverName}" is not running`));
        }
        const id = `stdio_${++this.reqSeq}`;
        return new Promise((resolve, reject) => {
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pending.delete(id);
                    reject(new Error(`Timed out waiting for "${method}" on "${this.serverName}"`));
                }, timeoutMs)
                : undefined;
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
            }
            catch (err) {
                this.pending.delete(id);
                if (timer)
                    clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
    async listTools() {
        await this.ensureInitialized();
        const resp = await this.sendRawRequest("tools/list", {}, META_TIMEOUT_MS);
        if (resp.error)
            throw new Error(resp.error.message || "tools/list error");
        const tools = resp.result?.tools;
        return Array.isArray(tools) ? tools : [];
    }
    async callTool(toolName, args) {
        await this.ensureInitialized();
        return this.sendRawRequest("tools/call", { name: toolName, arguments: args ?? {} }, CALL_TIMEOUT_MS);
    }
    close() {
        this.initialized = false;
        if (this.rl) {
            try {
                this.rl.close();
            }
            catch { }
            this.rl = null;
        }
        if (this.child) {
            try {
                this.child.stdin.end();
            }
            catch { }
            try {
                if (!this.child.killed)
                    this.child.kill();
            }
            catch { }
            this.child = null;
        }
        this.rejectAll(new Error(`Stdio client "${this.serverName}" closed`));
    }
}
const extraClientsByName = new Map();
const toolRouteMap = new Map();
function syncExtraClients(servers) {
    const list = Array.isArray(servers) ? servers : [];
    const nextNames = new Set();
    const active = [];
    for (const srv of list) {
        if (!srv || !srv.name)
            continue;
        const key = srv.name.toLowerCase();
        const signature = JSON.stringify(srv);
        nextNames.add(key);
        const existing = extraClientsByName.get(key);
        if (existing && existing.signature === signature) {
            active.push(existing);
            continue;
        }
        if (existing)
            existing.close();
        const created = srv.type === "stdio"
            ? new UpstreamStdioClient(srv, signature)
            : srv.type === "sse"
                ? new UpstreamSseClient(srv, signature)
                : new UpstreamHttpClient(srv, signature);
        extraClientsByName.set(key, created);
        active.push(created);
    }
    for (const [key, client] of extraClientsByName.entries()) {
        if (!nextNames.has(key)) {
            client.close();
            extraClientsByName.delete(key);
        }
    }
    return active;
}
function closeAllUpstreams() {
    stopPrimaryNotificationStream();
    for (const client of extraClientsByName.values()) {
        client.close();
    }
    extraClientsByName.clear();
    toolRouteMap.clear();
}
async function listToolsWithMultiplex(state, msg) {
    const extraClients = syncExtraClients(state.jcodeExtraMcpServers);
    let primaryResult = { tools: [] };
    let primaryTools = [];
    if (state.endpoint) {
        const primaryPayloads = await requestPrimary(state, msg, META_TIMEOUT_MS);
        const primaryResponse = primaryPayloads.find((p) => p.id === msg.id) || primaryPayloads[primaryPayloads.length - 1];
        for (const payload of primaryPayloads) {
            if (payload !== primaryResponse && payload.method && payload.id === undefined) {
                writeOut(payload);
            }
        }
        if (!primaryResponse) {
            throw new Error("T3 Code MCP returned an empty response to tools/list.");
        }
        if (primaryResponse.error) {
            return { ...primaryResponse, id: msg.id };
        }
        primaryResult = (primaryResponse.result || {});
        primaryTools = Array.isArray(primaryResult.tools)
            ? primaryResult.tools
            : [];
    }
    if (extraClients.length === 0 || (msg.params && typeof msg.params.cursor === "string")) {
        return {
            jsonrpc: "2.0",
            id: msg.id,
            result: { ...primaryResult, tools: primaryTools },
        };
    }
    const usedNames = new Set(primaryTools.map((t) => t.name));
    toolRouteMap.clear();
    const extraTools = [];
    const settled = await Promise.allSettled(extraClients.map(async (client) => ({
        client,
        tools: await client.listTools(),
    })));
    for (const res of settled) {
        if (res.status !== "fulfilled")
            continue;
        const { client, tools } = res.value;
        const prefix = sanitizeServerPrefix(client.serverName);
        for (const tool of tools) {
            if (!tool || typeof tool.name !== "string" || !tool.name)
                continue;
            const baseName = `${prefix}__${tool.name}`;
            let exposedName = baseName;
            let suffix = 2;
            while (usedNames.has(exposedName)) {
                exposedName = `${baseName}_${suffix++}`;
            }
            usedNames.add(exposedName);
            toolRouteMap.set(exposedName, { client, originalName: tool.name });
            extraTools.push({
                ...tool,
                name: exposedName,
                description: tool.description
                    ? `[${client.serverName}] ${tool.description}`
                    : `[${client.serverName}]`,
            });
        }
    }
    return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
            ...primaryResult,
            tools: [...primaryTools, ...extraTools],
        },
    };
}
async function refreshExtraRoutesOnly(state) {
    const extraClients = syncExtraClients(state.jcodeExtraMcpServers);
    if (extraClients.length === 0)
        return;
    const settled = await Promise.allSettled(extraClients.map(async (client) => ({
        client,
        tools: await client.listTools(),
    })));
    for (const res of settled) {
        if (res.status !== "fulfilled")
            continue;
        const { client, tools } = res.value;
        const prefix = sanitizeServerPrefix(client.serverName);
        for (const tool of tools) {
            if (!tool || typeof tool.name !== "string" || !tool.name)
                continue;
            const candidate = `${prefix}__${tool.name}`;
            if (!toolRouteMap.has(candidate)) {
                toolRouteMap.set(candidate, { client, originalName: tool.name });
            }
        }
    }
}
async function handleMessage(line) {
    let msg;
    try {
        msg = JSON.parse(line);
    }
    catch {
        return;
    }
    const { id, method } = msg;
    if (method === "initialize") {
        const requestedVersion = typeof msg.params?.protocolVersion === "string"
            ? msg.params.protocolVersion
            : "2025-03-26";
        mcpProtocolVersion = requestedVersion;
        const state = readBridgeStateFromPath(BRIDGE_STATE_PATH);
        if (state?.endpoint) {
            try {
                await ensurePrimaryInitialized(state);
            }
            catch { }
        }
        const baseCaps = primaryUpstreamCapabilities ? { ...primaryUpstreamCapabilities } : {};
        const existingToolsCap = baseCaps.tools && typeof baseCaps.tools === "object"
            ? baseCaps.tools
            : {};
        baseCaps.tools = { ...existingToolsCap, listChanged: true };
        writeOut({
            jsonrpc: "2.0",
            id,
            result: {
                protocolVersion: mcpProtocolVersion || requestedVersion,
                capabilities: baseCaps,
                serverInfo: { name: "t3-code", version: PACKAGE_VERSION },
            },
        });
        return;
    }
    if (method === "notifications/initialized" || method === "ping") {
        if (method === "ping" && id !== undefined) {
            writeOut({ jsonrpc: "2.0", id, result: {} });
        }
        return;
    }
    const state = readBridgeStateFromPath(BRIDGE_STATE_PATH);
    if (!state) {
        respondError(id, "T3 Code MCP bridge is inactive (no active T3 Code ACP session).", -32001);
        return;
    }
    try {
        if (method === "tools/list") {
            const response = await listToolsWithMultiplex(state, msg);
            writeOut(response);
            return;
        }
        if (method === "tools/call") {
            const requestedName = typeof msg.params?.name === "string" ? msg.params.name : "";
            if (requestedName &&
                !toolRouteMap.has(requestedName) &&
                toolRouteMap.size === 0 &&
                Array.isArray(state.jcodeExtraMcpServers) &&
                state.jcodeExtraMcpServers.length > 0 &&
                requestedName.includes("__")) {
                await refreshExtraRoutesOnly(state).catch(() => { });
            }
            const route = requestedName ? toolRouteMap.get(requestedName) : undefined;
            if (route) {
                const extraResp = await route.client.callTool(route.originalName, msg.params?.arguments);
                writeOut({ ...extraResp, id });
                return;
            }
        }
        if (!state.endpoint) {
            respondError(id, "T3 Code MCP endpoint is unavailable for this method.", -32001);
            return;
        }
        const payloads = await requestPrimary(state, msg, getTimeoutForMethod(method));
        for (const payload of payloads) {
            writeOut(payload);
        }
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        respondError(id, `T3 Code MCP bridge error: ${message}`);
    }
}
process.stdout.on("error", () => { });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
    if (!line.trim())
        return;
    handleMessage(line).catch(() => { });
});
rl.on("close", () => {
    closeAllUpstreams();
    process.exit(0);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
        closeAllUpstreams();
        process.exit(0);
    });
}
