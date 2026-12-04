import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JCODE_BIN, JCODE_DIR, T3_DIR, resolvePreferredRuntime } from "./paths.js";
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
    // 3. Clear T3 & wrapper model caches so T3 re-probes cleanly
    clearModelCaches();
    console.log("Configured J-Code ACP for T3 Code:");
    console.log(`  Runtime:     ${runtimeBin}`);
    console.log(`  T3 settings: ${t3SettingsPath}`);
    console.log(`  J-Code MCP:  ${mcpPath}`);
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
        ["T3_DIR", `${T3_DIR} (${fs.existsSync(T3_DIR) ? "exists" : "missing"})`],
        ["T3 settings.json", fs.existsSync(t3SettingsPath) ? "exists" : "missing"],
        ["J-Code mcp.json", fs.existsSync(mcpPath) ? "exists" : "missing"],
        ["T3 jcode cache", fs.existsSync(cachePath) ? "exists" : "not cached"],
    ];
    for (const [label, status] of checks) {
        console.log(`${label.padEnd(18)} ${status}`);
    }
}
