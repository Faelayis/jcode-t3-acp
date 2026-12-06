#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AGY_BIN, JCODE_DIR, T3_DIR } from "./lib/paths.js";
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
const args = process.argv.slice(2);
if (args[0] === "--resolve-profile") {
    const dir = resolveActiveProfileDir();
    if (dir)
        process.stdout.write(`${dir}\n`);
    process.exit(0);
}
let finalArgs = args;
const env = {
    ...process.env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
};
if (args[0] === "acp") {
    const profileDir = resolveActiveProfileDir();
    if (profileDir) {
        const rest = args.slice(1);
        const hasFlag = (...names) => rest.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
        const injected = ["acp"];
        if (!hasFlag("--gemini-dir", "--gemini_dir")) {
            injected.push("--gemini-dir", profileDir);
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
const child = spawn(AGY_BIN, finalArgs, {
    stdio: "inherit",
    env,
});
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
