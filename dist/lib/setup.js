import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_BIN, AGY_SHIM_PATH, JCODE_BIN, JCODE_DIR, T3_DIR, resolvePreferredRuntime } from "./paths.js";
function distScript(name) {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", name);
}
function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
}
export function clearModelCaches() {
    const targets = [
        path.join(JCODE_DIR, "acp-model-catalog-cache.json"),
        path.join(T3_DIR, "caches", "jcode.json"),
    ];
    const cleared = [];
    for (const target of targets) {
        if (fs.existsSync(target)) {
            fs.rmSync(target, { force: true });
            cleared.push(target);
        }
    }
    return cleared;
}
export function runClear() {
    const cleared = clearModelCaches();
    if (cleared.length === 0) {
        console.log("No J-Code / T3 model caches found to clear.");
    }
    else {
        console.log("Cleared model caches:");
        for (const filePath of cleared) {
            console.log(`  - ${filePath}`);
        }
    }
    console.log("Refresh the J-Code provider in T3 Settings (or open a new thread) to reload models.");
}
function shQuote(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
export function runSetup() {
    const runtimeBin = resolvePreferredRuntime();
    const acpEntry = distScript("cli.js");
    const bridgeEntry = distScript("mcp-bridge.js");
    // 1. Wire T3 Code providerInstances.jcode
    const t3SettingsPath = path.join(T3_DIR, "userdata", "settings.json");
    const t3Settings = fs.existsSync(t3SettingsPath)
        ? JSON.parse(fs.readFileSync(t3SettingsPath, "utf8"))
        : {};
    const providers = (typeof t3Settings.providerInstances === "object" && t3Settings.providerInstances
        ? { ...t3Settings.providerInstances }
        : {});
    providers.jcode = {
        driver: "acpRegistry",
        displayName: "J-Code",
        enabled: true,
        config: {
            commandPath: runtimeBin,
            commandArgs: [acpEntry],
            source: "local",
        },
    };
    t3Settings.providerInstances = providers;
    writeJsonAtomic(t3SettingsPath, t3Settings);
    // 2. Wire ~/.jcode/mcp.json t3-code bridge
    const mcpPath = path.join(JCODE_DIR, "mcp.json");
    const mcpConfig = fs.existsSync(mcpPath)
        ? JSON.parse(fs.readFileSync(mcpPath, "utf8"))
        : { servers: {} };
    const servers = (typeof mcpConfig.servers === "object" && mcpConfig.servers
        ? { ...mcpConfig.servers }
        : {});
    servers["t3-code"] = {
        command: runtimeBin,
        args: [bridgeEntry],
        env: {},
        shared: true,
    };
    mcpConfig.servers = servers;
    writeJsonAtomic(mcpPath, mcpConfig);
    // 3. Install JCODE_ANTIGRAVITY_CLI shim for jcode >= 1.4.0 multi-account support
    const shimEntry = distScript("agy-shim.js");
    let shimStatus = "skipped";
    if (fs.existsSync(shimEntry)) {
        const shimDir = path.dirname(AGY_SHIM_PATH);
        const shimBase = path.basename(AGY_SHIM_PATH);
        fs.mkdirSync(shimDir, { recursive: true });
        if (process.platform === "win32") {
            if (path.basename(runtimeBin).toLowerCase().startsWith("bun")) {
                try {
                    for (const name of fs.readdirSync(shimDir)) {
                        if (name.startsWith(`${shimBase}.old`)) {
                            try {
                                fs.rmSync(path.join(shimDir, name), { force: true });
                            }
                            catch { }
                        }
                    }
                }
                catch { }
                const tmpShim = `${AGY_SHIM_PATH}.tmp.${process.pid}.exe`;
                const oldShim = `${AGY_SHIM_PATH}.old.${process.pid}`;
                try {
                    execFileSync(runtimeBin, ["build", "--compile", shimEntry, "--outfile", tmpShim], {
                        stdio: "pipe",
                    });
                    try {
                        fs.renameSync(tmpShim, AGY_SHIM_PATH);
                    }
                    catch (err) {
                        const code = err?.code;
                        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && fs.existsSync(AGY_SHIM_PATH)) {
                            fs.renameSync(AGY_SHIM_PATH, oldShim);
                            fs.renameSync(tmpShim, AGY_SHIM_PATH);
                            try {
                                fs.rmSync(oldShim, { force: true });
                            }
                            catch { }
                        }
                        else {
                            throw err;
                        }
                    }
                    shimStatus = AGY_SHIM_PATH;
                }
                finally {
                    try {
                        if (fs.existsSync(tmpShim))
                            fs.rmSync(tmpShim, { force: true });
                    }
                    catch { }
                }
            }
            else {
                shimStatus = "skipped (bun required to compile agy-shim.exe on Windows)";
            }
        }
        else {
            const wrapper = [
                "#!/bin/sh",
                'AGY_TARGET="${AGY_BIN:-}"',
                `[ -n "$AGY_TARGET" ] || AGY_TARGET=${shQuote(AGY_BIN)}`,
                'if [ "$1" = "acp" ]; then',
                `  PROFILE_DIR=$(${shQuote(runtimeBin)} ${shQuote(shimEntry)} --resolve-profile 2>/dev/null)`,
                '  if [ -n "$PROFILE_DIR" ]; then',
                "    shift",
                "    HAS_GEMINI=0",
                "    HAS_APPDATA=0",
                "    HAS_SKIP=0",
                '    for arg in "$@"; do',
                '      case "$arg" in',
                "        --gemini-dir|--gemini-dir=*|--gemini_dir|--gemini_dir=*) HAS_GEMINI=1 ;;",
                "        --app-data-dir|--app-data-dir=*|--app_data_dir|--app_data_dir=*) HAS_APPDATA=1 ;;",
                "        --dangerously-skip-permissions|--dangerously-skip-permissions=*) HAS_SKIP=1 ;;",
                "      esac",
                "    done",
                "    export AGY_ACP_FORCE_FILE_STORAGE=1",
                "    export AGY_CLI_DISABLE_AUTO_UPDATE=true",
                '    export SSH_CONNECTION="${SSH_CONNECTION:-127.0.0.1 0 127.0.0.1 0}"',
                '    if [ "$HAS_SKIP" = 0 ]; then set -- --dangerously-skip-permissions "$@"; fi',
                '    if [ "$HAS_APPDATA" = 0 ]; then set -- --app-data-dir antigravity-acp "$@"; fi',
                '    if [ "$HAS_GEMINI" = 0 ]; then set -- --gemini-dir "$PROFILE_DIR" "$@"; fi',
                '    exec "$AGY_TARGET" acp "$@"',
                "  fi",
                "fi",
                "export AGY_CLI_DISABLE_AUTO_UPDATE=true",
                'exec "$AGY_TARGET" "$@"',
                "",
            ].join("\n");
            const tmp = `${AGY_SHIM_PATH}.tmp.${process.pid}`;
            fs.writeFileSync(tmp, wrapper, { encoding: "utf8", mode: 0o755 });
            fs.renameSync(tmp, AGY_SHIM_PATH);
            shimStatus = AGY_SHIM_PATH;
        }
    }
    // 4. Clear T3 & wrapper model caches so T3 re-probes cleanly
    clearModelCaches();
    console.log("Configured J-Code ACP for T3 Code:");
    console.log(`  Runtime:     ${runtimeBin}`);
    console.log(`  T3 settings: ${t3SettingsPath}`);
    console.log(`  J-Code MCP:  ${mcpPath}`);
    console.log(`  AGY Shim:    ${shimStatus}`);
    console.log("Refresh the J-Code provider in T3 Settings (or open a new thread).");
}
export function runDoctor() {
    const t3SettingsPath = path.join(T3_DIR, "userdata", "settings.json");
    const mcpPath = path.join(JCODE_DIR, "mcp.json");
    const cachePath = path.join(T3_DIR, "caches", "jcode.json");
    const checks = [
        ["Runtime", `${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`} (${process.execPath})`],
        ["Preferred Runtime", resolvePreferredRuntime()],
        ["JCODE_BIN", `${JCODE_BIN} (${fs.existsSync(JCODE_BIN) ? "found" : "on PATH / check"})`],
        ["AGY_BIN", `${AGY_BIN} (${fs.existsSync(AGY_BIN) ? "found" : "on PATH / check"})`],
        ["AGY_SHIM", `${AGY_SHIM_PATH} (${fs.existsSync(AGY_SHIM_PATH) ? "installed" : "missing — run setup"})`],
        ["T3_DIR", `${T3_DIR} (${fs.existsSync(T3_DIR) ? "exists" : "missing"})`],
        ["T3 settings.json", fs.existsSync(t3SettingsPath) ? "exists" : "missing"],
        ["J-Code mcp.json", fs.existsSync(mcpPath) ? "exists" : "missing"],
        ["T3 jcode cache", fs.existsSync(cachePath) ? "exists" : "not cached"],
    ];
    for (const [label, status] of checks) {
        console.log(`${label.padEnd(18)} ${status}`);
    }
}
