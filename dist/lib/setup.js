import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getT3AcpModelOptionsCachePath, listSelectableAntigravityAccounts, resolveActiveAntigravityAccount, } from "./accounts.js";
import { DEFAULT_ACP_CONFIG, normalizeAccountSource, normalizeProviderIdList, readAcpConfig, updateAcpConfig, writeAcpConfig, } from "./acp-config.js";
import { getModelsDevCachePath, loadModelsDevCache, refreshModelsDevCache, } from "./model-names.js";
import { AGY_BIN, AGY_SHIM_PATH, HOME_DIR, JCODE_BIN, JCODE_DIR, T3_DIR, resolvePreferredRuntime, } from "./paths.js";
import { buildProviderRegistry, loadJcodeProviders, resolveProviderId } from "./providers.js";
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
        getT3AcpModelOptionsCachePath(T3_DIR, "jcode"),
        getModelsDevCachePath(JCODE_DIR),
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
export async function runSetup(args = []) {
    const runtimeBin = resolvePreferredRuntime();
    const acpEntry = distScript("cli.js");
    const bridgeEntry = distScript("mcp-bridge.js");
    let requestedSource = null;
    let modelsDevFlag;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith("--source=")) {
            const val = normalizeAccountSource(arg.slice("--source=".length));
            if (!val) {
                console.error(`Invalid --source value "${arg.slice("--source=".length)}". Expected: auto | t3 | jcode`);
                process.exit(1);
            }
            requestedSource = val;
        }
        else if (arg === "--source" && args[i + 1]) {
            const val = normalizeAccountSource(args[i + 1]);
            if (!val) {
                console.error(`Invalid --source value "${args[i + 1]}". Expected: auto | t3 | jcode`);
                process.exit(1);
            }
            requestedSource = val;
            i++;
        }
        else if (arg === "--no-models-dev") {
            modelsDevFlag = false;
        }
        else if (arg === "--models-dev") {
            modelsDevFlag = true;
        }
    }
    if (requestedSource !== null || modelsDevFlag !== undefined) {
        updateAcpConfig({
            ...(requestedSource !== null ? { accountSource: requestedSource } : {}),
            ...(modelsDevFlag !== undefined ? { modelsDevSync: modelsDevFlag } : {}),
        }, JCODE_DIR);
    }
    const acpConfig = readAcpConfig(JCODE_DIR, process.env);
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
    // 3. Install JCODE_ANTIGRAVITY_CLI shim for jcode >= 1.4.0 multi-account & MCP proxy support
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
                `exec ${shQuote(runtimeBin)} ${shQuote(shimEntry)} "$@"`,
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
    // 5. Prime compact models.dev name cache (best effort, 5s timeout)
    let modelsDevStatus = "disabled";
    if (acpConfig.modelsDevSync) {
        const primed = await refreshModelsDevCache({
            jcodeDir: JCODE_DIR,
            timeoutMs: 5000,
            env: process.env,
        });
        modelsDevStatus = primed
            ? `primed (${Object.keys(primed.names).length} entries)`
            : "deferred (offline or unreachable)";
    }
    console.log("Configured J-Code ACP for T3 Code:");
    console.log(`  Runtime:        ${runtimeBin}`);
    console.log(`  Account Source: ${acpConfig.accountSource}`);
    console.log(`  models.dev:     ${modelsDevStatus}`);
    console.log(`  T3 settings:    ${t3SettingsPath}`);
    console.log(`  J-Code MCP:     ${mcpPath}`);
    console.log(`  AGY Shim:       ${shimStatus}`);
    console.log("Refresh the J-Code provider in T3 Settings (or open a new thread).");
}
function printConfigSummary() {
    const cfg = readAcpConfig(JCODE_DIR, process.env);
    console.log(`Account Source:     ${cfg.accountSource} (auto | t3 | jcode)`);
    console.log(`models.dev Sync:    ${cfg.modelsDevSync ? "on" : "off"}`);
    console.log(`Enabled Providers:  ${cfg.enabledProviders.length > 0 ? cfg.enabledProviders.join(", ") : "(all authenticated)"}`);
    console.log(`Disabled Providers: ${cfg.disabledProviders.length > 0 ? cfg.disabledProviders.join(", ") : "(none)"}`);
    console.log(`Provider Order:     ${cfg.providerOrder.length > 0 ? cfg.providerOrder.join(", ") : "(default)"}`);
}
export async function runConfig(args) {
    const sub = (args[0] || "show").trim().toLowerCase();
    const rest = args.slice(1);
    if (sub === "show" || sub === "list" || sub === "status") {
        printConfigSummary();
        return 0;
    }
    if (sub === "source") {
        const val = normalizeAccountSource(rest[0]);
        if (!val) {
            console.error("Usage: jcode-t3-acp config source <auto|t3|jcode>");
            return 1;
        }
        updateAcpConfig({ accountSource: val }, JCODE_DIR);
        clearModelCaches();
        console.log(`Account Source set to: ${val}`);
        return 0;
    }
    const registry = buildProviderRegistry(loadJcodeProviders(JCODE_BIN, process.env));
    if (sub === "enable") {
        const raw = rest[0];
        if (!raw) {
            console.error("Usage: jcode-t3-acp config enable <provider>");
            return 1;
        }
        const id = resolveProviderId(raw, registry);
        const cur = readAcpConfig(JCODE_DIR, process.env);
        const disabledProviders = cur.disabledProviders.filter((p) => p !== id);
        const enabledProviders = cur.enabledProviders.length > 0
            ? normalizeProviderIdList([...cur.enabledProviders, id])
            : cur.enabledProviders;
        updateAcpConfig({ enabledProviders, disabledProviders }, JCODE_DIR);
        clearModelCaches();
        console.log(`Enabled provider: ${id}`);
        return 0;
    }
    if (sub === "disable") {
        const raw = rest[0];
        if (!raw) {
            console.error("Usage: jcode-t3-acp config disable <provider>");
            return 1;
        }
        const id = resolveProviderId(raw, registry);
        const cur = readAcpConfig(JCODE_DIR, process.env);
        const disabledProviders = normalizeProviderIdList([...cur.disabledProviders, id]);
        const enabledProviders = cur.enabledProviders.filter((p) => p !== id);
        updateAcpConfig({ enabledProviders, disabledProviders }, JCODE_DIR);
        clearModelCaches();
        console.log(`Disabled provider: ${id}`);
        return 0;
    }
    if (sub === "only") {
        const ids = normalizeProviderIdList(rest
            .join(",")
            .split(/[,\s]+/)
            .filter(Boolean)
            .map((item) => resolveProviderId(item, registry)));
        if (ids.length === 0) {
            console.error("Usage: jcode-t3-acp config only <id1,id2,...>");
            return 1;
        }
        updateAcpConfig({ enabledProviders: ids, disabledProviders: [] }, JCODE_DIR);
        clearModelCaches();
        console.log(`Provider allowlist set to: ${ids.join(", ")}`);
        return 0;
    }
    if (sub === "order") {
        const ids = normalizeProviderIdList(rest
            .join(",")
            .split(/[,\s]+/)
            .filter(Boolean)
            .map((item) => resolveProviderId(item, registry)));
        updateAcpConfig({ providerOrder: ids }, JCODE_DIR);
        clearModelCaches();
        console.log(`Provider order set to: ${ids.length > 0 ? ids.join(", ") : "(default)"}`);
        return 0;
    }
    if (sub === "models-dev") {
        const action = (rest[0] || "").trim().toLowerCase();
        if (action === "on" || action === "enable") {
            updateAcpConfig({ modelsDevSync: true }, JCODE_DIR);
            console.log("models.dev name sync: on");
            return 0;
        }
        if (action === "off" || action === "disable") {
            updateAcpConfig({ modelsDevSync: false }, JCODE_DIR);
            console.log("models.dev name sync: off");
            return 0;
        }
        if (action === "refresh") {
            const res = await refreshModelsDevCache({ jcodeDir: JCODE_DIR, env: process.env });
            if (!res) {
                console.error("Failed to refresh models.dev cache.");
                return 1;
            }
            console.log(`Refreshed models.dev cache (${Object.keys(res.names).length} entries).`);
            return 0;
        }
        console.error("Usage: jcode-t3-acp config models-dev <on|off|refresh>");
        return 1;
    }
    if (sub === "reset") {
        writeAcpConfig({
            ...DEFAULT_ACP_CONFIG,
            enabledProviders: [],
            disabledProviders: [],
            providerOrder: [],
        }, JCODE_DIR);
        clearModelCaches();
        console.log("Reset ACP configuration to defaults.");
        return 0;
    }
    console.error("Usage: jcode-t3-acp config [show | source <auto|t3|jcode> | enable <id> | disable <id> | only <ids> | order <ids> | models-dev <on|off|refresh> | reset]");
    return 1;
}
export function runDoctor() {
    const t3SettingsPath = path.join(T3_DIR, "userdata", "settings.json");
    const mcpPath = path.join(JCODE_DIR, "mcp.json");
    const cachePath = path.join(T3_DIR, "caches", "jcode.json");
    const acpConfig = readAcpConfig(JCODE_DIR, process.env);
    const accounts = listSelectableAntigravityAccounts(acpConfig.accountSource, {
        t3Dir: T3_DIR,
        jcodeDir: JCODE_DIR,
        homeDir: HOME_DIR,
    });
    const activeAcc = resolveActiveAntigravityAccount({
        source: acpConfig.accountSource,
        jcodeDir: JCODE_DIR,
        t3Dir: T3_DIR,
        homeDir: HOME_DIR,
        env: process.env,
    });
    const mdevCache = loadModelsDevCache(JCODE_DIR);
    const mdevText = mdevCache
        ? `${Object.keys(mdevCache.names).length} names (cached ${Math.max(0, Math.round((Date.now() - mdevCache.fetchedAt) / 60_000))}m ago)`
        : acpConfig.modelsDevSync
            ? "not cached yet"
            : "disabled";
    const filterText = acpConfig.enabledProviders.length > 0
        ? `only [${acpConfig.enabledProviders.join(", ")}]`
        : acpConfig.disabledProviders.length > 0
            ? `exclude [${acpConfig.disabledProviders.join(", ")}]`
            : "all authenticated";
    const checks = [
        ["Runtime", `${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`} (${process.execPath})`],
        ["Preferred Runtime", resolvePreferredRuntime()],
        ["JCODE_BIN", `${JCODE_BIN} (${fs.existsSync(JCODE_BIN) ? "found" : "on PATH / check"})`],
        ["AGY_BIN", `${AGY_BIN} (${fs.existsSync(AGY_BIN) ? "found" : "on PATH / check"})`],
        ["AGY_SHIM", `${AGY_SHIM_PATH} (${fs.existsSync(AGY_SHIM_PATH) ? "installed" : "missing — run setup"})`],
        ["Account Source", `${acpConfig.accountSource} (${accounts.length} selectable, active: ${activeAcc.alias})`],
        ["Provider Filter", filterText],
        ["models.dev Cache", mdevText],
        ["T3_DIR", `${T3_DIR} (${fs.existsSync(T3_DIR) ? "exists" : "missing"})`],
        ["T3 settings.json", fs.existsSync(t3SettingsPath) ? "exists" : "missing"],
        ["J-Code mcp.json", fs.existsSync(mcpPath) ? "exists" : "missing"],
        ["T3 jcode cache", fs.existsSync(cachePath) ? "exists" : "not cached"],
    ];
    for (const [label, status] of checks) {
        console.log(`${label.padEnd(18)} ${status}`);
    }
}
