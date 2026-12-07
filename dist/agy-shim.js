#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { discoverT3AntigravityAccounts, findT3HashByEmail, findT3ProfileDirByHash, readAccountStateFile, } from "./lib/accounts.js";
import { readAcpConfig } from "./lib/acp-config.js";
import { AGY_BIN, JCODE_DIR, T3_DIR } from "./lib/paths.js";
import { buildT3HeadersMap, normalizeKeyValueList, readBridgeStateFromPath, toHeaderEntries, } from "./lib/mcp-state.js";
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
function resolveActiveProfileDir() {
    const acpConfig = readAcpConfig(JCODE_DIR, process.env);
    const envHash = (process.env.JCODE_AG_PROFILE_HASH || "").trim();
    if (envHash) {
        const dir = findT3ProfileDirByHash(envHash, T3_DIR);
        if (dir)
            return dir;
    }
    const instanceStatePath = (process.env.JCODE_AG_STATE_PATH || "").trim();
    if (instanceStatePath) {
        const inst = readAccountStateFile(instanceStatePath);
        if (inst) {
            if (inst.mode === "jcode")
                return null;
            if (inst.hash) {
                const dir = findT3ProfileDirByHash(inst.hash, T3_DIR);
                if (dir)
                    return dir;
            }
            if (inst.email) {
                const byEmail = findT3HashByEmail(inst.email, T3_DIR);
                if (byEmail)
                    return findT3ProfileDirByHash(byEmail, T3_DIR);
            }
        }
    }
    if (acpConfig.accountSource === "jcode") {
        return null;
    }
    const active = readAccountStateFile(AG_ACTIVE_PATH);
    if (active) {
        if (active.mode === "jcode" && acpConfig.accountSource !== "t3") {
            return null;
        }
        if (active.hash) {
            const dir = findT3ProfileDirByHash(active.hash, T3_DIR);
            if (dir)
                return dir;
        }
        if (active.email) {
            const byEmail = findT3HashByEmail(active.email, T3_DIR);
            if (byEmail)
                return findT3ProfileDirByHash(byEmail, T3_DIR);
        }
    }
    if (fs.existsSync(JCODE_OAUTH_PATH)) {
        try {
            const oauth = JSON.parse(fs.readFileSync(JCODE_OAUTH_PATH, "utf8"));
            if (oauth.email) {
                const byEmail = findT3HashByEmail(oauth.email, T3_DIR);
                if (byEmail)
                    return findT3ProfileDirByHash(byEmail, T3_DIR);
            }
        }
        catch { }
    }
    const first = discoverT3AntigravityAccounts(T3_DIR)[0];
    return first ? findT3ProfileDirByHash(first.hash, T3_DIR) : null;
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
