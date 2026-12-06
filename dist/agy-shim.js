#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { AGY_BIN, JCODE_DIR, T3_DIR } from "./lib/paths.js";
import { buildT3HeadersMap, normalizeKeyValueList, readBridgeStateFromPath, toHeaderEntries, } from "./lib/mcp-state.js";
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
const T3_AG_DIR = path.join(T3_DIR, "userdata", "providers", "antigravity");
function findHashByEmail(email) {
    if (!email || !fs.existsSync(T3_AG_DIR))
        return null;
    const target = email.trim().toLowerCase();
    for (const entry of fs.readdirSync(T3_AG_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        const tokPath = path.join(T3_AG_DIR, entry.name, "antigravity-acp", "antigravity-oauth-token");
        if (!fs.existsSync(tokPath))
            continue;
        try {
            const raw = JSON.parse(fs.readFileSync(tokPath, "utf8"));
            if ((raw.id_token_email || "").toLowerCase() === target) {
                return entry.name;
            }
        }
        catch { }
    }
    return null;
}
function findFirstAvailableHash() {
    if (!fs.existsSync(T3_AG_DIR))
        return null;
    for (const entry of fs.readdirSync(T3_AG_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        const tokPath = path.join(T3_AG_DIR, entry.name, "antigravity-acp", "antigravity-oauth-token");
        if (fs.existsSync(tokPath))
            return entry.name;
    }
    return null;
}
function resolveActiveProfileDir() {
    const envHash = (process.env.JCODE_AG_PROFILE_HASH || "").trim();
    if (envHash) {
        const dir = path.join(T3_AG_DIR, envHash);
        if (fs.existsSync(path.join(dir, "antigravity-acp", "antigravity-oauth-token")))
            return dir;
    }
    if (fs.existsSync(AG_ACTIVE_PATH)) {
        try {
            const active = JSON.parse(fs.readFileSync(AG_ACTIVE_PATH, "utf8"));
            if (active.hash) {
                const dir = path.join(T3_AG_DIR, active.hash);
                if (fs.existsSync(path.join(dir, "antigravity-acp", "antigravity-oauth-token")))
                    return dir;
            }
            if (active.email) {
                const byEmail = findHashByEmail(active.email);
                if (byEmail)
                    return path.join(T3_AG_DIR, byEmail);
            }
        }
        catch { }
    }
    if (fs.existsSync(JCODE_OAUTH_PATH)) {
        try {
            const oauth = JSON.parse(fs.readFileSync(JCODE_OAUTH_PATH, "utf8"));
            if (oauth.email) {
                const byEmail = findHashByEmail(oauth.email);
                if (byEmail)
                    return path.join(T3_AG_DIR, byEmail);
            }
        }
        catch { }
    }
    const first = findFirstAvailableHash();
    return first ? path.join(T3_AG_DIR, first) : null;
}
function readProfileMcpNames(profileDir) {
    const names = new Set();
    if (!profileDir)
        return names;
    const cfgPath = path.join(profileDir, "config", "mcp_config.json");
    try {
        if (!fs.existsSync(cfgPath))
            return names;
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        const record = parsed.mcpServers || parsed.servers;
        if (!record || typeof record !== "object")
            return names;
        for (const [name, val] of Object.entries(record)) {
            if (val && typeof val === "object") {
                const entry = val;
                if (entry.disabled === true || entry.enabled === false)
                    continue;
            }
            const trimmed = name.trim().toLowerCase();
            if (trimmed)
                names.add(trimmed);
        }
    }
    catch { }
    return names;
}
function readJcodeStdioServers() {
    const result = [];
    const mcpPath = path.join(JCODE_DIR, "mcp.json");
    try {
        if (!fs.existsSync(mcpPath))
            return result;
        const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
        const servers = parsed?.servers;
        if (!servers || typeof servers !== "object")
            return result;
        for (const [rawName, rawCfg] of Object.entries(servers)) {
            const name = rawName.trim();
            if (!name || name.toLowerCase() === "t3-code")
                continue;
            if (!rawCfg || typeof rawCfg !== "object")
                continue;
            const cfg = rawCfg;
            if (cfg.disabled === true || cfg.enabled === false)
                continue;
            const srvType = typeof cfg.type === "string" ? cfg.type.trim().toLowerCase() : "";
            if (srvType === "http" || srvType === "sse" || typeof cfg.url === "string")
                continue;
            const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
            if (!command)
                continue;
            const args = Array.isArray(cfg.args)
                ? cfg.args.filter((arg) => typeof arg === "string")
                : [];
            const env = toHeaderEntries(normalizeKeyValueList(cfg.env));
            result.push({ name, command, args, env });
        }
    }
    catch { }
    return result;
}
function collectInjectedMcpServers(existingParamsServers, profileDir) {
    const existingNames = new Set(readProfileMcpNames(profileDir));
    for (const srv of existingParamsServers) {
        if (!srv || typeof srv !== "object")
            continue;
        const name = srv.name;
        if (typeof name === "string" && name.trim()) {
            existingNames.add(name.trim().toLowerCase());
        }
    }
    const injected = [];
    const bridgeStatePath = process.env.JCODE_T3_BRIDGE_STATE_PATH || path.join(JCODE_DIR, "t3-mcp-bridge.json");
    const state = readBridgeStateFromPath(bridgeStatePath);
    if (state?.endpoint && !existingNames.has("t3-code")) {
        injected.push({
            type: "http",
            name: "t3-code",
            url: state.endpoint,
            headers: toHeaderEntries(buildT3HeadersMap(state)),
        });
        existingNames.add("t3-code");
    }
    if (state && Array.isArray(state.sessionMcpServers)) {
        for (const srv of state.sessionMcpServers) {
            if (!srv || !srv.name)
                continue;
            const lower = srv.name.trim().toLowerCase();
            if (!lower || lower === "t3-code" || existingNames.has(lower))
                continue;
            existingNames.add(lower);
            if (srv.type === "stdio") {
                injected.push({
                    name: srv.name,
                    command: srv.command,
                    args: srv.args ? [...srv.args] : [],
                    env: toHeaderEntries(srv.env || {}),
                });
            }
            else {
                injected.push({
                    type: srv.type,
                    name: srv.name,
                    url: srv.url,
                    headers: toHeaderEntries(srv.headers || {}),
                });
            }
        }
    }
    for (const srv of readJcodeStdioServers()) {
        const lower = srv.name.toLowerCase();
        if (existingNames.has(lower))
            continue;
        existingNames.add(lower);
        injected.push(srv);
    }
    return injected;
}
function maybeRewriteSessionMcpLine(line, profileDir) {
    if (!line.includes('"session/new"') && !line.includes('"session/load"')) {
        return line;
    }
    try {
        const msg = JSON.parse(line);
        if (!msg ||
            typeof msg !== "object" ||
            (msg.method !== "session/new" && msg.method !== "session/load") ||
            !msg.params ||
            typeof msg.params !== "object") {
            return line;
        }
        const originalServers = Array.isArray(msg.params.mcpServers) ? msg.params.mcpServers : [];
        const injected = collectInjectedMcpServers(originalServers, profileDir);
        if (injected.length === 0)
            return line;
        return JSON.stringify({
            ...msg,
            params: {
                ...msg.params,
                mcpServers: [...originalServers, ...injected],
            },
        });
    }
    catch {
        return line;
    }
}
const args = process.argv.slice(2);
if (args[0] === "--resolve-profile") {
    const dir = resolveActiveProfileDir();
    if (dir)
        process.stdout.write(`${dir}\n`);
    process.exit(0);
}
let finalArgs = args;
let activeProfileDir = null;
const env = {
    ...process.env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
};
const isAcpCommand = args[0] === "acp";
const isPassthroughAcpFlag = args
    .slice(1)
    .some((arg) => arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V" || arg === "--login");
if (isAcpCommand) {
    activeProfileDir = resolveActiveProfileDir();
    if (activeProfileDir) {
        const rest = args.slice(1);
        const hasFlag = (...names) => rest.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
        const injected = ["acp"];
        if (!hasFlag("--gemini-dir", "--gemini_dir")) {
            injected.push("--gemini-dir", activeProfileDir);
        }
        if (!hasFlag("--app-data-dir", "--app_data_dir")) {
            injected.push("--app-data-dir", "antigravity-acp");
        }
        if (!hasFlag("--dangerously-skip-permissions")) {
            injected.push("--dangerously-skip-permissions");
        }
        finalArgs = [...injected, ...rest];
        env.AGY_ACP_FORCE_FILE_STORAGE = "1";
        env.SSH_CONNECTION = process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
    }
}
const shouldProxyStdin = isAcpCommand && !isPassthroughAcpFlag;
const child = spawn(AGY_BIN, finalArgs, {
    stdio: shouldProxyStdin ? ["pipe", "pipe", "inherit"] : "inherit",
    env,
});
if (shouldProxyStdin) {
    child.stdin?.on("error", () => { });
    process.stdout.on("error", () => { });
    child.stdout?.pipe(process.stdout);
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
        if (!line.trim())
            return;
        const rewritten = maybeRewriteSessionMcpLine(line, activeProfileDir);
        try {
            child.stdin?.write(`${rewritten}\n`);
        }
        catch { }
    });
    rl.on("close", () => {
        try {
            child.stdin?.end();
        }
        catch { }
    });
}
for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
        if (!child.killed) {
            try {
                child.kill(sig);
            }
            catch { }
        }
    });
}
child.on("error", (err) => {
    process.stderr.write(`agy-shim failed to launch ${AGY_BIN}: ${err.message}\n`);
    process.exit(1);
});
child.on("exit", (code, signal) => {
    if (signal) {
        try {
            process.kill(process.pid, signal);
        }
        catch {
            process.exit(1);
        }
    }
    else {
        process.exit(code ?? 1);
    }
});
