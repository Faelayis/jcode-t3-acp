#!/usr/bin/env node
// shortcut: @ts-nocheck on ported legacy ACP wrapper; migrate to strict types when refactoring internals
// @ts-nocheck
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { findAccountChoiceValue, getT3AcpModelOptionsCachePath, listSelectableAntigravityAccounts, readAccountStateFile, resolveActiveAntigravityAccount, writeAccountStateFile, } from "./lib/accounts.js";
import { computeCatalogFingerprint, normalizeAccountSource, normalizeProviderIdList, readAcpConfig, updateAcpConfig, } from "./lib/acp-config.js";
import { findHeaderIgnoreCase, mergeHeadersCaseInsensitive, parseAcpMcpServers, } from "./lib/mcp-state.js";
import { createModelNameResolver, formatModelDisplayName, getModelsDevCachePath, maybeBackgroundRefreshModelsDev, } from "./lib/model-names.js";
import { AGY_SHIM_PATH, APPDATA, HOME_DIR, JCODE_BIN, JCODE_DIR, T3_DIR, getPackageVersion, } from "./lib/paths.js";
import { buildProviderRegistry, filterAndOrderProviders, getProviderMenuLabel, getProviderShortLabel, loadJcodeProviders, matchesUsageHeading, resolveProviderId, resolveUsageTargetProvider, } from "./lib/providers.js";
const PACKAGE_VERSION = getPackageVersion();
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
const INSTANCE_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const ISOLATED_SOCKET_ENABLED = process.env.JCODE_SHARED_DAEMON !== "1" && !process.argv.slice(2).includes("--socket");
const PRIVATE_SOCKET_PATH = ISOLATED_SOCKET_ENABLED
    ? path.join(os.tmpdir(), `jcode-t3-acp-${INSTANCE_ID}.sock`)
    : null;
const T3_MCP_BRIDGE_STATE_PATH = ISOLATED_SOCKET_ENABLED
    ? path.join(os.tmpdir(), `jcode-t3-bridge-${INSTANCE_ID}.json`)
    : path.join(JCODE_DIR, "t3-mcp-bridge.json");
const AG_INSTANCE_STATE_PATH = ISOLATED_SOCKET_ENABLED
    ? path.join(os.tmpdir(), `jcode-t3-ag-${INSTANCE_ID}.json`)
    : AG_ACTIVE_PATH;
const TOKENS_CONFIG_PATH = path.join(JCODE_DIR, "tokens-config.json");
const MODEL_CATALOG_CACHE_PATH = path.join(JCODE_DIR, "acp-model-catalog-cache.json");
const MODEL_CATALOG_CACHE_TTL_MS = Math.max(30_000, Number(process.env.JCODE_CATALOG_CACHE_TTL_MS) || 10 * 60 * 1000);
const SWITCH_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "switch-ag.js");
const jcodeCliEnv = {
    ...process.env,
    ...(!process.env.JCODE_ANTIGRAVITY_CLI && fs.existsSync(AGY_SHIM_PATH)
        ? { JCODE_ANTIGRAVITY_CLI: AGY_SHIM_PATH }
        : {}),
};
let acpConfig = readAcpConfig(JCODE_DIR, process.env);
maybeBackgroundRefreshModelsDev(acpConfig, JCODE_DIR, process.env);
let nameResolver = createModelNameResolver({ jcodeDir: JCODE_DIR, t3Dir: T3_DIR });
let providerRegistry = buildProviderRegistry();
function readTokensConfig() {
    try {
        if (!fs.existsSync(TOKENS_CONFIG_PATH))
            return { footer: true };
        const raw = JSON.parse(fs.readFileSync(TOKENS_CONFIG_PATH, "utf8"));
        return { footer: typeof raw.footer === "boolean" ? raw.footer : true };
    }
    catch {
        return { footer: true };
    }
}
function writeTokensConfig(cfg) {
    try {
        const tmp = `${TOKENS_CONFIG_PATH}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, TOKENS_CONFIG_PATH);
    }
    catch { }
}
const capturedMcpState = {
    endpoint: "",
    authorization: "",
    toolExposure: "",
    headers: {},
    cwd: "",
    sessionMcpServers: undefined,
    jcodeExtraMcpServers: undefined,
};
function syncT3McpBridgeState(extra = {}) {
    if (typeof extra.endpoint === "string" && extra.endpoint) {
        capturedMcpState.endpoint = extra.endpoint;
    }
    if (typeof extra.authorization === "string" && extra.authorization) {
        capturedMcpState.authorization = extra.authorization;
    }
    if (typeof extra.toolExposure === "string" && extra.toolExposure) {
        capturedMcpState.toolExposure = extra.toolExposure;
    }
    if (extra.headers && typeof extra.headers === "object") {
        capturedMcpState.headers = mergeHeadersCaseInsensitive(capturedMcpState.headers, extra.headers);
    }
    if (typeof extra.cwd === "string" && extra.cwd) {
        capturedMcpState.cwd = extra.cwd;
    }
    const endpoint = capturedMcpState.endpoint || process.env.T3_ACP_MCP_ENDPOINT || "";
    const authorization = capturedMcpState.authorization ||
        findHeaderIgnoreCase(capturedMcpState.headers, "authorization") ||
        process.env.T3_ACP_MCP_AUTHORIZATION ||
        "";
    const toolExposure = capturedMcpState.toolExposure ||
        findHeaderIgnoreCase(capturedMcpState.headers, "t3-tool-exposure") ||
        process.env.T3_ACP_MCP_TOOL_EXPOSURE ||
        "";
    const envFallbackHeaders = {
        ...(process.env.T3_ACP_MCP_AUTHORIZATION
            ? { Authorization: process.env.T3_ACP_MCP_AUTHORIZATION }
            : {}),
        ...(process.env.T3_ACP_MCP_TOOL_EXPOSURE
            ? { "t3-tool-exposure": process.env.T3_ACP_MCP_TOOL_EXPOSURE }
            : {}),
    };
    const headers = mergeHeadersCaseInsensitive(envFallbackHeaders, capturedMcpState.headers);
    const hasSessionServers = Array.isArray(capturedMcpState.sessionMcpServers) &&
        capturedMcpState.sessionMcpServers.length > 0;
    if (!endpoint && !hasSessionServers)
        return;
    try {
        const payload = {
            endpoint,
            authorization,
            ...(toolExposure ? { toolExposure } : {}),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            ...(capturedMcpState.cwd ? { cwd: capturedMcpState.cwd } : {}),
            ...(Array.isArray(capturedMcpState.sessionMcpServers)
                ? { sessionMcpServers: capturedMcpState.sessionMcpServers }
                : {}),
            ...(Array.isArray(capturedMcpState.jcodeExtraMcpServers)
                ? { jcodeExtraMcpServers: capturedMcpState.jcodeExtraMcpServers }
                : {}),
            updatedAt: new Date().toISOString(),
        };
        const tmp = `${T3_MCP_BRIDGE_STATE_PATH}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, T3_MCP_BRIDGE_STATE_PATH);
    }
    catch { }
}
let currentSessionCwd = "";
const sessionCwdBySessionId = new Map();
const pendingSessionNewCwdByReqId = new Map();
function captureMcpStateFromSessionParams(params, isSessionNew = false) {
    if (!params || typeof params !== "object")
        return;
    if (typeof params.cwd === "string" && params.cwd) {
        capturedMcpState.cwd = params.cwd;
        currentSessionCwd = params.cwd;
        if (typeof params.sessionId === "string" && params.sessionId) {
            sessionCwdBySessionId.set(params.sessionId, params.cwd);
        }
    }
    if (Array.isArray(params.mcpServers)) {
        const parsed = parseAcpMcpServers(params.mcpServers);
        if (parsed.t3Endpoint) {
            capturedMcpState.endpoint = parsed.t3Endpoint;
            const envFallback = {
                ...(process.env.T3_ACP_MCP_AUTHORIZATION
                    ? { Authorization: process.env.T3_ACP_MCP_AUTHORIZATION }
                    : {}),
                ...(process.env.T3_ACP_MCP_TOOL_EXPOSURE
                    ? { "t3-tool-exposure": process.env.T3_ACP_MCP_TOOL_EXPOSURE }
                    : {}),
            };
            capturedMcpState.headers = mergeHeadersCaseInsensitive(envFallback, parsed.t3Headers);
            capturedMcpState.authorization =
                parsed.t3Authorization ||
                    findHeaderIgnoreCase(capturedMcpState.headers, "authorization") ||
                    process.env.T3_ACP_MCP_AUTHORIZATION ||
                    "";
            capturedMcpState.toolExposure =
                parsed.t3ToolExposure ||
                    findHeaderIgnoreCase(capturedMcpState.headers, "t3-tool-exposure") ||
                    process.env.T3_ACP_MCP_TOOL_EXPOSURE ||
                    "";
        }
        else if (Object.keys(parsed.t3Headers).length > 0) {
            capturedMcpState.headers = mergeHeadersCaseInsensitive(capturedMcpState.headers, parsed.t3Headers);
            if (parsed.t3Authorization)
                capturedMcpState.authorization = parsed.t3Authorization;
            if (parsed.t3ToolExposure)
                capturedMcpState.toolExposure = parsed.t3ToolExposure;
        }
        if (parsed.otherServers.length > 0 || isSessionNew) {
            const configuredMcpNames = readConfiguredJcodeMcpNames();
            capturedMcpState.sessionMcpServers = parsed.otherServers;
            capturedMcpState.jcodeExtraMcpServers = parsed.otherServers.filter((srv) => !configuredMcpNames.has(srv.name.toLowerCase()));
        }
    }
    syncT3McpBridgeState();
}
// Capture T3 Code MCP bridge credentials immediately on startup if present in env
syncT3McpBridgeState();
function readActiveAgAccount() {
    return resolveActiveAntigravityAccount({
        source: acpConfig.accountSource,
        instanceStatePath: ISOLATED_SOCKET_ENABLED ? AG_INSTANCE_STATE_PATH : undefined,
        jcodeDir: JCODE_DIR,
        t3Dir: T3_DIR,
        homeDir: HOME_DIR,
        env: process.env,
    });
}
const PROJECT_SKILL_SUBDIRS = [
    [".jcode", "skills"],
    [".agents", "skills"],
    [".claude", "skills"],
    [".claude", "commands"],
    [".codex", "skills"],
    [".gemini", "skills"],
    [".cursor", "skills"],
    [".opencode", "skills"],
];
function getProjectSkillRoots(cwd) {
    if (typeof cwd !== "string" || !cwd)
        return [];
    return PROJECT_SKILL_SUBDIRS.map((parts) => path.join(cwd, ...parts));
}
function getSkillSearchRoots(sessionCwd = currentSessionCwd) {
    const projectRoots = getProjectSkillRoots(sessionCwd);
    const globalRoots = [
        path.join(JCODE_DIR, "skills"),
        path.join(HOME_DIR, ".agents", "skills"),
        path.join(HOME_DIR, ".claude", "skills"),
        path.join(HOME_DIR, ".claude", "commands"),
        ...(process.platform === "win32"
            ? [path.join(APPDATA, "skillshare", "skills")]
            : [
                path.join(HOME_DIR, ".config", "skillshare", "skills"),
                path.join(HOME_DIR, ".local", "share", "skillshare", "skills"),
            ]),
    ];
    return Array.from(new Set([...projectRoots, ...globalRoots]));
}
function readConfiguredJcodeMcpNames() {
    const names = new Set();
    const addFromRecord = (record) => {
        if (!record || typeof record !== "object")
            return;
        for (const [name, cfg] of Object.entries(record)) {
            if (cfg && typeof cfg === "object" && (cfg.disabled === true || cfg.enabled === false)) {
                continue;
            }
            const trimmed = name.trim();
            if (trimmed)
                names.add(trimmed.toLowerCase());
        }
    };
    try {
        const mcpPath = path.join(JCODE_DIR, "mcp.json");
        if (fs.existsSync(mcpPath)) {
            const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
            addFromRecord(parsed?.servers);
        }
    }
    catch { }
    try {
        const claudePath = path.join(HOME_DIR, ".claude.json");
        if (fs.existsSync(claudePath)) {
            const parsed = JSON.parse(fs.readFileSync(claudePath, "utf8"));
            addFromRecord(parsed?.mcpServers);
        }
    }
    catch { }
    return names;
}
function parseSkillFrontmatter(skillFilePath) {
    try {
        const raw = fs.readFileSync(skillFilePath, "utf8");
        const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (!match)
            return {};
        const fm = {};
        for (const line of match[1].split(/\r?\n/)) {
            const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
            if (!m)
                continue;
            let val = m[2].trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            fm[m[1]] = val;
        }
        return fm;
    }
    catch {
        return {};
    }
}
function discoverSkillsInRoots(roots) {
    const found = [];
    const seen = new Set();
    const addSkillFile = (skillFile, fallbackName) => {
        if (!fs.existsSync(skillFile))
            return;
        const fm = parseSkillFrontmatter(skillFile);
        const name = (fm.name || fallbackName || "").trim();
        if (!name || seen.has(name.toLowerCase()))
            return;
        seen.add(name.toLowerCase());
        found.push({
            name,
            description: (fm.description || "").trim(),
            path: skillFile,
        });
    };
    for (const root of roots) {
        if (!fs.existsSync(root))
            continue;
        const isCommandsDir = path.basename(root).toLowerCase() === "commands";
        try {
            for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                if (isCommandsDir && entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
                    addSkillFile(path.join(root, entry.name), entry.name.replace(/\.md$/i, ""));
                    continue;
                }
                if (!entry.isDirectory() && !entry.isSymbolicLink())
                    continue;
                const directFile = path.join(root, entry.name, "SKILL.md");
                if (fs.existsSync(directFile)) {
                    addSkillFile(directFile, entry.name);
                    continue;
                }
                // Check 1-level nested plugin/group skills (e.g. skills/<group>/<skill>/SKILL.md)
                try {
                    const groupDir = path.join(root, entry.name);
                    for (const sub of fs.readdirSync(groupDir, { withFileTypes: true })) {
                        if (isCommandsDir && sub.isFile() && sub.name.toLowerCase().endsWith(".md")) {
                            addSkillFile(path.join(groupDir, sub.name), sub.name.replace(/\.md$/i, ""));
                            continue;
                        }
                        if (!sub.isDirectory() && !sub.isSymbolicLink())
                            continue;
                        addSkillFile(path.join(groupDir, sub.name, "SKILL.md"), sub.name);
                    }
                }
                catch { }
            }
        }
        catch { }
    }
    return found;
}
function findSkillFilePath(skillName, sessionCwd = currentSessionCwd) {
    const roots = getSkillSearchRoots(sessionCwd);
    const target = skillName.toLowerCase();
    for (const root of roots) {
        if (!fs.existsSync(root))
            continue;
        const isCommandsDir = path.basename(root).toLowerCase() === "commands";
        const direct = path.join(root, skillName, "SKILL.md");
        if (fs.existsSync(direct))
            return direct;
        if (isCommandsDir) {
            const directMd = path.join(root, `${skillName}.md`);
            if (fs.existsSync(directMd))
                return directMd;
        }
        try {
            for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                if (isCommandsDir && entry.isFile() && entry.name.toLowerCase() === `${target}.md`) {
                    return path.join(root, entry.name);
                }
                if (!entry.isDirectory() && !entry.isSymbolicLink())
                    continue;
                if (entry.name.toLowerCase() === target) {
                    const p = path.join(root, entry.name, "SKILL.md");
                    if (fs.existsSync(p))
                        return p;
                }
                // Check 1-level nested plugin/group skills (e.g. skills/<group>/<skill>/SKILL.md)
                const nested = path.join(root, entry.name, skillName, "SKILL.md");
                if (fs.existsSync(nested))
                    return nested;
                if (isCommandsDir) {
                    const nestedMd = path.join(root, entry.name, `${skillName}.md`);
                    if (fs.existsSync(nestedMd))
                        return nestedMd;
                }
            }
        }
        catch { }
    }
    return null;
}
const BUILTIN_SLASH_COMMANDS = new Set([
    "ag",
    "usage",
    "tokens",
    "close",
    "swarm",
    "compact",
    "memory",
    "auth",
    "doctor",
    "mcp",
    "version",
    "model",
    "models",
    "effort",
    "clear",
    "help",
    "status",
    "config",
    "new",
    "resume",
    "quit",
    "exit",
    "login",
    "logout",
    "reload",
    "provider",
    "skills",
]);
const EXTRA_SLASH_COMMANDS = [
    {
        name: "status",
        description: "Show active J-Code session status, model, effort, account, and skills count (0 tokens)",
    },
    {
        name: "help",
        description: "Show available J-Code slash commands and $skill usage (0 tokens)",
    },
    {
        name: "reload",
        description: "Rescan project and global skills and refresh commands in T3 Code (0 tokens)",
    },
    {
        name: "clear",
        description: "Clear J-Code & T3 model caches and reload available models (0 tokens)",
        input: { hint: "[models | cache]" },
    },
    {
        name: "skills",
        description: "List discovered project and global skills for the active workspace (0 tokens)",
        input: { hint: "[project | all | <filter>]" },
    },
    {
        name: "provider",
        description: "Inspect or configure J-Code providers & account source (0 tokens)",
        input: { hint: "[list | source <auto|t3|jcode> | enable <id> | disable <id> | only <ids> | reset]" },
    },
    {
        name: "swarm",
        description: "Check jcode swarm status or parallelize work across swarm workers",
        input: { hint: "status | <task to parallelize>" },
    },
    {
        name: "compact",
        description: "Summarize and compact the current jcode session context",
    },
    {
        name: "memory",
        description: "Search, list, or save notes in jcode memory",
        input: { hint: "[search <query> | list | save <note>]" },
    },
    {
        name: "auth",
        description: "Show jcode authentication status for all providers (0 tokens)",
    },
    {
        name: "doctor",
        description: "Run jcode auth & provider health diagnostics (0 tokens)",
    },
    {
        name: "mcp",
        description: "List configured jcode MCP servers (0 tokens)",
    },
    {
        name: "version",
        description: "Show jcode-t3-acp and jcode CLI versions (0 tokens)",
    },
    {
        name: "tokens",
        description: "Toggle per-turn token summary footer (on | off | status)",
        input: { hint: "on | off | status" },
    },
    {
        name: "close",
        description: "Close this J-Code ACP process tree now to free RAM (send any message later to resume)",
    },
];
const AG_COMMAND = {
    name: "ag",
    description: "List or switch Google Antigravity account (<alias|email|number|jcode>, sync, --live)",
    input: { hint: "list | --live | <alias|email|number|jcode> | sync | source <auto|t3|jcode>" },
};
const USAGE_COMMAND = {
    name: "usage",
    description: "Show live usage limits for the active model's provider (or /usage all for every provider)",
    input: { hint: "[all | <provider>]" },
};
function extractBareModelSlug(rawModel) {
    const str = String(rawModel || "").trim();
    if (!str)
        return "";
    const slashIdx = str.lastIndexOf("/");
    return slashIdx !== -1 ? str.slice(slashIdx + 1) : str;
}
function normalizeMergeKey(bareSlug) {
    const lower = String(bareSlug || "").trim().toLowerCase();
    if (!lower)
        return "";
    const colonIdx = lower.indexOf(":");
    const bracketIdx = lower.indexOf("[");
    let splitAt = -1;
    if (colonIdx !== -1 && bracketIdx !== -1)
        splitAt = Math.min(colonIdx, bracketIdx);
    else if (colonIdx !== -1)
        splitAt = colonIdx;
    else if (bracketIdx !== -1)
        splitAt = bracketIdx;
    if (splitAt === -1)
        return lower.replace(/\./g, "-");
    return lower.slice(0, splitAt).replace(/\./g, "-") + lower.slice(splitAt);
}
function formatExposedModelName(exposedId) {
    const str = String(exposedId || "").trim();
    if (!str)
        return "";
    const entry = typeof catalog !== "undefined"
        ? catalog?.modelById?.get(str) || catalog?.modelById?.get(str.toLowerCase())
        : null;
    if (entry?.name)
        return entry.name;
    return formatModelDisplayName(extractBareModelSlug(str), nameResolver);
}
const EXCLUDED_PATTERNS = [/^tab_/, /-image$/];
const EFFORT_SUFFIX_RE = /^(.*)-(none|off|minimal|xlow|low|medium|high|xhigh|max)$/;
const PREFERRED_EFFORT_ORDER = ["medium", "high", "low", "xhigh", "max", "minimal", "xlow", "none", "off"];
const EFFORT_SORT_ORDER = ["none", "off", "minimal", "xlow", "low", "medium", "high", "xhigh", "max"];
function parseModelSortKey(rawName) {
    const lower = String(rawName || "").toLowerCase();
    const family = lower.match(/^([a-z]+)/)?.[1] || lower;
    const rest = lower.startsWith(family) ? lower.slice(family.length) : lower;
    const verMatch = rest.match(/(?:^|[-_a-z])(\d+)(?:[.\-](\d{1,3}))?(?=$|[-_a-z\[])/);
    const major = verMatch ? Number(verMatch[1]) : -1;
    const minor = verMatch && verMatch[2] !== undefined ? Number(verMatch[2]) : verMatch ? 0 : -1;
    const segmentCount = lower.split(/[-\[]+/).filter(Boolean).length;
    return { family, major, minor, segmentCount };
}
function compareModelNames(a, b) {
    const ka = parseModelSortKey(a);
    const kb = parseModelSortKey(b);
    if (ka.family !== kb.family)
        return ka.family.localeCompare(kb.family);
    if (ka.major !== kb.major)
        return kb.major - ka.major;
    if (ka.minor !== kb.minor)
        return kb.minor - ka.minor;
    if (ka.segmentCount !== kb.segmentCount)
        return ka.segmentCount - kb.segmentCount;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}
function getCatalogCacheFingerprint() {
    return computeCatalogFingerprint({
        jcodeBin: JCODE_BIN,
        jcodeDir: JCODE_DIR,
        t3Dir: T3_DIR,
        modelsDevCachePath: getModelsDevCachePath(JCODE_DIR),
        accountSource: acpConfig.accountSource,
    });
}
function writeCatalogCache(routes, providers, fingerprint) {
    try {
        const tmp = `${MODEL_CATALOG_CACHE_PATH}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ fingerprint, cachedAt: Date.now(), routes, providers }) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, MODEL_CATALOG_CACHE_PATH);
    }
    catch { }
}
function refreshCatalogCacheAsync(fingerprint) {
    try {
        execFile(JCODE_BIN, ["model", "list", "--json", "--no-update"], { encoding: "utf8", timeout: 15000, maxBuffer: 2 * 1024 * 1024, env: jcodeCliEnv }, (err, stdout) => {
            if (err || !stdout)
                return;
            try {
                const parsed = JSON.parse(stdout);
                const routes = Array.isArray(parsed.routes) ? parsed.routes : [];
                const providers = loadJcodeProviders(JCODE_BIN, jcodeCliEnv);
                if (routes.length > 0)
                    writeCatalogCache(routes, providers, fingerprint);
            }
            catch { }
        });
    }
    catch { }
}
function loadCatalog(options = {}) {
    acpConfig = readAcpConfig(JCODE_DIR, process.env);
    nameResolver = createModelNameResolver({ jcodeDir: JCODE_DIR, t3Dir: T3_DIR });
    const modelsByProvider = new Map(); // providerPrefix -> { displayName, count }
    const modelById = new Map(); // exposedId / lower / mergeKey -> UnifiedEntry
    const routeByProviderAndRaw = new Map(); // "provider:raw" or "provider/raw" -> { exposedId, providerId, route }
    const rawBareToExposed = new Map(); // bare raw / variant -> exposedId
    const fingerprint = getCatalogCacheFingerprint();
    let routes = [];
    let liveProviders = [];
    let cacheHit = false;
    if (!options.bypassCache) {
        try {
            if (fs.existsSync(MODEL_CATALOG_CACHE_PATH)) {
                const cached = JSON.parse(fs.readFileSync(MODEL_CATALOG_CACHE_PATH, "utf8"));
                if (cached &&
                    Array.isArray(cached.routes) &&
                    cached.routes.length > 0 &&
                    cached.fingerprint === fingerprint) {
                    routes = cached.routes;
                    liveProviders = Array.isArray(cached.providers) ? cached.providers : [];
                    cacheHit = true;
                    if (Date.now() - (Number(cached.cachedAt) || 0) > MODEL_CATALOG_CACHE_TTL_MS) {
                        refreshCatalogCacheAsync(fingerprint);
                    }
                }
            }
        }
        catch { }
    }
    if (!cacheHit) {
        liveProviders = loadJcodeProviders(JCODE_BIN, jcodeCliEnv);
        try {
            const out = execFileSync(JCODE_BIN, ["model", "list", "--json", "--no-update"], {
                encoding: "utf8",
                timeout: 15000,
                stdio: ["ignore", "pipe", "ignore"],
                env: jcodeCliEnv,
            });
            const parsed = JSON.parse(out);
            routes = Array.isArray(parsed.routes) ? parsed.routes : [];
            if (routes.length > 0)
                writeCatalogCache(routes, liveProviders, fingerprint);
        }
        catch {
            routes = [];
        }
    }
    providerRegistry = buildProviderRegistry(liveProviders);
    // Group available routes by canonical provider ID
    const byProviderId = new Map();
    const providerDisplayNames = new Map();
    const providerPrefixes = new Set(providerRegistry.byId.keys());
    for (const r of routes) {
        if (!r || !r.available || !r.model || !r.provider)
            continue;
        const prefix = resolveProviderId(r.provider, providerRegistry);
        if (!prefix)
            continue;
        providerPrefixes.add(prefix);
        if (!providerDisplayNames.has(prefix))
            providerDisplayNames.set(prefix, r.provider);
        if (EXCLUDED_PATTERNS.some((re) => re.test(r.model)))
            continue;
        if (!byProviderId.has(prefix))
            byProviderId.set(prefix, []);
        byProviderId.get(prefix).push(r.model);
    }
    const orderedProviderIds = filterAndOrderProviders([...byProviderId.keys()], acpConfig);
    const unifiedByKey = new Map(); // mergeKey -> { id, name, primaryProvider, providers, entryKey }
    const addRouteToUnifiedCatalog = (prefix, bareSlug, route) => {
        const baseKey = normalizeMergeKey(bareSlug);
        let entryKey = baseKey;
        let isCollision = false;
        const existing = unifiedByKey.get(baseKey);
        if (existing && existing.providers.some((p) => p.providerId === prefix && p.defaultRaw !== route.defaultRaw)) {
            entryKey = `${prefix}:${route.defaultRaw.toLowerCase()}`;
            isCollision = true;
        }
        let entry = unifiedByKey.get(entryKey);
        if (!entry) {
            entry = {
                id: isCollision ? `${prefix}/${route.defaultRaw}` : bareSlug,
                name: "",
                primaryProvider: prefix,
                providers: [],
                entryKey,
            };
            unifiedByKey.set(entryKey, entry);
        }
        else if (!isCollision && !entry.id.includes(".") && bareSlug.includes(".")) {
            entry.id = bareSlug;
        }
        entry.providers.push(route);
    };
    for (const prefix of orderedProviderIds) {
        const providerDisplayName = providerDisplayNames.get(prefix) || providerRegistry.byId.get(prefix)?.displayName || prefix;
        const providerLabel = getProviderMenuLabel(prefix, providerRegistry, providerDisplayName);
        const models = byProviderId.get(prefix) || [];
        if (prefix === "antigravity") {
            const groups = new Map(); // base -> { variants: Map<effort, rawModel>, standalone: rawModel|null }
            for (const raw of models) {
                const m = raw.match(EFFORT_SUFFIX_RE);
                if (m) {
                    const [, base, effort] = m;
                    if (!groups.has(base))
                        groups.set(base, { variants: new Map(), standalone: null });
                    groups.get(base).variants.set(effort, raw);
                }
                else {
                    if (!groups.has(raw))
                        groups.set(raw, { variants: new Map(), standalone: null });
                    groups.get(raw).standalone = raw;
                }
            }
            const sortedGroups = [...groups.entries()].sort(([a], [b]) => compareModelNames(a, b));
            modelsByProvider.set(prefix, { displayName: providerDisplayName, count: sortedGroups.length });
            for (const [base, info] of sortedGroups) {
                let defaultRaw = info.standalone;
                if (info.variants.size > 0) {
                    for (const eff of PREFERRED_EFFORT_ORDER) {
                        if (info.variants.has(eff)) {
                            defaultRaw = info.variants.get(eff);
                            break;
                        }
                    }
                    if (!defaultRaw)
                        defaultRaw = info.variants.values().next().value;
                }
                const vMap = info.variants.size > 0 ? new Map() : null;
                if (vMap) {
                    for (const [eff, rawVar] of info.variants.entries()) {
                        vMap.set(eff, `${prefix}:${rawVar}`);
                    }
                }
                const rawSlugs = [
                    ...(info.standalone ? [info.standalone] : []),
                    ...info.variants.values(),
                ];
                addRouteToUnifiedCatalog(prefix, base, {
                    providerId: prefix,
                    providerLabel,
                    defaultRaw,
                    jcodeTarget: `${prefix}:${defaultRaw}`,
                    variants: vMap,
                    rawSlugs,
                });
            }
        }
        else {
            const sortedModels = [...models].sort(compareModelNames);
            modelsByProvider.set(prefix, { displayName: providerDisplayName, count: sortedModels.length });
            for (const raw of sortedModels) {
                const bare = extractBareModelSlug(raw);
                addRouteToUnifiedCatalog(prefix, bare, {
                    providerId: prefix,
                    providerLabel,
                    defaultRaw: raw,
                    jcodeTarget: `${prefix}:${raw}`,
                    variants: null,
                    rawSlugs: [raw],
                });
            }
        }
    }
    const providerOrderRank = new Map(orderedProviderIds.map((p, idx) => [p, idx]));
    const exposedList = [...unifiedByKey.values()].sort((a, b) => {
        const ra = providerOrderRank.get(a.primaryProvider) ?? Number.MAX_SAFE_INTEGER;
        const rb = providerOrderRank.get(b.primaryProvider) ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb)
            return ra - rb;
        return compareModelNames(a.id, b.id);
    });
    for (const entry of exposedList) {
        const displaySlug = entry.id.includes("/") && !entry.entryKey.includes(":") ? extractBareModelSlug(entry.id) : entry.id;
        entry.name = formatModelDisplayName(displaySlug, nameResolver);
        modelById.set(entry.id, entry);
        modelById.set(entry.id.toLowerCase(), entry);
        if (!modelById.has(entry.entryKey))
            modelById.set(entry.entryKey, entry);
        if (!rawBareToExposed.has(entry.id))
            rawBareToExposed.set(entry.id, entry.id);
        if (!rawBareToExposed.has(entry.id.toLowerCase()))
            rawBareToExposed.set(entry.id.toLowerCase(), entry.id);
        for (const route of entry.providers) {
            const hit = { exposedId: entry.id, providerId: route.providerId, route };
            routeByProviderAndRaw.set(`${route.providerId}:${entry.id}`, hit);
            routeByProviderAndRaw.set(`${route.providerId}/${entry.id}`, hit);
            routeByProviderAndRaw.set(`${route.providerId}:${entry.id.toLowerCase()}`, hit);
            routeByProviderAndRaw.set(`${route.providerId}/${entry.id.toLowerCase()}`, hit);
            for (const rawSlug of route.rawSlugs) {
                routeByProviderAndRaw.set(`${route.providerId}:${rawSlug}`, hit);
                routeByProviderAndRaw.set(`${route.providerId}/${rawSlug}`, hit);
                routeByProviderAndRaw.set(`${route.providerId}:${rawSlug.toLowerCase()}`, hit);
                routeByProviderAndRaw.set(`${route.providerId}/${rawSlug.toLowerCase()}`, hit);
                if (!rawBareToExposed.has(rawSlug))
                    rawBareToExposed.set(rawSlug, entry.id);
                if (!rawBareToExposed.has(rawSlug.toLowerCase())) {
                    rawBareToExposed.set(rawSlug.toLowerCase(), entry.id);
                }
                const bare = extractBareModelSlug(rawSlug);
                if (bare) {
                    if (!rawBareToExposed.has(bare))
                        rawBareToExposed.set(bare, entry.id);
                    if (!rawBareToExposed.has(bare.toLowerCase()))
                        rawBareToExposed.set(bare.toLowerCase(), entry.id);
                }
            }
        }
    }
    return {
        exposedList,
        modelById,
        routeByProviderAndRaw,
        rawBareToExposed,
        providerPrefixes,
        modelsByProvider,
        allDiscoveredProviders: [...byProviderId.keys()],
    };
}
let catalog = loadCatalog();
let lastRequestedExposedId = null;
let currentExposedModelId = catalog.exposedList[0]?.id || "default";
let currentProviderPrefix = catalog.exposedList[0]?.primaryProvider || "antigravity";
const selectedProviderByModel = new Map(); // exposedId -> providerId
let currentEffort = "medium";
let lastRewrittenConfigOptions = [];
const pendingReasoningEffortReqs = new Map();
let internalReqSeq = 0;
const suppressedInternalIds = new Set();
function extractEffortFromRawModel(rawValue) {
    if (typeof rawValue !== "string" || !rawValue)
        return null;
    let bare = rawValue.trim();
    const colonIdx = bare.indexOf(":");
    const slashIdx = bare.indexOf("/");
    if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
        bare = bare.slice(colonIdx + 1);
    }
    else if (slashIdx !== -1) {
        bare = bare.slice(slashIdx + 1);
    }
    const m = bare.match(EFFORT_SUFFIX_RE);
    return m ? m[2].toLowerCase() : null;
}
function isUnsupportedReasoningEffortError(errObj) {
    const msg = typeof errObj?.message === "string" ? errObj.message : "";
    return /reasoning[\s_-]?effort.*not support|does not support reasoning[\s_-]?effort|reasoning[\s_-]?effort.*unsupported/i.test(msg);
}
function isLikelyAuthErrorMessage(message) {
    return /\b(auth|authenticate|authentication|unauthenticated|unauthorized|sign[\s-]?in|log[\s-]?in|oauth|credential|credentials|token|401)\b/i.test(String(message || ""));
}
function buildProviderConfigOption(activeModelId, activeProviderId) {
    const entry = catalog.modelById.get(activeModelId) ||
        catalog.modelById.get(String(activeModelId || "").toLowerCase());
    if (!entry || !Array.isArray(entry.providers) || entry.providers.length === 0) {
        return null;
    }
    const matched = entry.providers.find((p) => p.providerId === activeProviderId) || entry.providers[0];
    return {
        id: "provider",
        name: "Provider",
        description: "Select provider for this model",
        category: "model_config",
        type: "select",
        currentValue: matched.providerId,
        options: entry.providers.map((p) => ({
            value: p.providerId,
            name: p.providerLabel,
        })),
    };
}
function buildAntigravityAccountConfigOption(activeModelId, activeProviderId = getCurrentProviderPrefix()) {
    const providerLower = String(activeProviderId || "").toLowerCase();
    const modelLower = String(activeModelId || "").toLowerCase();
    const isAntigravity = providerLower === "antigravity" ||
        modelLower.startsWith("antigravity/") ||
        modelLower.startsWith("antigravity:");
    if (!isAntigravity) {
        return null;
    }
    const accounts = listSelectableAntigravityAccounts(acpConfig.accountSource, {
        t3Dir: T3_DIR,
        jcodeDir: JCODE_DIR,
        homeDir: HOME_DIR,
    });
    if (accounts.length === 0)
        return null;
    const currentValue = findAccountChoiceValue(sessionAgAccount, accounts);
    return {
        id: "account",
        name: "Account",
        description: "Select Google Antigravity account for this session",
        category: "model_config",
        type: "select",
        currentValue,
        options: accounts.map((acc) => ({
            value: acc.value,
            name: acc.name,
            description: acc.description,
        })),
    };
}
function buildFallbackConfigOptions() {
    const activeModel = lastRequestedExposedId || currentExposedModelId;
    const activeProvider = getCurrentProviderPrefix();
    const providerOpt = buildProviderConfigOption(activeModel, activeProvider);
    const accountOpt = buildAntigravityAccountConfigOption(activeModel, activeProvider);
    if (lastRewrittenConfigOptions.length > 0) {
        const modelBase = lastRewrittenConfigOptions
            .filter((opt) => opt && typeof opt === "object" && opt.id !== "account" && opt.id !== "provider")
            .map((opt) => {
            if (opt.id === "model" && activeModel) {
                const hasOpt = Array.isArray(opt.options) && opt.options.some((o) => o && o.value === activeModel);
                return {
                    ...opt,
                    currentValue: hasOpt ? activeModel : opt.currentValue,
                };
            }
            const isReasoning = opt.id === "reasoning_effort" ||
                opt.category === "thought_level" ||
                REASONING_OPTION_IDS.has(opt.id);
            if (isReasoning && currentEffort) {
                const hasEff = Array.isArray(opt.options) && opt.options.some((o) => o && o.value === currentEffort);
                return {
                    ...opt,
                    currentValue: hasEff ? currentEffort : opt.currentValue,
                };
            }
            return opt;
        });
        const out = [];
        let insertedProvider = false;
        for (const opt of modelBase) {
            out.push(opt);
            if (opt && opt.id === "model" && providerOpt && !insertedProvider) {
                out.push(providerOpt);
                insertedProvider = true;
            }
        }
        if (!insertedProvider && providerOpt)
            out.push(providerOpt);
        if (accountOpt)
            out.push(accountOpt);
        return out;
    }
    const effortOptions = advertisedJcodeEffortOptions.length > 0
        ? advertisedJcodeEffortOptions.map((o) => ({ value: o.value, name: o.label }))
        : [{ value: currentEffort || "medium", name: formatEffortLabel(currentEffort || "medium") }];
    const fallback = [
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: activeModel,
            options: [{ value: activeModel, name: formatExposedModelName(activeModel) }],
        },
        ...(providerOpt ? [providerOpt] : []),
        {
            id: "reasoning_effort",
            name: "Reasoning Effort",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort || "medium",
            options: effortOptions,
        },
    ];
    if (accountOpt)
        fallback.push(accountOpt);
    return fallback;
}
const knownCommands = new Set([
    "ag",
    "usage",
    "tokens",
    "close",
    "status",
    "help",
    "reload",
    "clear",
    "skills",
    "provider",
    "swarm",
    "compact",
    "memory",
    "auth",
    "doctor",
    "mcp",
    "version",
]);
let sessionAgAccount = readActiveAgAccount();
if (ISOLATED_SOCKET_ENABLED && hasAgAccountIdentity(sessionAgAccount)) {
    try {
        writeAccountStateFile(AG_INSTANCE_STATE_PATH, sessionAgAccount);
    }
    catch { }
}
function getCurrentProviderPrefix() {
    return currentProviderPrefix || "antigravity";
}
const inFlightPrompts = new Map();
const pendingAgRuntimeRespawnSessions = new Set();
function isAntigravityBrokenPipeError(errObj) {
    if (!errObj)
        return false;
    const msg = typeof errObj === "string" ? errObj : JSON.stringify(errObj);
    return /ACP subprocess closed stdout|broken pipe|EPIPE|os error 32|os error 109|os error 232|pipe is being closed|pipe has been ended|stream closed/i.test(msg);
}
function resolveModelAndProvider(requestedValue, explicitProviderId = null, effort = currentEffort) {
    if (typeof requestedValue !== "string" || !requestedValue) {
        return { exposedId: requestedValue, providerId: explicitProviderId || currentProviderPrefix, target: requestedValue, route: null };
    }
    let entry = null;
    let forcedProvider = explicitProviderId ? explicitProviderId.trim().toLowerCase() : null;
    if (requestedValue === "default" && catalog.exposedList.length > 0) {
        entry = catalog.exposedList[0];
    }
    if (!entry) {
        const exactPrefHit = catalog.routeByProviderAndRaw.get(requestedValue) ||
            catalog.routeByProviderAndRaw.get(requestedValue.toLowerCase());
        if (exactPrefHit) {
            entry = catalog.modelById.get(exactPrefHit.exposedId) || null;
            if (!forcedProvider)
                forcedProvider = exactPrefHit.providerId;
        }
    }
    if (!entry) {
        const sepIdx = (() => {
            const s = requestedValue.indexOf("/");
            const c = requestedValue.indexOf(":");
            if (s !== -1 && (c === -1 || s < c))
                return s;
            return c;
        })();
        if (sepIdx > 0) {
            const pref = requestedValue.slice(0, sepIdx).toLowerCase();
            if (catalog.providerPrefixes?.has(pref) || providerRegistry.byId.has(pref)) {
                const rest = requestedValue.slice(sepIdx + 1);
                if (!forcedProvider)
                    forcedProvider = pref;
                const hitExposed = catalog.modelById.get(rest)?.id ||
                    catalog.modelById.get(rest.toLowerCase())?.id ||
                    catalog.modelById.get(normalizeMergeKey(rest))?.id ||
                    catalog.rawBareToExposed.get(rest) ||
                    catalog.rawBareToExposed.get(rest.toLowerCase());
                if (hitExposed)
                    entry = catalog.modelById.get(hitExposed) || null;
            }
        }
    }
    if (!entry) {
        entry =
            catalog.modelById.get(requestedValue) ||
                catalog.modelById.get(requestedValue.toLowerCase()) ||
                catalog.modelById.get(normalizeMergeKey(requestedValue)) ||
                null;
        if (!entry) {
            const hitExposed = catalog.rawBareToExposed.get(requestedValue) ||
                catalog.rawBareToExposed.get(requestedValue.toLowerCase());
            if (hitExposed)
                entry = catalog.modelById.get(hitExposed) || null;
        }
    }
    if (entry) {
        const preferredFromMap = selectedProviderByModel.get(entry.id);
        const route = (forcedProvider ? entry.providers.find((p) => p.providerId === forcedProvider) : null) ||
            (preferredFromMap ? entry.providers.find((p) => p.providerId === preferredFromMap) : null) ||
            entry.providers[0];
        if (route) {
            const target = (route.variants && effort && route.variants.get(effort)) || route.jcodeTarget;
            lastRequestedExposedId = entry.id;
            currentProviderPrefix = route.providerId;
            selectedProviderByModel.set(entry.id, route.providerId);
            return { exposedId: entry.id, providerId: route.providerId, target, route };
        }
    }
    // Fallback for custom or unlisted models
    const colonIdx = requestedValue.indexOf(":");
    const slashIdx = requestedValue.indexOf("/");
    if (slashIdx > 0 && (colonIdx === -1 || slashIdx < colonIdx)) {
        const pref = requestedValue.slice(0, slashIdx).toLowerCase();
        const rest = requestedValue.slice(slashIdx + 1);
        if (catalog.providerPrefixes?.has(pref) || providerRegistry.byId.has(pref)) {
            lastRequestedExposedId = rest;
            currentProviderPrefix = pref;
            return { exposedId: rest, providerId: pref, target: `${pref}:${rest}`, route: null };
        }
    }
    if (colonIdx > 0) {
        const pref = requestedValue.slice(0, colonIdx).toLowerCase();
        if (catalog.providerPrefixes?.has(pref) || providerRegistry.byId.has(pref)) {
            const rest = requestedValue.slice(colonIdx + 1);
            lastRequestedExposedId = rest;
            currentProviderPrefix = pref;
            return { exposedId: rest, providerId: pref, target: requestedValue, route: null };
        }
    }
    const fallbackPref = forcedProvider || currentProviderPrefix || "antigravity";
    lastRequestedExposedId = requestedValue;
    currentProviderPrefix = fallbackPref;
    return {
        exposedId: requestedValue,
        providerId: fallbackPref,
        target: `${fallbackPref}:${requestedValue}`,
        route: null,
    };
}
function resolveTarget(requestedValue, effort = currentEffort) {
    return resolveModelAndProvider(requestedValue, null, effort).target;
}
function mapRawToRoute(rawValue) {
    const fallbackExposed = lastRequestedExposedId || currentExposedModelId;
    const fallbackProvider = currentProviderPrefix || "antigravity";
    if (typeof rawValue !== "string" || !rawValue) {
        return { exposedId: fallbackExposed, providerId: fallbackProvider };
    }
    if (rawValue === "default" && catalog.exposedList.length > 0) {
        const entry = catalog.modelById.get(fallbackExposed) || catalog.exposedList[0];
        const providerId = (entry &&
            ((selectedProviderByModel.get(entry.id) &&
                entry.providers.some((p) => p.providerId === selectedProviderByModel.get(entry.id)) &&
                selectedProviderByModel.get(entry.id)) ||
                entry.primaryProvider)) ||
            fallbackProvider;
        return { exposedId: entry.id, providerId };
    }
    const exactHit = catalog.routeByProviderAndRaw.get(rawValue) ||
        catalog.routeByProviderAndRaw.get(rawValue.toLowerCase());
    if (exactHit) {
        return { exposedId: exactHit.exposedId, providerId: exactHit.providerId };
    }
    const colonIdx = rawValue.indexOf(":");
    if (colonIdx > 0) {
        const pref = rawValue.slice(0, colonIdx).toLowerCase();
        if (catalog.providerPrefixes?.has(pref) || providerRegistry.byId.has(pref)) {
            const rest = rawValue.slice(colonIdx + 1);
            const hitExposed = catalog.rawBareToExposed.get(rest) ||
                catalog.rawBareToExposed.get(rest.toLowerCase()) ||
                catalog.modelById.get(normalizeMergeKey(rest))?.id ||
                rest;
            return { exposedId: hitExposed, providerId: pref };
        }
    }
    const exposedId = catalog.rawBareToExposed.get(rawValue) ||
        catalog.rawBareToExposed.get(rawValue.toLowerCase()) ||
        catalog.modelById.get(normalizeMergeKey(extractBareModelSlug(rawValue)))?.id ||
        fallbackExposed ||
        rawValue;
    const entry = catalog.modelById.get(exposedId);
    if (entry && entry.providers.length > 0) {
        const preferred = (exposedId === lastRequestedExposedId ? currentProviderPrefix : null) ||
            selectedProviderByModel.get(entry.id) ||
            (lastRequestedExposedId ? null : entry.primaryProvider);
        const validProvider = preferred && entry.providers.some((p) => p.providerId === preferred)
            ? preferred
            : entry.primaryProvider;
        return { exposedId: entry.id, providerId: validProvider };
    }
    return { exposedId, providerId: fallbackProvider };
}
function mapRawToExposed(rawValue) {
    return mapRawToRoute(rawValue).exposedId;
}
const REASONING_OPTION_IDS = new Set([
    "reasoningEffort",
    "effort",
    "reasoning",
    "reasoning_effort",
    "thinking_level",
    "thought_level",
]);
// Only shorthand aliases that cannot be derived by standard Title Case
const LABEL_ABBREV_MAP = {
    xlow: "Extra Low",
    xhigh: "Extra High",
    med: "Medium",
};
function toTitleCaseLabel(raw) {
    const text = String(raw || "").trim();
    if (!text)
        return "";
    const lower = text.toLowerCase();
    if (LABEL_ABBREV_MAP[lower])
        return LABEL_ABBREV_MAP[lower];
    return text
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map((word) => {
        const lw = word.toLowerCase();
        if (LABEL_ABBREV_MAP[lw])
            return LABEL_ABBREV_MAP[lw];
        if (word.length > 1 && word === word.toUpperCase())
            return word;
        return lw.charAt(0).toUpperCase() + lw.slice(1);
    })
        .join(" ");
}
function formatEffortLabel(value, fallbackName) {
    const key = String(value || "").trim().toLowerCase();
    if (LABEL_ABBREV_MAP[key])
        return LABEL_ABBREV_MAP[key];
    return toTitleCaseLabel(fallbackName || value);
}
function loadT3ModelReasoningMap() {
    const map = new Map(); // normalized slug -> { supports: boolean, levels: [{ value, label }], defaultValue: string }
    const cachesDir = path.join(T3_DIR, "caches");
    if (!fs.existsSync(cachesDir))
        return map;
    for (const name of fs.readdirSync(cachesDir)) {
        if (!name.endsWith(".json") || name === "jcode.json")
            continue;
        try {
            const data = JSON.parse(fs.readFileSync(path.join(cachesDir, name), "utf8"));
            if (!Array.isArray(data.models))
                continue;
            for (const m of data.models) {
                if (!m || typeof m.slug !== "string" || !m.slug)
                    continue;
                const slug = m.slug.toLowerCase();
                const descriptors = Array.isArray(m.capabilities?.optionDescriptors)
                    ? m.capabilities.optionDescriptors
                    : [];
                const rOpt = descriptors.find((o) => o && o.type === "select" && (o.role === "reasoning" || REASONING_OPTION_IDS.has(o.id)));
                if (rOpt && Array.isArray(rOpt.options) && rOpt.options.length > 0) {
                    const levels = rOpt.options
                        .filter((o) => o && typeof o.id === "string" && o.id)
                        .map((o) => ({ value: o.id, label: formatEffortLabel(o.id, o.label) }));
                    const defOpt = rOpt.options.find((o) => o && o.isDefault)?.id || rOpt.currentValue || levels[0]?.value || "";
                    if (levels.length > 0) {
                        map.set(slug, { supports: true, levels, defaultValue: defOpt });
                    }
                }
                else if (!map.has(slug)) {
                    map.set(slug, { supports: false, levels: [], defaultValue: "" });
                }
            }
        }
        catch { }
    }
    return map;
}
const t3ModelReasoningMap = loadT3ModelReasoningMap();
let advertisedJcodeEffortOptions = [];
function buildModelReasoningMeta(entry) {
    if (Array.isArray(entry?.providers) && entry.providers.length > 0) {
        // Omit static _meta.reasoningEfforts so T3 Code probes models and discovers per-model `provider` (+ `account`)
        return undefined;
    }
    const exposedId = entry.id;
    const bareSlug = extractBareModelSlug(exposedId).toLowerCase();
    // 1. Exact effort variants discovered from `jcode model list --json`
    const vMap = entry?.providers?.[0]?.variants || null;
    if (vMap && vMap.size > 0) {
        const keys = [...vMap.keys()].sort((a, b) => {
            const ia = EFFORT_SORT_ORDER.indexOf(a);
            const ib = EFFORT_SORT_ORDER.indexOf(b);
            if (ia === -1 && ib === -1)
                return a.localeCompare(b);
            return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
        const defaultVal = PREFERRED_EFFORT_ORDER.find((e) => vMap.has(e)) || keys[0];
        return {
            supportsReasoningEffort: true,
            reasoningEffort: defaultVal,
            reasoningEfforts: keys.map((k) => ({ value: k, label: formatEffortLabel(k) })),
        };
    }
    // 2. Real model capabilities from T3 Code's own provider caches (~/.t3/caches/*.json)
    const cached = t3ModelReasoningMap.get(bareSlug) || t3ModelReasoningMap.get(exposedId.toLowerCase());
    if (cached) {
        if (!cached.supports) {
            return { supportsReasoningEffort: false };
        }
        const allowedByJcode = advertisedJcodeEffortOptions.length > 0
            ? new Set(advertisedJcodeEffortOptions.map((o) => o.value))
            : null;
        const filtered = allowedByJcode
            ? cached.levels.filter((l) => allowedByJcode.has(l.value))
            : cached.levels;
        const levels = filtered.length > 0 ? filtered : cached.levels;
        return {
            supportsReasoningEffort: true,
            reasoningEffort: levels.some((l) => l.value === cached.defaultValue)
                ? cached.defaultValue
                : levels[0].value,
            reasoningEfforts: levels,
        };
    }
    // 3. Fallback to `jcode acp`'s own live advertised `reasoning_effort` configOptions (no hardcoded list)
    if (advertisedJcodeEffortOptions.length > 0) {
        return {
            supportsReasoningEffort: true,
            reasoningEffort: advertisedJcodeEffortOptions.find((o) => o.value === currentEffort)?.value ||
                advertisedJcodeEffortOptions[0].value,
            reasoningEfforts: advertisedJcodeEffortOptions,
        };
    }
    return undefined;
}
function rewriteConfigOptions(configOptions) {
    if (!Array.isArray(configOptions))
        return configOptions;
    const modelOpt = configOptions.find((opt) => opt && opt.id === "model");
    const rawModelVal = typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : "";
    const mappedRoute = rawModelVal ? mapRawToRoute(rawModelVal) : null;
    const activeModelForConfig = mappedRoute?.exposedId || lastRequestedExposedId || currentExposedModelId;
    const activeProviderForConfig = mappedRoute?.providerId || getCurrentProviderPrefix();
    if (activeModelForConfig)
        currentExposedModelId = activeModelForConfig;
    if (activeProviderForConfig)
        currentProviderPrefix = activeProviderForConfig;
    const activeEntry = catalog.modelById.get(activeModelForConfig) ||
        catalog.modelById.get(String(activeModelForConfig || "").toLowerCase());
    const activeRoute = activeEntry?.providers?.find((p) => p.providerId === activeProviderForConfig) ||
        activeEntry?.providers?.[0] ||
        null;
    const activeVariantMap = activeRoute?.variants || null;
    const usesVariantEffort = Boolean(activeVariantMap && activeVariantMap.size > 0);
    const extractedEffort = usesVariantEffort ? extractEffortFromRawModel(rawModelVal) : null;
    const variantEffort = extractedEffort && activeVariantMap?.has(extractedEffort) ? extractedEffort : null;
    const providerOpt = buildProviderConfigOption(activeModelForConfig, activeProviderForConfig);
    const accountOpt = buildAntigravityAccountConfigOption(activeModelForConfig, activeProviderForConfig);
    let rewrittenModelOpt = null;
    const otherOptions = [];
    let sawReasoningOption = false;
    for (const opt of configOptions) {
        if (!opt || opt.id === "account" || opt.id === "provider")
            continue;
        const isReasoningOption = opt.id === "reasoning_effort" ||
            opt.category === "thought_level" ||
            REASONING_OPTION_IDS.has(opt.id);
        if (isReasoningOption) {
            sawReasoningOption = true;
            let effectiveCurrentValue = opt.currentValue;
            if (variantEffort) {
                currentEffort = variantEffort;
                effectiveCurrentValue = variantEffort;
            }
            else if (usesVariantEffort) {
                effectiveCurrentValue = activeVariantMap.has(currentEffort)
                    ? currentEffort
                    : PREFERRED_EFFORT_ORDER.find((e) => activeVariantMap.has(e)) || opt.currentValue;
            }
            else if (typeof opt.currentValue === "string" && opt.currentValue) {
                currentEffort = opt.currentValue.toLowerCase();
            }
            if (usesVariantEffort && activeVariantMap) {
                const variantKeys = [...activeVariantMap.keys()].sort((a, b) => {
                    const ia = EFFORT_SORT_ORDER.indexOf(a);
                    const ib = EFFORT_SORT_ORDER.indexOf(b);
                    if (ia === -1 && ib === -1)
                        return a.localeCompare(b);
                    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
                });
                otherOptions.push({
                    ...opt,
                    currentValue: effectiveCurrentValue,
                    name: toTitleCaseLabel(opt.name || "Reasoning Effort"),
                    options: variantKeys.map((k) => ({ value: k, name: formatEffortLabel(k) })),
                });
                continue;
            }
            if (Array.isArray(opt.options) && opt.options.length > 0) {
                const formattedOptions = opt.options.map((o) => {
                    if (!o || typeof o !== "object")
                        return o;
                    const label = formatEffortLabel(o.value, o.name);
                    return { ...o, name: label };
                });
                advertisedJcodeEffortOptions = formattedOptions
                    .filter((o) => o && typeof o.value === "string" && o.value)
                    .map((o) => ({ value: o.value, label: o.name || formatEffortLabel(o.value) }));
                otherOptions.push({
                    ...opt,
                    currentValue: effectiveCurrentValue,
                    name: toTitleCaseLabel(opt.name || "Reasoning Effort"),
                    options: formattedOptions,
                });
                continue;
            }
            otherOptions.push({
                ...opt,
                currentValue: effectiveCurrentValue,
                ...(typeof opt.name === "string" && opt.name ? { name: toTitleCaseLabel(opt.name) } : {}),
            });
            continue;
        }
        if (opt.id !== "model") {
            if (Array.isArray(opt.options) && opt.options.length > 0) {
                otherOptions.push({
                    ...opt,
                    ...(typeof opt.name === "string" && opt.name ? { name: toTitleCaseLabel(opt.name) } : {}),
                    options: opt.options.map((o) => o && typeof o === "object"
                        ? { ...o, name: toTitleCaseLabel(o.name || o.value) }
                        : o),
                });
                continue;
            }
            otherOptions.push(opt);
            continue;
        }
        if (catalog.exposedList.length === 0) {
            rewrittenModelOpt = { ...opt, currentValue: activeModelForConfig };
            continue;
        }
        const options = catalog.exposedList.map((entry) => ({
            value: entry.id,
            name: entry.name,
        }));
        if (activeModelForConfig && !options.some((o) => o.value === activeModelForConfig)) {
            options.unshift({
                value: activeModelForConfig,
                name: formatExposedModelName(activeModelForConfig),
            });
        }
        rewrittenModelOpt = {
            ...opt,
            currentValue: activeModelForConfig,
            options,
        };
    }
    if (usesVariantEffort && activeVariantMap && !sawReasoningOption) {
        const variantKeys = [...activeVariantMap.keys()].sort((a, b) => {
            const ia = EFFORT_SORT_ORDER.indexOf(a);
            const ib = EFFORT_SORT_ORDER.indexOf(b);
            if (ia === -1 && ib === -1)
                return a.localeCompare(b);
            return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
        const effective = variantEffort ||
            (activeVariantMap.has(currentEffort)
                ? currentEffort
                : PREFERRED_EFFORT_ORDER.find((e) => activeVariantMap.has(e)) || variantKeys[0]);
        currentEffort = effective;
        otherOptions.unshift({
            id: "reasoning_effort",
            name: "Reasoning Effort",
            category: "thought_level",
            type: "select",
            currentValue: effective,
            options: variantKeys.map((k) => ({ value: k, name: formatEffortLabel(k) })),
        });
    }
    const rewritten = [
        ...(rewrittenModelOpt ? [rewrittenModelOpt] : []),
        ...(providerOpt ? [providerOpt] : []),
        ...otherOptions,
        ...(accountOpt ? [accountOpt] : []),
    ];
    if (rewritten.length > 0) {
        lastRewrittenConfigOptions = rewritten;
    }
    return rewritten;
}
function rewriteModelsBlock(models) {
    if (!models || typeof models !== "object")
        return models;
    const mappedRoute = mapRawToRoute(models.currentModelId);
    const mappedCurrent = mappedRoute.exposedId;
    if (mappedCurrent)
        currentExposedModelId = mappedCurrent;
    if (mappedRoute.providerId)
        currentProviderPrefix = mappedRoute.providerId;
    if (catalog.exposedList.length === 0) {
        return { ...models, currentModelId: mappedCurrent };
    }
    const availableModels = catalog.exposedList.map((entry) => {
        const meta = buildModelReasoningMeta(entry);
        return {
            modelId: entry.id,
            name: entry.name,
            ...(meta ? { _meta: meta } : {}),
        };
    });
    if (mappedCurrent && !availableModels.some((m) => m.modelId === mappedCurrent)) {
        availableModels.unshift({ modelId: mappedCurrent, name: formatExposedModelName(mappedCurrent) });
    }
    return {
        ...models,
        currentModelId: mappedCurrent,
        availableModels,
    };
}
function transformInbound(msg) {
    if (!msg || typeof msg !== "object" || !msg.method || !msg.params)
        return msg;
    if (msg.method === "session/new" || msg.method === "session/load") {
        captureMcpStateFromSessionParams(msg.params, msg.method === "session/new");
        if (msg.method === "session/new" &&
            msg.id !== undefined &&
            typeof msg.params.cwd === "string" &&
            msg.params.cwd) {
            pendingSessionNewCwdByReqId.set(msg.id, msg.params.cwd);
        }
        if (Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0) {
            return {
                ...msg,
                params: {
                    ...msg.params,
                    mcpServers: [],
                },
            };
        }
        return msg;
    }
    if (msg.method === "session/prompt") {
        syncT3McpBridgeState();
    }
    if (msg.method === "session/set_config_option" &&
        msg.params.configId === "provider" &&
        typeof msg.params.value === "string") {
        const activeExposed = lastRequestedExposedId || currentExposedModelId;
        const rawProvider = msg.params.value.trim();
        const resolvedProvider = resolveProviderId(rawProvider, providerRegistry) || rawProvider.toLowerCase();
        const resolved = resolveModelAndProvider(activeExposed, resolvedProvider, currentEffort);
        return {
            ...msg,
            params: {
                ...msg.params,
                configId: "model",
                value: resolved.target,
            },
        };
    }
    if (msg.method === "session/set_config_option" &&
        (msg.params.configId === "reasoning_effort" || REASONING_OPTION_IDS.has(msg.params.configId)) &&
        typeof msg.params.value === "string") {
        const eff = msg.params.value.trim().toLowerCase();
        if (eff) {
            const activeExposed = lastRequestedExposedId || currentExposedModelId;
            const entry = catalog.modelById.get(activeExposed) ||
                catalog.modelById.get(String(activeExposed || "").toLowerCase());
            const activeRoute = entry?.providers?.find((p) => p.providerId === getCurrentProviderPrefix()) ||
                entry?.providers?.[0];
            const vMap = activeRoute?.variants || null;
            if (vMap && vMap.has(eff) && msg.params.sessionId) {
                currentEffort = eff;
                return {
                    ...msg,
                    params: {
                        ...msg.params,
                        configId: "model",
                        value: vMap.get(eff),
                    },
                };
            }
            const prevEffort = currentEffort;
            currentEffort = eff;
            if (msg.id !== undefined) {
                pendingReasoningEffortReqs.set(msg.id, {
                    sessionId: msg.params.sessionId,
                    requestedValue: eff,
                    prevEffort,
                });
            }
        }
        return msg;
    }
    if (msg.method === "session/set_config_option" &&
        msg.params.configId === "model" &&
        typeof msg.params.value === "string") {
        return {
            ...msg,
            params: {
                ...msg.params,
                value: resolveTarget(msg.params.value),
            },
        };
    }
    if (msg.method === "session/set_model" && typeof msg.params.modelId === "string") {
        return {
            ...msg,
            params: {
                ...msg.params,
                modelId: resolveTarget(msg.params.modelId),
            },
        };
    }
    return msg;
}
let lastRawAvailableCommands = [];
function buildNormalizedAvailableCommands(rawCommands, sessionCwd = currentSessionCwd) {
    const existing = Array.isArray(rawCommands) ? rawCommands : [];
    const normalized = existing.map((c) => {
        if (!c || typeof c.name !== "string" || !c.name)
            return c;
        const bare = c.name.startsWith("$") ? c.name.slice(1) : c.name;
        knownCommands.add(bare);
        knownCommands.add(bare.toLowerCase());
        if (!BUILTIN_SLASH_COMMANDS.has(bare.toLowerCase())) {
            const skillPath = findSkillFilePath(bare, sessionCwd);
            const baseDesc = typeof c.description === "string" ? c.description.trim() : "";
            const desc = skillPath
                ? (baseDesc ? `${baseDesc} (${skillPath})` : skillPath)
                : baseDesc;
            return { ...c, name: `$${bare}`, ...(desc ? { description: desc } : {}) };
        }
        return { ...c, name: bare };
    });
    const existingNames = new Set(normalized.map((c) => c && c.name && c.name.toLowerCase()).filter(Boolean));
    for (const discovered of discoverSkillsInRoots(getSkillSearchRoots(sessionCwd))) {
        const dollarName = `$${discovered.name}`;
        if (existingNames.has(dollarName.toLowerCase()) || existingNames.has(discovered.name.toLowerCase())) {
            continue;
        }
        knownCommands.add(discovered.name);
        knownCommands.add(discovered.name.toLowerCase());
        existingNames.add(dollarName.toLowerCase());
        const desc = discovered.description
            ? `${discovered.description} (${discovered.path})`
            : discovered.path;
        normalized.push({
            name: dollarName,
            description: desc,
            input: { hint: "request for this skill (optional)" },
        });
    }
    const injected = [];
    for (const cmd of [AG_COMMAND, USAGE_COMMAND, ...EXTRA_SLASH_COMMANDS]) {
        if (!existingNames.has(cmd.name.toLowerCase()))
            injected.push(cmd);
    }
    return [...injected, ...normalized];
}
function emitAvailableCommandsUpdate(sessionId, sessionCwd = currentSessionCwd) {
    if (!sessionId)
        return [];
    const availableCommands = buildNormalizedAvailableCommands(lastRawAvailableCommands, sessionCwd);
    process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
            sessionId,
            update: {
                sessionUpdate: "available_commands_update",
                availableCommands,
            },
        },
    }) + "\n");
    return availableCommands;
}
function formatCombinedAgentVersion(jcodeVersion) {
    const pkgVer = PACKAGE_VERSION;
    const raw = typeof jcodeVersion === "string" ? jcodeVersion.trim() : "";
    if (!raw)
        return pkgVer;
    if (raw.startsWith(`${pkgVer}+jcode.`))
        return raw;
    const cleaned = raw.replace(/^v(?=\d)/i, "").replace(/\s+/g, "-");
    return cleaned ? `${pkgVer}+jcode.${cleaned}` : pkgVer;
}
function transformOutbound(msg) {
    if (!msg || typeof msg !== "object")
        return msg;
    if (msg.error && typeof msg.error === "object" && msg.error.code === -32000) {
        const errMsg = typeof msg.error.message === "string" ? msg.error.message : "";
        if (!isLikelyAuthErrorMessage(errMsg)) {
            const remappedCode = /unknown config option|invalid (?:param|value|option)/i.test(errMsg) ? -32602 : -32603;
            return {
                ...msg,
                error: {
                    ...msg.error,
                    code: remappedCode,
                },
            };
        }
    }
    if (msg.result && typeof msg.result === "object") {
        if (msg.id !== undefined && typeof msg.result.sessionId === "string" && pendingSessionNewCwdByReqId.has(msg.id)) {
            sessionCwdBySessionId.set(msg.result.sessionId, pendingSessionNewCwdByReqId.get(msg.id));
            pendingSessionNewCwdByReqId.delete(msg.id);
        }
        let changed = false;
        const nextResult = { ...msg.result };
        if (nextResult.agentInfo && typeof nextResult.agentInfo === "object") {
            nextResult.agentInfo = {
                ...nextResult.agentInfo,
                version: formatCombinedAgentVersion(nextResult.agentInfo.version),
            };
            changed = true;
        }
        if (nextResult.agentCapabilities && typeof nextResult.agentCapabilities === "object") {
            const prevMcpCaps = nextResult.agentCapabilities.mcpCapabilities &&
                typeof nextResult.agentCapabilities.mcpCapabilities === "object"
                ? nextResult.agentCapabilities.mcpCapabilities
                : {};
            nextResult.agentCapabilities = {
                ...nextResult.agentCapabilities,
                mcpCapabilities: {
                    ...prevMcpCaps,
                    http: true,
                    sse: true,
                },
            };
            changed = true;
        }
        if (Array.isArray(nextResult.configOptions)) {
            nextResult.configOptions = rewriteConfigOptions(nextResult.configOptions);
            changed = true;
        }
        if (nextResult.models && Array.isArray(nextResult.models.availableModels)) {
            nextResult.models = rewriteModelsBlock(nextResult.models);
            changed = true;
        }
        if (changed)
            return { ...msg, result: nextResult };
    }
    if (msg.params && typeof msg.params === "object") {
        if (Array.isArray(msg.params.configOptions)) {
            return {
                ...msg,
                params: {
                    ...msg.params,
                    configOptions: rewriteConfigOptions(msg.params.configOptions),
                },
            };
        }
        if (msg.params.update && Array.isArray(msg.params.update.configOptions)) {
            return {
                ...msg,
                params: {
                    ...msg.params,
                    update: {
                        ...msg.params.update,
                        configOptions: rewriteConfigOptions(msg.params.update.configOptions),
                    },
                },
            };
        }
        if (msg.params.update &&
            msg.params.update.sessionUpdate === "available_commands_update" &&
            Array.isArray(msg.params.update.availableCommands)) {
            const sessionCwd = (typeof msg.params.sessionId === "string" && sessionCwdBySessionId.get(msg.params.sessionId)) ||
                currentSessionCwd;
            lastRawAvailableCommands = msg.params.update.availableCommands;
            const availableCommands = buildNormalizedAvailableCommands(lastRawAvailableCommands, sessionCwd);
            return {
                ...msg,
                params: {
                    ...msg.params,
                    update: {
                        ...msg.params.update,
                        availableCommands,
                    },
                },
            };
        }
    }
    return msg;
}
function rewriteUserMessageDollarSkills(segment, sessionCwd = currentSessionCwd) {
    if (typeof segment !== "string" || !segment.includes("$"))
        return segment;
    const resolveSkill = (name) => {
        const lower = name.toLowerCase();
        if (BUILTIN_SLASH_COMMANDS.has(lower))
            return { kind: "builtin", name };
        const skillPath = findSkillFilePath(name, sessionCwd);
        if (skillPath || knownCommands.has(name) || knownCommands.has(lower)) {
            return { kind: "skill", name, skillPath };
        }
        return null;
    };
    const leadingMatch = segment.match(/^\s*\$([a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/);
    if (leadingMatch) {
        const resolved = resolveSkill(leadingMatch[1]);
        const rest = (leadingMatch[2] || "").trim();
        if (resolved) {
            if (resolved.kind === "builtin") {
                return rest ? `/${resolved.name} ${rest}` : `/${resolved.name}`;
            }
            const pathHint = resolved.skillPath ? ` (from ${resolved.skillPath})` : "";
            return rest
                ? `Load and use the "${resolved.name}" skill${pathHint} via skill_manage (or read its SKILL.md) for this request:\n${rest}`
                : `Load and run the "${resolved.name}" skill${pathHint} via skill_manage (or read its SKILL.md) now.`;
        }
    }
    return segment.replace(/(^|\s)\$([a-zA-Z0-9][a-zA-Z0-9_-]*)(?=\s|$|[.,!?:;])/g, (match, pre, name) => {
        const resolved = resolveSkill(name);
        if (!resolved)
            return match;
        if (resolved.kind === "builtin")
            return `${pre}/${resolved.name}`;
        const pathHint = resolved.skillPath ? ` (from ${resolved.skillPath})` : "";
        return `${pre}Load and use skill "${resolved.name}"${pathHint}`;
    });
}
function rewriteDollarSkillsInText(text, sessionCwd = currentSessionCwd) {
    if (typeof text !== "string" || !text.includes("$"))
        return text;
    const reqRe = /(<user_request>\r?\n?)([\s\S]*?)(\r?\n?<\/user_request>)/;
    const reqMatch = text.match(reqRe);
    if (reqMatch) {
        const body = reqMatch[2];
        const handoffMarker = "\nUser message:\n";
        const markerIdx = body.lastIndexOf(handoffMarker);
        let nextBody;
        if (markerIdx !== -1) {
            const before = body.slice(0, markerIdx + handoffMarker.length);
            const userMsg = body.slice(markerIdx + handoffMarker.length);
            nextBody = before + rewriteUserMessageDollarSkills(userMsg, sessionCwd);
        }
        else {
            nextBody = rewriteUserMessageDollarSkills(body, sessionCwd);
        }
        if (nextBody === body)
            return text;
        return text.replace(reqRe, `${reqMatch[1]}${nextBody}${reqMatch[3]}`);
    }
    return rewriteUserMessageDollarSkills(text, sessionCwd);
}
function rewritePromptDollarSkills(msg) {
    if (!msg || msg.method !== "session/prompt" || !msg.params || !Array.isArray(msg.params.prompt)) {
        return msg;
    }
    const sessionCwd = (typeof msg.params.sessionId === "string" && sessionCwdBySessionId.get(msg.params.sessionId)) ||
        currentSessionCwd;
    let changed = false;
    const nextPrompt = msg.params.prompt.map((block) => {
        if (!block || block.type !== "text" || typeof block.text !== "string")
            return block;
        const nextText = rewriteDollarSkillsInText(block.text, sessionCwd);
        if (nextText !== block.text) {
            changed = true;
            return { ...block, text: nextText };
        }
        return block;
    });
    return changed ? { ...msg, params: { ...msg.params, prompt: nextPrompt } } : msg;
}
function extractPromptText(prompt) {
    if (!Array.isArray(prompt))
        return "";
    return prompt
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n")
        .trim();
}
function emitChatChunk(sessionId, text) {
    process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
            sessionId,
            update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
            },
        },
    }) + "\n");
}
function isSameAgAccountState(a, b) {
    if (!a || !b)
        return false;
    const aMode = a.mode === "jcode" ? "jcode" : "t3";
    const bMode = b.mode === "jcode" ? "jcode" : "t3";
    if (aMode !== bMode)
        return false;
    if (aMode === "jcode")
        return true;
    if (a.hash && b.hash)
        return a.hash === b.hash;
    if (a.email && b.email)
        return a.email.toLowerCase() === b.email.toLowerCase();
    return false;
}
function hasAgAccountIdentity(acc) {
    return Boolean(acc && (acc.mode === "jcode" || acc.hash || acc.email));
}
function notifyIfAccountSwitchedExternally(msg) {
    if (!msg || msg.method !== "session/prompt" || !msg.params || !msg.params.sessionId)
        return;
    const current = readActiveAgAccount();
    if (hasAgAccountIdentity(sessionAgAccount) &&
        hasAgAccountIdentity(current) &&
        !isSameAgAccountState(sessionAgAccount, current)) {
        resetAntigravityRuntimeForSwitch(msg.params.sessionId);
        emitChatChunk(msg.params.sessionId, `> 🔄 **Antigravity account switched:** \`${sessionAgAccount.alias}\`${sessionAgAccount.email ? ` (${sessionAgAccount.email})` : ""} → \`${current.alias}\`${current.email ? ` (${current.email})` : ""} · **New Antigravity session**\n\n`);
    }
    if (hasAgAccountIdentity(current))
        sessionAgAccount = current;
}
function buildConfigOptionsSnapshot() {
    const prevModel = lastRequestedExposedId || currentExposedModelId;
    const matchedEntry = catalog.modelById.get(prevModel) ||
        catalog.modelById.get(String(prevModel || "").toLowerCase()) ||
        null;
    let activeModel = prevModel;
    if (matchedEntry) {
        activeModel = matchedEntry.id;
        if (!matchedEntry.providers.some((p) => p.providerId === currentProviderPrefix)) {
            currentProviderPrefix = matchedEntry.primaryProvider;
            selectedProviderByModel.set(matchedEntry.id, matchedEntry.primaryProvider);
        }
    }
    else if (catalog.exposedList.length > 0) {
        activeModel = catalog.exposedList[0].id;
        currentProviderPrefix = catalog.exposedList[0].primaryProvider;
        lastRequestedExposedId = activeModel;
    }
    currentExposedModelId = activeModel;
    const modelOptions = catalog.exposedList.map((entry) => ({
        value: entry.id,
        name: entry.name,
    }));
    const base = buildFallbackConfigOptions().map((opt) => {
        if (opt && opt.id === "model" && modelOptions.length > 0) {
            return {
                ...opt,
                currentValue: activeModel,
                options: modelOptions,
            };
        }
        return opt;
    });
    lastRewrittenConfigOptions = base;
    return base;
}
function emitConfigOptionsUpdate(sessionId) {
    if (typeof sessionId !== "string" || !sessionId)
        return;
    const configOptions = buildConfigOptionsSnapshot();
    process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
            sessionId,
            update: {
                sessionUpdate: "config_option_update",
                configOptions,
            },
        },
    }) + "\n");
}
function handleLocalConfigOption(msg) {
    if (!msg || msg.method !== "session/set_config_option" || !msg.params)
        return false;
    if (msg.params.configId === "provider") {
        const rawVal = typeof msg.params.value === "string" ? msg.params.value.trim() : "";
        const activeModel = lastRequestedExposedId || currentExposedModelId;
        const entry = catalog.modelById.get(activeModel) ||
            catalog.modelById.get(String(activeModel || "").toLowerCase()) ||
            null;
        if (entry) {
            const resolvedId = resolveProviderId(rawVal, providerRegistry);
            const matched = entry.providers.find((p) => p.providerId === rawVal.toLowerCase() || p.providerId === resolvedId);
            if (!matched) {
                process.stdout.write(JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: {
                        code: -32602,
                        message: `Provider "${rawVal}" is not available for model "${entry.id}". Available: ${entry.providers.map((p) => p.providerId).join(", ")}`,
                    },
                }) + "\n");
                return true;
            }
        }
        else if (!rawVal) {
            process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32602, message: "Missing provider value." },
            }) + "\n");
            return true;
        }
        return false;
    }
    if (msg.params.configId !== "account")
        return false;
    const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
    const rawVal = typeof msg.params.value === "string" ? msg.params.value.trim() : "";
    const accounts = listSelectableAntigravityAccounts(acpConfig.accountSource, {
        t3Dir: T3_DIR,
        jcodeDir: JCODE_DIR,
        homeDir: HOME_DIR,
    });
    const lower = rawVal.toLowerCase();
    const matched = accounts.find((a) => a.value === rawVal || a.value.toLowerCase() === lower) ||
        accounts.find((a) => a.alias.toLowerCase() === lower ||
            (a.hash && a.hash.toLowerCase() === lower) ||
            (a.email && a.email.toLowerCase() === lower));
    if (!matched) {
        process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
                code: -32602,
                message: `Unknown Antigravity account "${rawVal}". Available: ${accounts.map((a) => a.value).join(", ") || "none"}`,
            },
        }) + "\n");
        return true;
    }
    const nextState = {
        mode: matched.mode,
        hash: matched.hash,
        alias: matched.alias,
        email: matched.email,
        updatedAt: Date.now(),
    };
    const changed = hasAgAccountIdentity(sessionAgAccount) && !isSameAgAccountState(sessionAgAccount, nextState);
    try {
        writeAccountStateFile(AG_INSTANCE_STATE_PATH, nextState);
        // Compatibility fallback for legacy jcode (<1.4) without agy-shim
        if (!fs.existsSync(AGY_SHIM_PATH) && matched.mode === "t3" && matched.accessToken && matched.refreshToken) {
            fs.mkdirSync(JCODE_DIR, { recursive: true });
            const tmp = `${JCODE_OAUTH_PATH}.tmp.${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify({
                access_token: matched.accessToken,
                refresh_token: matched.refreshToken,
                expires_at: matched.expiresAt,
                email: matched.email,
                project_id: matched.projectId,
            }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
            fs.renameSync(tmp, JCODE_OAUTH_PATH);
            writeAccountStateFile(AG_ACTIVE_PATH, nextState);
        }
    }
    catch { }
    sessionAgAccount = nextState;
    if (changed && sessionId) {
        resetAntigravityRuntimeForSwitch(sessionId);
    }
    const configOptions = buildFallbackConfigOptions();
    lastRewrittenConfigOptions = configOptions;
    process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions },
    }) + "\n");
    return true;
}
function formatProviderSummaryLines() {
    const cfg = readAcpConfig(JCODE_DIR, process.env);
    const authStatusById = new Map();
    try {
        const raw = execFileSync(JCODE_BIN, ["auth", "status", "--json", "--no-update"], {
            encoding: "utf8",
            timeout: 10000,
            stdio: ["ignore", "pipe", "ignore"],
            env: jcodeCliEnv,
        });
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.providers)) {
            for (const p of parsed.providers) {
                if (p && typeof p.id === "string") {
                    authStatusById.set(p.id.toLowerCase(), p);
                }
            }
        }
    }
    catch { }
    const discoveredSet = new Set(catalog.allDiscoveredProviders || []);
    const activeProviders = new Set(catalog.modelsByProvider?.keys() || []);
    const allIds = Array.from(new Set([...discoveredSet, ...cfg.enabledProviders, ...cfg.disabledProviders])).sort();
    const lines = [
        `Account Source: ${cfg.accountSource} (auto | t3 | jcode)`,
        `models.dev:     ${cfg.modelsDevSync ? "ON" : "OFF"}`,
        `Allowlist:      ${cfg.enabledProviders.length > 0 ? cfg.enabledProviders.join(", ") : "(all authenticated)"}`,
        `Hidden:         ${cfg.disabledProviders.length > 0 ? cfg.disabledProviders.join(", ") : "(none)"}`,
        "",
        "Providers:",
    ];
    for (const id of allIds) {
        const info = providerRegistry.byId.get(id);
        const meta = catalog.modelsByProvider?.get(id);
        const auth = authStatusById.get(id);
        const shown = activeProviders.has(id);
        const state = shown ? "enabled " : "hidden  ";
        const count = meta?.count ?? 0;
        const label = getProviderShortLabel(id, info?.displayName);
        const authText = auth?.auth_kind ? ` · ${auth.auth_kind}` : "";
        lines.push(`  ${state} ${id.padEnd(20)} (${label})  ${count} models${authText}`);
    }
    lines.push("", "Usage: /provider source <auto|t3|jcode> | enable <id> | disable <id> | only <ids> | reset");
    return lines.join("\n");
}
function handleLocalSlashCommand(msg) {
    if (!msg || msg.method !== "session/prompt" || !msg.params)
        return false;
    const text = extractPromptText(msg.params.prompt);
    const isAg = text === "/ag" || text.startsWith("/ag ");
    const isUsage = text === "/usage" || text.startsWith("/usage ");
    const isAuth = text === "/auth" || text.startsWith("/auth ");
    const isDoctor = text === "/doctor" || text.startsWith("/doctor ");
    const isMcp = text === "/mcp" || text.startsWith("/mcp ");
    const isVersion = text === "/version" || text.startsWith("/version ");
    const isTokens = text === "/tokens" || text.startsWith("/tokens ");
    const isClose = text === "/close" || text.startsWith("/close ");
    const isStatus = text === "/status" || text.startsWith("/status ");
    const isHelp = text === "/help" || text.startsWith("/help ");
    const isReload = text === "/reload" || text.startsWith("/reload ");
    const isClear = text === "/clear" || text.startsWith("/clear ");
    const isSkills = text === "/skills" || text.startsWith("/skills ");
    const isProvider = text === "/provider" || text.startsWith("/provider ");
    if (!isAg &&
        !isUsage &&
        !isAuth &&
        !isDoctor &&
        !isMcp &&
        !isVersion &&
        !isTokens &&
        !isClose &&
        !isStatus &&
        !isHelp &&
        !isReload &&
        !isClear &&
        !isSkills &&
        !isProvider) {
        return false;
    }
    const sessionId = msg.params.sessionId;
    const sessionCwd = (typeof sessionId === "string" && sessionCwdBySessionId.get(sessionId)) || currentSessionCwd;
    if (isClose) {
        emitChatChunk(sessionId, "Closed J-Code session process (RAM freed). Send any message later to resume this chat seamlessly.");
        process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
        }) + "\n");
        setTimeout(() => {
            try {
                child.stdin.end();
            }
            catch { }
            try {
                if (!child.killed)
                    child.kill();
            }
            catch { }
            cleanupIsolatedResources();
            process.exit(0);
        }, 150);
        return true;
    }
    let output = "";
    let header = "";
    if (isStatus) {
        const activeAg = readActiveAgAccount();
        const tokensCfg = readTokensConfig();
        const projectSkills = discoverSkillsInRoots(getProjectSkillRoots(sessionCwd));
        const totalSkills = discoverSkillsInRoots(getSkillSearchRoots(sessionCwd));
        const activeModel = lastRequestedExposedId || currentExposedModelId;
        const activeProvider = getCurrentProviderPrefix();
        const activeProviders = [...(catalog.modelsByProvider?.keys() || [])];
        output = [
            `Model:          ${activeModel} (${formatExposedModelName(activeModel)})`,
            `Provider:       ${getProviderMenuLabel(activeProvider, providerRegistry)} (${activeProvider})`,
            `Effort:         ${formatEffortLabel(currentEffort)} (${currentEffort})`,
            `Account Source: ${acpConfig.accountSource}`,
            `Antigravity:    ${activeAg.alias}${activeAg.email ? ` (${activeAg.email})` : ""}`,
            `Providers:      ${activeProviders.length} active (${activeProviders.join(", ") || "none"})`,
            `Token Footer:   ${tokensCfg.footer ? "ON" : "OFF"}`,
            `Workspace:      ${sessionCwd || "(none)"}`,
            `Skills:         ${projectSkills.length} project · ${totalSkills.length} total discovered`,
        ].join("\n");
    }
    else if (isHelp) {
        const allSlash = [AG_COMMAND, USAGE_COMMAND, ...EXTRA_SLASH_COMMANDS];
        const lines = [
            "J-Code Slash Commands (/):",
            ...allSlash.map((c) => `  /${c.name.padEnd(10)} ${c.description}`),
            "  /model      Switch or show session model (jcode ACP)",
            "  /models     List available models (jcode ACP)",
            "  /effort     Set or show reasoning effort (jcode ACP)",
            "",
            "Skills ($):",
            "  $<name> [request]   Load and run a project or global skill",
            "  /skills [project]   List discovered skills for this workspace",
            "  /reload             Rescan skills & refresh commands in T3 Code",
        ];
        output = lines.join("\n");
    }
    else if (isReload) {
        const refreshed = emitAvailableCommandsUpdate(sessionId, sessionCwd);
        const skillCount = refreshed.filter((c) => typeof c?.name === "string" && c.name.startsWith("$")).length;
        const slashCount = refreshed.length - skillCount;
        const projectSkills = discoverSkillsInRoots(getProjectSkillRoots(sessionCwd));
        output = [
            `Reloaded J-Code commands and skills for: ${sessionCwd || "(no workspace)"}`,
            `Slash commands: ${slashCount}`,
            `Skills:         ${skillCount} total (${projectSkills.length} in current workspace)`,
            ...(projectSkills.length > 0
                ? ["", "Workspace skills:", ...projectSkills.map((s) => `  $${s.name}  (${s.path})`)]
                : []),
        ].join("\n");
    }
    else if (isClear) {
        const t3CachePath = path.join(T3_DIR, "caches", "jcode.json");
        const t3ModelOptionsPath = getT3AcpModelOptionsCachePath(T3_DIR, "jcode");
        const modelsDevCachePath = getModelsDevCachePath(JCODE_DIR);
        const clearedFiles = [];
        for (const target of [MODEL_CATALOG_CACHE_PATH, t3CachePath, t3ModelOptionsPath, modelsDevCachePath]) {
            try {
                if (fs.existsSync(target)) {
                    fs.rmSync(target, { force: true });
                    clearedFiles.push(target);
                }
            }
            catch { }
        }
        maybeBackgroundRefreshModelsDev(acpConfig, JCODE_DIR, process.env);
        catalog = loadCatalog({ bypassCache: true });
        emitConfigOptionsUpdate(sessionId);
        const providers = [...(catalog.modelsByProvider?.keys() || [])];
        output = [
            `Cleared model caches and reloaded catalog (${catalog.exposedList.length} models across ${providers.length} providers: ${providers.join(", ") || "none"}).`,
            ...(clearedFiles.length > 0
                ? ["Cleared files:", ...clearedFiles.map((f) => `  - ${f}`)]
                : ["No stale cache files were present; catalog refreshed directly from jcode."]),
            "Refresh the J-Code provider in T3 Settings (or open a new thread) if the model picker still shows old entries.",
        ].join("\n");
    }
    else if (isSkills) {
        const arg = text.slice(7).trim().toLowerCase();
        const projectSkills = discoverSkillsInRoots(getProjectSkillRoots(sessionCwd));
        const allSkills = discoverSkillsInRoots(getSkillSearchRoots(sessionCwd));
        if (arg === "project" || arg === "local") {
            output =
                projectSkills.length > 0
                    ? [`Workspace skills (${projectSkills.length}) in ${sessionCwd}:`, ...projectSkills.map((s) => `  $${s.name}  (${s.path})`)].join("\n")
                    : `No workspace skills found in ${sessionCwd || "(no workspace)"}.\nChecked: ${PROJECT_SKILL_SUBDIRS.map((p) => p.join("/")).join(", ")}`;
        }
        else {
            const filtered = arg && arg !== "all"
                ? allSkills.filter((s) => s.name.toLowerCase().includes(arg) || s.description.toLowerCase().includes(arg))
                : allSkills;
            const lines = [
                `Workspace: ${sessionCwd || "(none)"} (${projectSkills.length} project · ${allSkills.length} total)`,
            ];
            if (projectSkills.length > 0 && (!arg || arg === "all")) {
                lines.push("", "Project skills:", ...projectSkills.map((s) => `  $${s.name}  (${s.path})`));
            }
            if (arg && arg !== "all") {
                lines.push("", `Matches for "${arg}" (${filtered.length}):`, ...filtered.map((s) => `  $${s.name}  (${s.path})`));
            }
            else {
                const projSet = new Set(projectSkills.map((s) => s.name.toLowerCase()));
                const others = allSkills.filter((s) => !projSet.has(s.name.toLowerCase()));
                lines.push("", `Global skills (${others.length}):`, ...others.map((s) => `  $${s.name}`));
            }
            output = lines.join("\n");
        }
    }
    else if (isProvider) {
        const rawArg = text.slice(9).trim();
        const parts = rawArg ? rawArg.split(/\s+/) : [];
        const sub = (parts[0] || "list").toLowerCase();
        const rest = parts.slice(1).join(" ").trim();
        if (sub === "current") {
            try {
                output = execFileSync(JCODE_BIN, ["provider", "current", "--no-update"], {
                    encoding: "utf8",
                    timeout: 15000,
                    stdio: ["ignore", "pipe", "pipe"],
                    env: jcodeCliEnv,
                }).trim();
            }
            catch (err) {
                output = (err.stdout || err.stderr || err.message || "Failed to run jcode provider current").toString().trim();
            }
        }
        else if (sub === "source") {
            const nextSource = normalizeAccountSource(rest);
            if (!nextSource) {
                output = `Current Account Source: ${acpConfig.accountSource}\nUsage: /provider source <auto|t3|jcode>`;
            }
            else {
                const prevAcc = sessionAgAccount;
                acpConfig = updateAcpConfig({ accountSource: nextSource }, JCODE_DIR);
                const nextAcc = resolveActiveAntigravityAccount({
                    source: nextSource,
                    jcodeDir: JCODE_DIR,
                    t3Dir: T3_DIR,
                    homeDir: HOME_DIR,
                    env: process.env,
                });
                sessionAgAccount = nextAcc;
                try {
                    writeAccountStateFile(AG_INSTANCE_STATE_PATH, nextAcc);
                }
                catch { }
                if (hasAgAccountIdentity(prevAcc) && hasAgAccountIdentity(nextAcc) && !isSameAgAccountState(prevAcc, nextAcc)) {
                    resetAntigravityRuntimeForSwitch(sessionId);
                }
                catalog = loadCatalog({ bypassCache: true });
                emitConfigOptionsUpdate(sessionId);
                output = `Account Source set to: ${nextSource}\nActive Antigravity: ${nextAcc.alias}${nextAcc.email ? ` (${nextAcc.email})` : ""}`;
            }
        }
        else if (sub === "enable" && rest) {
            const id = resolveProviderId(rest, providerRegistry);
            const disabled = acpConfig.disabledProviders.filter((p) => p !== id);
            const enabled = acpConfig.enabledProviders.length > 0
                ? normalizeProviderIdList([...acpConfig.enabledProviders, id])
                : acpConfig.enabledProviders;
            acpConfig = updateAcpConfig({ enabledProviders: enabled, disabledProviders: disabled }, JCODE_DIR);
            catalog = loadCatalog({ bypassCache: true });
            emitConfigOptionsUpdate(sessionId);
            output = `Enabled provider: ${id} (${catalog.exposedList.length} models active)`;
        }
        else if (sub === "disable" && rest) {
            const id = resolveProviderId(rest, providerRegistry);
            const disabled = normalizeProviderIdList([...acpConfig.disabledProviders, id]);
            const enabled = acpConfig.enabledProviders.filter((p) => p !== id);
            acpConfig = updateAcpConfig({ enabledProviders: enabled, disabledProviders: disabled }, JCODE_DIR);
            catalog = loadCatalog({ bypassCache: true });
            emitConfigOptionsUpdate(sessionId);
            output = `Disabled provider: ${id} (${catalog.exposedList.length} models active)`;
        }
        else if (sub === "only" && rest) {
            const ids = normalizeProviderIdList(rest
                .split(/[,\s]+/)
                .filter(Boolean)
                .map((item) => resolveProviderId(item, providerRegistry)));
            acpConfig = updateAcpConfig({ enabledProviders: ids, disabledProviders: [] }, JCODE_DIR);
            catalog = loadCatalog({ bypassCache: true });
            emitConfigOptionsUpdate(sessionId);
            output = `Showing only providers: ${ids.join(", ") || "(none)"} (${catalog.exposedList.length} models active)`;
        }
        else if (sub === "reset") {
            acpConfig = updateAcpConfig({ accountSource: "auto", enabledProviders: [], disabledProviders: [], providerOrder: [] }, JCODE_DIR);
            catalog = loadCatalog({ bypassCache: true });
            emitConfigOptionsUpdate(sessionId);
            output = `Reset provider configuration to defaults (${catalog.exposedList.length} models active).`;
        }
        else {
            output = formatProviderSummaryLines();
        }
    }
    else if (isTokens) {
        const arg = text.slice(7).trim().toLowerCase();
        const cfg = readTokensConfig();
        if (!arg || arg === "status") {
            output = `Turn token footer: ${cfg.footer ? "ON" : "OFF"}\nUsage: /tokens on | off | status`;
        }
        else if (arg === "on" || arg === "enable") {
            cfg.footer = true;
            writeTokensConfig(cfg);
            output = "Turn token footer: ON";
        }
        else if (arg === "off" || arg === "disable") {
            cfg.footer = false;
            writeTokensConfig(cfg);
            output = "Turn token footer: OFF";
        }
        else {
            output = "Usage: /tokens on | off | status";
        }
    }
    else if (isAuth || isDoctor || isMcp || isVersion) {
        const cliArgs = isAuth
            ? ["auth", "status", "--no-update"]
            : isDoctor
                ? ["auth", "doctor", "--no-update"]
                : isMcp
                    ? ["mcp", "list"]
                    : ["--version"];
        try {
            output = execFileSync(JCODE_BIN, cliArgs, {
                encoding: "utf8",
                timeout: 15000,
                stdio: ["ignore", "pipe", "pipe"],
                env: jcodeCliEnv,
            }).trim();
        }
        catch (err) {
            output = (err.stdout || err.stderr || err.message || `Failed to run jcode ${cliArgs.join(" ")}`).toString().trim();
        }
        if (isVersion) {
            output = `jcode-t3-acp v${PACKAGE_VERSION}\n${output}`;
        }
    }
    else if (isAg) {
        const rawArg = text.slice(3).trim() || "list";
        const parts = rawArg.split(/\s+/);
        if (parts[0]?.toLowerCase() === "source") {
            const nextSource = normalizeAccountSource(parts[1]);
            if (!nextSource) {
                output = `Current Account Source: ${acpConfig.accountSource}\nUsage: /ag source <auto|t3|jcode>`;
            }
            else {
                const before = sessionAgAccount;
                acpConfig = updateAcpConfig({ accountSource: nextSource }, JCODE_DIR);
                const after = resolveActiveAntigravityAccount({
                    source: nextSource,
                    jcodeDir: JCODE_DIR,
                    t3Dir: T3_DIR,
                    homeDir: HOME_DIR,
                    env: process.env,
                });
                sessionAgAccount = after;
                try {
                    writeAccountStateFile(AG_INSTANCE_STATE_PATH, after);
                }
                catch { }
                if (hasAgAccountIdentity(before) && hasAgAccountIdentity(after) && !isSameAgAccountState(before, after)) {
                    resetAntigravityRuntimeForSwitch(sessionId);
                }
                emitConfigOptionsUpdate(sessionId);
                output = `Account Source set to: ${nextSource} (active: ${after.alias}${after.email ? ` / ${after.email}` : ""})`;
            }
        }
        else {
            const before = readActiveAgAccount();
            const acpEnv = { ...process.env, JCODE_AG_STATE_PATH: AG_INSTANCE_STATE_PATH };
            try {
                output = execFileSync(process.execPath, [SWITCH_SCRIPT, ...parts], {
                    encoding: "utf8",
                    timeout: 15000,
                    stdio: ["ignore", "pipe", "pipe"],
                    env: acpEnv,
                }).trim();
            }
            catch (err) {
                output = (err.stderr || err.stdout || err.message || "Failed to run /ag").toString().trim();
            }
            const globalAfter = readAccountStateFile(AG_ACTIVE_PATH) ||
                resolveActiveAntigravityAccount({
                    source: acpConfig.accountSource,
                    jcodeDir: JCODE_DIR,
                    t3Dir: T3_DIR,
                    homeDir: HOME_DIR,
                    env: process.env,
                });
            if (hasAgAccountIdentity(globalAfter)) {
                sessionAgAccount = globalAfter;
                try {
                    if (ISOLATED_SOCKET_ENABLED)
                        writeAccountStateFile(AG_INSTANCE_STATE_PATH, globalAfter);
                }
                catch { }
            }
            if (hasAgAccountIdentity(globalAfter) && !isSameAgAccountState(before, globalAfter)) {
                resetAntigravityRuntimeForSwitch(sessionId);
                emitConfigOptionsUpdate(sessionId);
                const fromLabel = hasAgAccountIdentity(before)
                    ? `\`${before.alias}\`${before.email ? ` (${before.email})` : ""} → `
                    : "";
                header = `🔄 **Switched Antigravity:** ${fromLabel}\`${globalAfter.alias}\`${globalAfter.email ? ` (${globalAfter.email})` : ""} · **New Antigravity session**\n\n`;
            }
        }
    }
    else if (isUsage) {
        const usageArg = text.slice(6).trim().toLowerCase();
        const isAll = usageArg === "all" || usageArg === "--all";
        const useCache = usageArg === "cache" || usageArg === "--cache";
        const targetProvider = isAll
            ? "all"
            : resolveUsageTargetProvider(useCache ? "" : usageArg, getCurrentProviderPrefix(), providerRegistry);
        const parts = [];
        if (targetProvider === "all" || targetProvider === "antigravity") {
            try {
                const switchArgs = useCache ? ["limits", "--cache"] : ["limits"];
                const agLimits = execFileSync(process.execPath, [SWITCH_SCRIPT, ...switchArgs], {
                    encoding: "utf8",
                    timeout: 20000,
                    stdio: ["ignore", "pipe", "pipe"],
                }).trim();
                if (agLimits)
                    parts.push(agLimits);
            }
            catch (err) {
                parts.push((err.stderr || err.stdout || err.message || "Failed to read Antigravity limits").toString().trim());
            }
        }
        if (targetProvider !== "antigravity") {
            try {
                const jcodeUsage = execFileSync(JCODE_BIN, ["usage", "--no-update"], {
                    encoding: "utf8",
                    timeout: 15000,
                    stdio: ["ignore", "pipe", "pipe"],
                    env: jcodeCliEnv,
                }).trim();
                const normalized = jcodeUsage
                    .replace(/([█░]+)(\s+)(\d+)%/g, (_m, bar, sp, pctStr) => {
                    const leftPct = Math.max(0, Math.min(100, 100 - Number(pctStr)));
                    const w = bar.length;
                    const filled = Math.round((leftPct / 100) * w);
                    return `${"■".repeat(filled)}${"□".repeat(w - filled)}${sp}${String(leftPct).padStart(3)}% left`;
                })
                    .replace(/█/g, "□")
                    .replace(/░/g, "■");
                const blocks = normalized.split(/\r?\n\r?\n/);
                // Group blocks by provider heading (line followed by ----)
                const providerGroups = [];
                for (const block of blocks) {
                    const lines = block.trim().split(/\r?\n/);
                    const isHeading = lines.length >= 2 && /^-+$/.test(lines[1].trim());
                    if (isHeading) {
                        providerGroups.push({ title: lines[0].trim(), blocks: [block.trim()] });
                    }
                    else if (providerGroups.length > 0) {
                        providerGroups[providerGroups.length - 1].blocks.push(block.trim());
                    }
                }
                if (targetProvider === "all") {
                    const other = providerGroups
                        .filter((g) => g.title.toLowerCase() !== "antigravity")
                        .map((g) => g.blocks.join("\n\n"));
                    if (other.length > 0)
                        parts.push(other.join("\n\n"));
                }
                else {
                    const matched = providerGroups.filter((g) => matchesUsageHeading(g.title, targetProvider, providerRegistry));
                    if (matched.length > 0) {
                        parts.push(matched.map((g) => g.blocks.join("\n\n")).join("\n\n"));
                    }
                    else {
                        parts.push(`No usage section found for provider "${targetProvider}". Run /usage all to view every provider.`);
                    }
                }
            }
            catch (err) {
                if (parts.length === 0) {
                    parts.push((err.stderr || err.stdout || err.message || "Failed to run /usage").toString().trim());
                }
            }
        }
        output = parts.join("\n\n");
    }
    emitChatChunk(sessionId, `${header}\`\`\`\n${output}\n\`\`\``);
    process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
    }) + "\n");
    return true;
}
const extraArgs = process.argv.slice(2);
const childEnv = {
    ...jcodeCliEnv,
    JCODE_T3_BRIDGE_STATE_PATH: T3_MCP_BRIDGE_STATE_PATH,
    JCODE_AG_STATE_PATH: AG_INSTANCE_STATE_PATH,
};
function resetAntigravityRuntimeForSwitch(sessionId) {
    if (typeof sessionId === "string" && sessionId) {
        pendingAgRuntimeRespawnSessions.add(sessionId);
        const sessionsDir = path.join(JCODE_DIR, "antigravity-acp-sessions");
        try {
            if (fs.existsSync(sessionsDir)) {
                for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
                    if (!entry.isFile() || !entry.name.endsWith(".json"))
                        continue;
                    const filePath = path.join(sessionsDir, entry.name);
                    try {
                        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
                        if (parsed?.scope?.appSessionId === sessionId) {
                            fs.rmSync(filePath, { force: true });
                        }
                    }
                    catch { }
                }
            }
        }
        catch { }
    }
    if (!daemonChild || !daemonChild.pid || daemonChild.killed)
        return;
    try {
        if (process.platform === "win32") {
            execFileSync("powershell.exe", [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${daemonChild.pid}" | Where-Object { $_.Name -in @('agy-shim.exe','agy.exe') } | ForEach-Object { & taskkill.exe /T /F /PID $_.ProcessId 2>$null }`,
            ], { stdio: "ignore", timeout: 5000 });
        }
        else {
            execFileSync("sh", [
                "-c",
                `for p in $(pgrep -P ${daemonChild.pid} -f agy 2>/dev/null); do pkill -TERM -P "$p" 2>/dev/null || true; kill -TERM "$p" 2>/dev/null || true; done`,
            ], { stdio: "ignore", timeout: 3000 });
        }
    }
    catch { }
}
let daemonChild = null;
if (ISOLATED_SOCKET_ENABLED && PRIVATE_SOCKET_PATH) {
    daemonChild = spawn(JCODE_BIN, ["--no-update", "--provider", "auto", "--socket", PRIVATE_SOCKET_PATH, "serve"], {
        stdio: ["ignore", "ignore", "ignore"],
        env: childEnv,
    });
    daemonChild.on("error", () => { });
}
let cleanedUp = false;
function cleanupIsolatedResources() {
    if (cleanedUp)
        return;
    cleanedUp = true;
    if (daemonChild && daemonChild.pid && !daemonChild.killed) {
        try {
            if (process.platform === "win32") {
                execFileSync("taskkill", ["/T", "/F", "/PID", String(daemonChild.pid)], {
                    stdio: "ignore",
                    timeout: 3000,
                });
            }
            else {
                daemonChild.kill("SIGTERM");
            }
        }
        catch {
            try {
                daemonChild.kill();
            }
            catch { }
        }
    }
    if (ISOLATED_SOCKET_ENABLED) {
        try {
            if (fs.existsSync(T3_MCP_BRIDGE_STATE_PATH))
                fs.unlinkSync(T3_MCP_BRIDGE_STATE_PATH);
        }
        catch { }
        try {
            if (AG_INSTANCE_STATE_PATH !== AG_ACTIVE_PATH && fs.existsSync(AG_INSTANCE_STATE_PATH)) {
                fs.unlinkSync(AG_INSTANCE_STATE_PATH);
            }
        }
        catch { }
        try {
            if (PRIVATE_SOCKET_PATH && fs.existsSync(PRIVATE_SOCKET_PATH))
                fs.unlinkSync(PRIVATE_SOCKET_PATH);
        }
        catch { }
    }
}
const childArgs = [
    "acp",
    "--no-update",
    "--provider",
    "auto",
    ...(ISOLATED_SOCKET_ENABLED && PRIVATE_SOCKET_PATH ? ["--socket", PRIVATE_SOCKET_PATH] : []),
    ...extraArgs,
];
const child = spawn(JCODE_BIN, childArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    env: childEnv,
});
const rlIn = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rlIn.on("line", (line) => {
    if (!line.trim())
        return;
    try {
        const parsed = rewritePromptDollarSkills(JSON.parse(line));
        if (handleLocalSlashCommand(parsed))
            return;
        if (handleLocalConfigOption(parsed))
            return;
        notifyIfAccountSwitchedExternally(parsed);
        const transformed = transformInbound(parsed);
        if (transformed && transformed.method === "session/cancel" && transformed.params?.sessionId) {
            const cancelSid = transformed.params.sessionId;
            for (const [reqId, entry] of inFlightPrompts.entries()) {
                if (entry.sessionId === cancelSid)
                    inFlightPrompts.delete(reqId);
            }
        }
        if (transformed && transformed.method === "session/prompt" && transformed.params && transformed.id !== undefined) {
            if (pendingAgRuntimeRespawnSessions.has(transformed.params.sessionId)) {
                inFlightPrompts.set(transformed.id, {
                    msg: transformed,
                    sessionId: transformed.params.sessionId,
                    retriedAfterSwitch: false,
                });
            }
            promptTurnMeta.set(transformed.id, {
                sessionId: transformed.params.sessionId,
                startUsed: lastUsageUsedBySession.get(transformed.params.sessionId),
                toolIds: new Set(),
            });
        }
        child.stdin.write(JSON.stringify(transformed) + "\n");
    }
    catch {
        child.stdin.write(line + "\n");
    }
});
rlIn.on("close", () => {
    child.stdin.end();
    setTimeout(() => {
        if (!child.killed)
            child.kill();
    }, 500).unref();
});
const planToolCallIds = new Set();
const lastEmittedPlanBySession = new Map();
const planTitleBySession = new Map();
const activePlanIdBySession = new Map();
let compactionSeq = 0;
function extractPlanTitle(update) {
    const fromRaw = update?.rawInput?.plan?.title;
    if (typeof fromRaw === "string" && fromRaw.trim())
        return fromRaw.trim();
    if (Array.isArray(update?.content)) {
        for (const block of update.content) {
            const text = block?.content?.text || block?.text;
            if (typeof text !== "string")
                continue;
            const idx = text.indexOf("\nPlan:\n");
            if (idx !== -1) {
                try {
                    const parsed = JSON.parse(text.slice(idx + 7).trim());
                    if (typeof parsed?.title === "string" && parsed.title.trim())
                        return parsed.title.trim();
                }
                catch { }
            }
        }
    }
    return null;
}
function normalizePlanStatus(status) {
    const s = String(status || "pending").toLowerCase().trim();
    if (s === "completed" || s === "done" || s === "finished")
        return "completed";
    if (s === "cancelled" || s === "canceled" || s === "skipped")
        return "cancelled";
    if (s === "in_progress" || s === "in-progress" || s === "active" || s === "running")
        return "in_progress";
    return "pending";
}
function parseLeadingJsonArray(text) {
    if (typeof text !== "string")
        return null;
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("["))
        return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (inStr) {
            if (esc)
                esc = false;
            else if (ch === "\\")
                esc = true;
            else if (ch === '"')
                inStr = false;
            continue;
        }
        if (ch === '"')
            inStr = true;
        else if (ch === "[")
            depth++;
        else if (ch === "]") {
            depth--;
            if (depth === 0) {
                try {
                    const parsed = JSON.parse(trimmed.slice(0, i + 1));
                    return Array.isArray(parsed) ? parsed : null;
                }
                catch {
                    return null;
                }
            }
        }
    }
    return null;
}
function toPlanEntries(items) {
    if (!Array.isArray(items) || items.length === 0)
        return null;
    const entries = [];
    for (const item of items) {
        if (!item || typeof item !== "object")
            continue;
        const content = String(item.content || item.name || item.title || "").trim();
        if (!content)
            continue;
        const entry = {
            content,
            status: normalizePlanStatus(item.status),
        };
        if (typeof item.priority === "string" && item.priority.trim()) {
            entry.priority = item.priority.trim().toLowerCase();
        }
        entries.push(entry);
    }
    return entries.length > 0 ? entries : null;
}
function extractPlanEntriesFromUpdate(update) {
    if (!update || typeof update !== "object")
        return null;
    const isToolUpdate = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
    if (!isToolUpdate)
        return null;
    const title = typeof update.title === "string" ? update.title.toLowerCase() : "";
    const isPlanTitle = title === "updating plan" || title.includes("todo") || title.includes("plan");
    if (isPlanTitle && update.toolCallId) {
        planToolCallIds.add(update.toolCallId);
    }
    const tracked = isPlanTitle || (update.toolCallId && planToolCallIds.has(update.toolCallId));
    if (!tracked)
        return null;
    // 1. Prefer authoritative full todo list from tool result content
    if (Array.isArray(update.content)) {
        for (const block of update.content) {
            const text = block?.content?.text || block?.text;
            const arr = parseLeadingJsonArray(text);
            const entries = toPlanEntries(arr);
            if (entries)
                return entries;
        }
    }
    // 2. Fallback to full list in rawInput (phases[].lanes[].items[] or todos[] / items[])
    const raw = update.rawInput;
    if (raw && typeof raw === "object") {
        if (Array.isArray(raw.phases)) {
            const flat = [];
            for (const phase of raw.phases) {
                if (!phase || !Array.isArray(phase.lanes))
                    continue;
                for (const lane of phase.lanes) {
                    if (lane && Array.isArray(lane.items))
                        flat.push(...lane.items);
                }
            }
            const entries = toPlanEntries(flat);
            if (entries)
                return entries;
        }
        const direct = toPlanEntries(raw.todos || raw.items);
        if (direct)
            return direct;
    }
    return null;
}
function maybeEmitPlanUpdate(msg) {
    if (!msg || msg.method !== "session/update" || !msg.params?.sessionId || !msg.params?.update)
        return;
    const sessionId = msg.params.sessionId;
    const discoveredTitle = extractPlanTitle(msg.params.update);
    if (discoveredTitle)
        planTitleBySession.set(sessionId, discoveredTitle);
    const entries = extractPlanEntriesFromUpdate(msg.params.update);
    if (!entries)
        return;
    const planId = planTitleBySession.get(sessionId) || "jcode-plan";
    const prevPlanId = activePlanIdBySession.get(sessionId);
    if (prevPlanId && prevPlanId !== planId) {
        process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
                sessionId,
                update: {
                    sessionUpdate: "plan_removed",
                    planId: prevPlanId,
                },
            },
        }) + "\n");
    }
    activePlanIdBySession.set(sessionId, planId);
    const sig = JSON.stringify({ planId, entries });
    if (lastEmittedPlanBySession.get(sessionId) === sig)
        return;
    lastEmittedPlanBySession.set(sessionId, sig);
    process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
            sessionId,
            update: {
                sessionUpdate: "plan_update",
                plan: {
                    planId,
                    type: "items",
                    entries,
                },
            },
        },
    }) + "\n");
}
const toolMetaById = new Map();
const lastUsageUsedBySession = new Map();
const pendingToolsBySession = new Map();
function formatTokenCount(n) {
    const num = Math.max(1, Math.round(Number(n) || 0));
    if (num >= 10000)
        return `${Math.round(num / 1000)}k tok`;
    if (num >= 1000)
        return `${(num / 1000).toFixed(1)}k tok`;
    return `${num} tok`;
}
function measureChars(val) {
    if (val === undefined || val === null)
        return 0;
    if (typeof val === "string")
        return val.length;
    try {
        return JSON.stringify(val).length;
    }
    catch {
        return 0;
    }
}
function stripTokenSuffix(title) {
    return String(title || "").replace(/\s*·\s*[~+]\d+(?:\.\d+)?k?\s*tok$/i, "").trim();
}
const promptTurnMeta = new Map();
function formatCompactNum(n) {
    const num = Math.max(0, Math.round(Number(n) || 0));
    if (num >= 10000)
        return `${Math.round(num / 1000)}k`;
    if (num >= 1000)
        return `${(num / 1000).toFixed(1)}k`;
    return String(num);
}
function maybeEmitTurnTokenFooter(parsed, turnMeta) {
    if (!turnMeta || !parsed?.result || parsed.result.stopReason !== "end_turn")
        return;
    if (!readTokensConfig().footer)
        return;
    const u = parsed.result.usage;
    if (!u || typeof u !== "object")
        return;
    const inTok = Number(u.inputTokens) || 0;
    const outTok = Number(u.outputTokens) || 0;
    const cachedTok = Number(u.cachedReadTokens) || 0;
    if (inTok === 0 && outTok === 0)
        return;
    const parts = [];
    parts.push(cachedTok > 0
        ? `${formatCompactNum(inTok)} in (${formatCompactNum(cachedTok)} cached)`
        : `${formatCompactNum(inTok)} in`);
    parts.push(`${formatCompactNum(outTok)} out`);
    const endUsed = lastUsageUsedBySession.get(turnMeta.sessionId);
    if (turnMeta.startUsed !== undefined && endUsed !== undefined && endUsed > turnMeta.startUsed) {
        parts.push(`+${formatCompactNum(endUsed - turnMeta.startUsed)} ctx`);
    }
    const toolCount = turnMeta.toolIds.size;
    if (toolCount > 0) {
        parts.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
    }
    emitChatChunk(turnMeta.sessionId, `\n\n_${parts.join(" · ")}_`);
}
function applyToolInlineTokens(msg) {
    if (!msg || msg.method !== "session/update" || !msg.params?.sessionId || !msg.params?.update) {
        return { msg, extras: [] };
    }
    const sessionId = msg.params.sessionId;
    const upd = msg.params.update;
    if (upd.sessionUpdate === "tool_call" || upd.sessionUpdate === "tool_call_update") {
        const tid = upd.toolCallId;
        if (!tid)
            return { msg, extras: [] };
        const meta = toolMetaById.get(tid) || {
            baseTitle: "",
            inputChars: 0,
            outputChars: 0,
            completed: false,
            queuedForActual: false,
        };
        if (typeof upd.title === "string" && upd.title.trim()) {
            meta.baseTitle = stripTokenSuffix(upd.title);
        }
        if (upd.rawInput !== undefined) {
            meta.inputChars = Math.max(meta.inputChars, measureChars(upd.rawInput));
        }
        if (upd.content !== undefined || upd.rawOutput !== undefined) {
            const outLen = measureChars(upd.content) + measureChars(upd.rawOutput);
            meta.outputChars = Math.max(meta.outputChars, outLen);
        }
        const isTerminal = upd.status === "completed" ||
            upd.status === "failed" ||
            (upd.sessionUpdate === "tool_call_update" && Array.isArray(upd.content) && upd.content.length > 0);
        toolMetaById.set(tid, meta);
        if (isTerminal && meta.baseTitle) {
            meta.completed = true;
            for (const tm of promptTurnMeta.values()) {
                if (tm.sessionId === sessionId)
                    tm.toolIds.add(tid);
            }
            if (!meta.queuedForActual) {
                meta.queuedForActual = true;
                const list = pendingToolsBySession.get(sessionId) || [];
                list.push(tid);
                pendingToolsBySession.set(sessionId, list);
            }
            const estTokens = Math.max(1, Math.round((meta.inputChars + meta.outputChars) / 4));
            return {
                msg: {
                    ...msg,
                    params: {
                        ...msg.params,
                        update: {
                            ...upd,
                            title: `${meta.baseTitle} · ~${formatTokenCount(estTokens)}`,
                        },
                    },
                },
                extras: [],
            };
        }
        return { msg, extras: [] };
    }
    if (upd.sessionUpdate === "usage_update" && typeof upd.used === "number" && Number.isFinite(upd.used)) {
        const prev = lastUsageUsedBySession.get(sessionId);
        lastUsageUsedBySession.set(sessionId, upd.used);
        if (prev !== undefined && prev >= 30000 && upd.used < prev * 0.65) {
            pendingToolsBySession.set(sessionId, []);
            return {
                msg,
                extras: [
                    {
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId,
                            update: {
                                sessionUpdate: "compaction_update",
                                compactionId: `jcode-compact-${++compactionSeq}`,
                                status: "completed",
                                summary: [
                                    {
                                        type: "text",
                                        text: `Context compacted: ${formatTokenCount(prev)} → ${formatTokenCount(upd.used)}`,
                                    },
                                ],
                            },
                        },
                    },
                ],
            };
        }
        if (prev !== undefined && upd.used > prev) {
            const delta = upd.used - prev;
            const pending = pendingToolsBySession.get(sessionId) || [];
            pendingToolsBySession.set(sessionId, []);
            if (pending.length === 1 && delta > 0) {
                const tid = pending[0];
                const meta = toolMetaById.get(tid);
                if (meta && meta.baseTitle) {
                    return {
                        msg,
                        extras: [
                            {
                                jsonrpc: "2.0",
                                method: "session/update",
                                params: {
                                    sessionId,
                                    update: {
                                        sessionUpdate: "tool_call_update",
                                        toolCallId: tid,
                                        title: `${meta.baseTitle} · +${formatTokenCount(delta)}`,
                                    },
                                },
                            },
                        ],
                    };
                }
            }
            else if (pending.length > 1 && delta > 0) {
                const valid = pending
                    .map((tid) => ({ tid, meta: toolMetaById.get(tid) }))
                    .filter((x) => x.meta && x.meta.baseTitle);
                if (valid.length > 0) {
                    const weights = valid.map((x) => Math.max(1, x.meta.inputChars + x.meta.outputChars));
                    const totalWeight = weights.reduce((a, b) => a + b, 0);
                    let assigned = 0;
                    const extras = valid.map((x, idx) => {
                        const share = idx === valid.length - 1
                            ? Math.max(1, delta - assigned)
                            : Math.max(1, Math.round((weights[idx] / totalWeight) * delta));
                        assigned += share;
                        return {
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId,
                                update: {
                                    sessionUpdate: "tool_call_update",
                                    toolCallId: x.tid,
                                    title: `${x.meta.baseTitle} · ≈+${formatTokenCount(share)}`,
                                },
                            },
                        };
                    });
                    return { msg, extras };
                }
            }
        }
    }
    return { msg, extras: [] };
}
const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
rlOut.on("line", (line) => {
    if (!line.trim())
        return;
    try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.id !== undefined && suppressedInternalIds.has(parsed.id)) {
            suppressedInternalIds.delete(parsed.id);
            return;
        }
        if (parsed && parsed.id !== undefined && pendingReasoningEffortReqs.has(parsed.id)) {
            const pending = pendingReasoningEffortReqs.get(parsed.id);
            pendingReasoningEffortReqs.delete(parsed.id);
            if (parsed.error) {
                if (pending.prevEffort)
                    currentEffort = pending.prevEffort;
                if (isUnsupportedReasoningEffortError(parsed.error)) {
                    process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        result: { configOptions: buildFallbackConfigOptions() },
                    }) + "\n");
                    return;
                }
            }
        }
        if (parsed && parsed.id !== undefined && inFlightPrompts.has(parsed.id)) {
            const entry = inFlightPrompts.get(parsed.id);
            if (parsed.error &&
                pendingAgRuntimeRespawnSessions.has(entry.sessionId) &&
                !entry.retriedAfterSwitch &&
                isAntigravityBrokenPipeError(parsed.error)) {
                pendingAgRuntimeRespawnSessions.delete(entry.sessionId);
                entry.retriedAfterSwitch = true;
                child.stdin.write(JSON.stringify(entry.msg) + "\n");
                return;
            }
            pendingAgRuntimeRespawnSessions.delete(entry.sessionId);
            inFlightPrompts.delete(parsed.id);
        }
        if (parsed && parsed.id !== undefined && promptTurnMeta.has(parsed.id)) {
            const tm = promptTurnMeta.get(parsed.id);
            promptTurnMeta.delete(parsed.id);
            maybeEmitTurnTokenFooter(parsed, tm);
        }
        const transformed = transformOutbound(parsed);
        const { msg: outMsg, extras } = applyToolInlineTokens(transformed);
        process.stdout.write(JSON.stringify(outMsg) + "\n");
        if (Array.isArray(extras)) {
            for (const extraMsg of extras)
                process.stdout.write(JSON.stringify(extraMsg) + "\n");
        }
        maybeEmitPlanUpdate(transformed);
    }
    catch {
        process.stdout.write(line + "\n");
    }
});
child.on("error", (err) => {
    process.stderr.write(`[jcode-antigravity-acp] spawn error: ${err.message}\n`);
    cleanupIsolatedResources();
    process.exit(1);
});
child.on("exit", (code, signal) => {
    cleanupIsolatedResources();
    if (signal) {
        process.kill(process.pid, signal);
    }
    else {
        process.exit(code ?? 0);
    }
});
for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
        if (!child.killed)
            child.kill(sig);
        cleanupIsolatedResources();
    });
}
process.on("exit", () => {
    cleanupIsolatedResources();
});
