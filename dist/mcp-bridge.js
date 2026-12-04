#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { JCODE_DIR } from "./lib/paths.js";
const BRIDGE_STATE_PATH = process.env.JCODE_T3_BRIDGE_STATE_PATH || path.join(JCODE_DIR, "t3-mcp-bridge.json");
let mcpSessionId = null;
let mcpProtocolVersion = null;
let initNegotiatedForEndpoint = null;
function readBridgeState() {
    try {
        if (fs.existsSync(BRIDGE_STATE_PATH)) {
            const raw = JSON.parse(fs.readFileSync(BRIDGE_STATE_PATH, "utf8"));
            if (raw && typeof raw.endpoint === "string" && raw.endpoint) {
                return raw;
            }
        }
    }
    catch { }
    if (process.env.T3_ACP_MCP_ENDPOINT) {
        return {
            endpoint: process.env.T3_ACP_MCP_ENDPOINT,
            authorization: process.env.T3_ACP_MCP_AUTHORIZATION || "",
            toolExposure: process.env.T3_ACP_MCP_TOOL_EXPOSURE || "",
        };
    }
    return null;
}
function writeOut(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
}
function respondError(id, message, code = -32603) {
    if (id === undefined || id === null)
        return;
    writeOut({ jsonrpc: "2.0", id, error: { code, message } });
}
async function parseResponsePayloads(res) {
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const text = await res.text();
    if (!text.trim())
        return [];
    if (ct.includes("text/event-stream")) {
        const payloads = [];
        for (const ev of text.split(/\r?\n\r?\n/)) {
            const dataLines = ev
                .split(/\r?\n/)
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).trim());
            if (dataLines.length === 0)
                continue;
            const joined = dataLines.join("\n").trim();
            if (!joined || joined === "[DONE]")
                continue;
            try {
                const parsed = JSON.parse(joined);
                if (Array.isArray(parsed))
                    payloads.push(...parsed);
                else
                    payloads.push(parsed);
            }
            catch { }
        }
        return payloads;
    }
    try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : [parsed];
    }
    catch {
        return [];
    }
}
async function postToT3(state, bodyStr) {
    const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
    };
    if (state.authorization)
        headers.authorization = state.authorization;
    if (state.toolExposure)
        headers["t3-tool-exposure"] = state.toolExposure;
    if (mcpSessionId)
        headers["mcp-session-id"] = mcpSessionId;
    if (mcpProtocolVersion)
        headers["mcp-protocol-version"] = mcpProtocolVersion;
    const res = await fetch(state.endpoint, {
        method: "POST",
        headers,
        body: bodyStr,
        signal: AbortSignal.timeout(65000),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid)
        mcpSessionId = sid;
    return res;
}
async function ensureUpstreamInitialized(state) {
    const key = `${state.endpoint}|${state.authorization || ""}`;
    if (initNegotiatedForEndpoint === key)
        return;
    mcpSessionId = null;
    const initBody = JSON.stringify({
        jsonrpc: "2.0",
        id: "__bridge_init__",
        method: "initialize",
        params: {
            protocolVersion: mcpProtocolVersion || "2025-03-26",
            capabilities: {},
            clientInfo: { name: "jcode-t3-mcp-bridge", version: "1.0.0" },
        },
    });
    const res = await postToT3(state, initBody);
    if (res.ok) {
        const payloads = await parseResponsePayloads(res);
        for (const p of payloads) {
            const result = p?.result;
            if (result?.protocolVersion)
                mcpProtocolVersion = result.protocolVersion;
        }
        await postToT3(state, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })).catch(() => { });
        initNegotiatedForEndpoint = key;
    }
    else {
        await res.text().catch(() => { });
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
        const requestedVersion = msg.params?.protocolVersion || "2025-03-26";
        mcpProtocolVersion = requestedVersion;
        const state = readBridgeState();
        if (state) {
            try {
                await ensureUpstreamInitialized(state);
            }
            catch { }
        }
        writeOut({
            jsonrpc: "2.0",
            id,
            result: {
                protocolVersion: mcpProtocolVersion || requestedVersion,
                capabilities: { tools: { listChanged: true } },
                serverInfo: { name: "t3-code", version: "1.0.0" },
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
    const state = readBridgeState();
    if (!state) {
        if (method === "tools/list" && id !== undefined) {
            writeOut({ jsonrpc: "2.0", id, result: { tools: [] } });
            return;
        }
        respondError(id, "T3 Code MCP bridge is inactive (no active T3 Code ACP session).");
        return;
    }
    try {
        await ensureUpstreamInitialized(state);
        const res = await postToT3(state, line);
        if (!res.ok) {
            if ((res.status === 400 || res.status === 404) && mcpSessionId) {
                await res.text().catch(() => { });
                initNegotiatedForEndpoint = null;
                await ensureUpstreamInitialized(state);
                const retry = await postToT3(state, line);
                if (retry.ok) {
                    for (const p of await parseResponsePayloads(retry))
                        writeOut(p);
                    return;
                }
                const retryErr = await retry.text().catch(() => "");
                respondError(id, `T3 Code MCP HTTP ${retry.status}: ${retryErr.slice(0, 200)}`);
                return;
            }
            const errText = await res.text().catch(() => "");
            if (method === "tools/list" && id !== undefined) {
                writeOut({ jsonrpc: "2.0", id, result: { tools: [] } });
                return;
            }
            respondError(id, `T3 Code MCP HTTP ${res.status}: ${errText.slice(0, 200)}`);
            return;
        }
        for (const payload of await parseResponsePayloads(res)) {
            const result = payload?.result;
            if (result?.protocolVersion)
                mcpProtocolVersion = result.protocolVersion;
            writeOut(payload);
        }
    }
    catch (err) {
        if (method === "tools/list" && id !== undefined) {
            writeOut({ jsonrpc: "2.0", id, result: { tools: [] } });
            return;
        }
        const message = err instanceof Error ? err.message : String(err);
        respondError(id, `T3 Code MCP bridge error: ${message}`);
    }
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
    if (!line.trim())
        return;
    handleMessage(line).catch(() => { });
});
rl.on("close", () => {
    process.exit(0);
});
