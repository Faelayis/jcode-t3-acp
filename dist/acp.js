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
import { findHeaderIgnoreCase, mergeHeadersCaseInsensitive, parseAcpMcpServers, } from "./lib/mcp-state.js";
import { getPackageVersion } from "./lib/paths.js";
const PACKAGE_VERSION = getPackageVersion();
const HOME_DIR = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME_DIR, "AppData", "Local");
const APPDATA = process.env.APPDATA || path.join(HOME_DIR, "AppData", "Roaming");
const T3_DIR = process.env.T3_HOME || path.join(HOME_DIR, ".t3");
function resolveDefaultBin(winPath, unixCandidates) {
    if (process.platform === "win32")
        return winPath;
    for (const candidate of unixCandidates) {
        if (candidate.includes("/") && fs.existsSync(candidate))
            return candidate;
    }
    return unixCandidates[unixCandidates.length - 1];
}
const JCODE_BIN = process.env.JCODE_BIN ||
    resolveDefaultBin(path.join(LOCAL_APPDATA, "jcode", "bin", "jcode.exe"), [
        path.join(HOME_DIR, ".local", "bin", "jcode"),
        "/usr/local/bin/jcode",
        "jcode",
    ]);
const JCODE_DIR = process.env.JCODE_HOME || path.join(HOME_DIR, ".jcode");
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
const AGY_SHIM_PATH = path.join(JCODE_DIR, "bin", process.platform === "win32" ? "agy-shim.exe" : "agy-shim");
const INSTANCE_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const ISOLATED_SOCKET_ENABLED = process.env.JCODE_SHARED_DAEMON !== "1" && !process.argv.slice(2).includes("--socket");
const PRIVATE_SOCKET_PATH = ISOLATED_SOCKET_ENABLED
    ? path.join(os.tmpdir(), `jcode-t3-acp-${INSTANCE_ID}.sock`)
    : null;
const T3_MCP_BRIDGE_STATE_PATH = ISOLATED_SOCKET_ENABLED
    ? path.join(os.tmpdir(), `jcode-t3-bridge-${INSTANCE_ID}.json`)
    : path.join(JCODE_DIR, "t3-mcp-bridge.json");
const FALLBACK_CONFIG_PATH = path.join(JCODE_DIR, "fallback-config.json");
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
function resolveDynamicEmailAlias(email) {
    if (!email)
        return "none";
    const lower = email.toLowerCase();
    const agDir = path.join(T3_DIR, "userdata", "providers", "antigravity");
    const cachesDir = path.join(T3_DIR, "caches");
    try {
        if (fs.existsSync(agDir) && fs.existsSync(cachesDir)) {
            const displayByHash = new Map();
            for (const name of fs.readdirSync(cachesDir)) {
                if (!name.startsWith("antigravity") || !name.endsWith(".json"))
                    continue;
                try {
                    const d = JSON.parse(fs.readFileSync(path.join(cachesDir, name), "utf8"));
                    if (d.driver !== "antigravity")
                        continue;
                    const id = d.instanceId || d.providerInstanceId || name.replace(/\.json$/, "");
                    const h = crypto.createHash("sha256").update(id).digest("hex");
                    if (d.displayName)
                        displayByHash.set(h, d.displayName);
                }
                catch { }
            }
            for (const entry of fs.readdirSync(agDir, { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                const tokPath = path.join(agDir, entry.name, "antigravity-acp", "antigravity-oauth-token");
                if (!fs.existsSync(tokPath))
                    continue;
                try {
                    const raw = JSON.parse(fs.readFileSync(tokPath, "utf8"));
                    if ((raw.id_token_email || "").toLowerCase() === lower) {
                        const dn = displayByHash.get(entry.name) || "";
                        const paren = dn.match(/\(([^)]+)\)/);
                        if (paren && paren[1].trim()) {
                            return paren[1].trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
                        }
                    }
                }
                catch { }
            }
        }
    }
    catch { }
    return email.split("@")[0] || "unknown";
}
function readActiveAgAccount() {
    try {
        if (fs.existsSync(AG_ACTIVE_PATH)) {
            const active = JSON.parse(fs.readFileSync(AG_ACTIVE_PATH, "utf8"));
            const email = (active.email || "").trim();
            const alias = (active.alias || "").trim() || resolveDynamicEmailAlias(email);
            if (email || active.hash)
                return { email, alias, hash: active.hash || "" };
        }
        if (!fs.existsSync(JCODE_OAUTH_PATH))
            return { email: "", alias: "none", hash: "" };
        const parsed = JSON.parse(fs.readFileSync(JCODE_OAUTH_PATH, "utf8"));
        const email = (parsed.email || "").trim();
        const alias = resolveDynamicEmailAlias(email);
        return { email, alias, hash: "" };
    }
    catch {
        return { email: "", alias: "unknown", hash: "" };
    }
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
    "fallback",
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
        description: "Show active or available J-Code providers (0 tokens)",
        input: { hint: "[current | list]" },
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
    description: "List or switch T3 Code Google Antigravity account (<alias|email|number>, sync, --live)",
    input: { hint: "list | --live | <alias|email|number> | sync" },
};
const USAGE_COMMAND = {
    name: "usage",
    description: "Show live usage limits for the active model's provider (or /usage all for every provider)",
    input: { hint: "[all | antigravity | openai | copilot | gemini]" },
};
const FALLBACK_COMMAND = {
    name: "fallback",
    description: "Configure cross-provider fallback when all Antigravity accounts are exhausted",
    input: { hint: "status | on | off | <provider/model>" },
};
const PROVIDER_PREFIX_MAP = {
    Antigravity: "antigravity",
    OpenAI: "openai",
    Copilot: "copilot",
    "OpenCode Go": "opencode-go",
    Anthropic: "claude",
    Gemini: "gemini",
    OpenRouter: "openrouter",
};
const PROVIDER_ORDER = ["Antigravity", "OpenAI", "Copilot", "OpenCode Go", "Anthropic", "Gemini", "OpenRouter"];
const PROVIDER_SHORT_LABELS = {
    Antigravity: "AG",
    OpenAI: "OAI",
    Copilot: "Copilot",
    "OpenCode Go": "OC Go",
    Anthropic: "Anthropic",
    Gemini: "Gemini",
    OpenRouter: "OR",
};
function getProviderShortLabel(providerName) {
    return PROVIDER_SHORT_LABELS[providerName] || providerName;
}
const PREFIX_PROVIDER_MAP = Object.fromEntries(Object.entries(PROVIDER_PREFIX_MAP).map(([provider, prefix]) => [prefix, provider]));
function getProviderPrefix(providerName) {
    const mapped = PROVIDER_PREFIX_MAP[providerName];
    if (mapped)
        return mapped;
    return String(providerName || "")
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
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
function formatModelDisplayName(rawName) {
    const input = String(rawName || "").trim();
    if (!input)
        return "";
    const tags = [];
    const base = input.replace(/\[([^\]]+)\]/g, (_, tag) => {
        const trimmed = String(tag || "").trim();
        if (trimmed)
            tags.push(`[${trimmed}]`);
        return "";
    });
    const rawTokens = base.split(/[-_\s]+/).filter(Boolean);
    const mergedTokens = [];
    for (const token of rawTokens) {
        const prev = mergedTokens[mergedTokens.length - 1];
        if (prev && /^\d{1,2}$/.test(prev) && /^\d{1,2}$/.test(token)) {
            mergedTokens[mergedTokens.length - 1] = `${prev}.${token}`;
        }
        else {
            mergedTokens.push(token);
        }
    }
    const formatted = mergedTokens.map((word) => {
        if (/^\d+(?:\.\d+)*$/.test(word))
            return word;
        if (word.length > 1 && word === word.toUpperCase())
            return word;
        return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    });
    return [...formatted, ...tags].join(" ");
}
function formatExposedModelName(exposedId) {
    const str = String(exposedId || "").trim();
    if (!str)
        return "";
    const slashIdx = str.indexOf("/");
    if (slashIdx === -1)
        return formatModelDisplayName(str);
    const prefix = str.slice(0, slashIdx);
    const slug = str.slice(slashIdx + 1);
    const providerName = PREFIX_PROVIDER_MAP[prefix] || formatModelDisplayName(prefix);
    return `${formatModelDisplayName(slug)} (${getProviderShortLabel(providerName)})`;
}
function getJcodeBinaryMtimeMs() {
    try {
        return fs.statSync(JCODE_BIN).mtimeMs || 0;
    }
    catch {
        return 0;
    }
}
function writeCatalogCache(routes, binMtimeMs) {
    try {
        const tmp = `${MODEL_CATALOG_CACHE_PATH}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ mtimeMs: binMtimeMs, cachedAt: Date.now(), routes }) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, MODEL_CATALOG_CACHE_PATH);
    }
    catch { }
}
function refreshCatalogCacheAsync(binMtimeMs) {
    try {
        execFile(JCODE_BIN, ["model", "list", "--json", "--no-update"], { encoding: "utf8", timeout: 15000, maxBuffer: 2 * 1024 * 1024, env: jcodeCliEnv }, (err, stdout) => {
            if (err || !stdout)
                return;
            try {
                const parsed = JSON.parse(stdout);
                const routes = Array.isArray(parsed.routes) ? parsed.routes : [];
                if (routes.length > 0)
                    writeCatalogCache(routes, binMtimeMs);
            }
            catch { }
        });
    }
    catch { }
}
function loadCatalog(options = {}) {
    const exposedList = []; // { id, name, providerPrefix, jcodeTarget }
    const idToTarget = new Map(); // exposedId -> "prefix:jcodeModel"
    const rawToExposed = new Map(); // "prefix:rawModel" or "rawModel" -> exposedId
    const variantsByExposedId = new Map(); // exposedId -> Map<effort, "prefix:rawModel">
    const binMtimeMs = getJcodeBinaryMtimeMs();
    let routes = [];
    let cacheHit = false;
    if (!options.bypassCache) {
        try {
            if (fs.existsSync(MODEL_CATALOG_CACHE_PATH)) {
                const cached = JSON.parse(fs.readFileSync(MODEL_CATALOG_CACHE_PATH, "utf8"));
                if (cached &&
                    Array.isArray(cached.routes) &&
                    cached.routes.length > 0 &&
                    cached.mtimeMs === binMtimeMs) {
                    routes = cached.routes;
                    cacheHit = true;
                    if (Date.now() - (Number(cached.cachedAt) || 0) > MODEL_CATALOG_CACHE_TTL_MS) {
                        refreshCatalogCacheAsync(binMtimeMs);
                    }
                }
            }
        }
        catch { }
    }
    if (!cacheHit) {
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
                writeCatalogCache(routes, binMtimeMs);
        }
        catch {
            routes = [];
        }
    }
    // Group available routes by provider in priority order
    const byProvider = new Map();
    const providerPrefixes = new Set(Object.values(PROVIDER_PREFIX_MAP));
    for (const r of routes) {
        if (!r || !r.available || !r.model || !r.provider)
            continue;
        const prefix = getProviderPrefix(r.provider);
        if (!prefix)
            continue;
        providerPrefixes.add(prefix);
        if (!PREFIX_PROVIDER_MAP[prefix])
            PREFIX_PROVIDER_MAP[prefix] = r.provider;
        if (EXCLUDED_PATTERNS.some((re) => re.test(r.model)))
            continue;
        if (!byProvider.has(r.provider))
            byProvider.set(r.provider, []);
        byProvider.get(r.provider).push(r.model);
    }
    const orderedProviders = [
        ...PROVIDER_ORDER.filter((p) => byProvider.has(p)),
        ...[...byProvider.keys()].filter((p) => !PROVIDER_ORDER.includes(p)),
    ];
    for (const providerName of orderedProviders) {
        const prefix = getProviderPrefix(providerName);
        const models = byProvider.get(providerName) || [];
        if (providerName === "Antigravity") {
            // Collapse -low/-medium/-high/-xhigh variants into one base model controlled via reasoning_effort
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
                const exposedId = `${prefix}/${base}`;
                const target = `${prefix}:${defaultRaw}`;
                exposedList.push({
                    id: exposedId,
                    name: `${formatModelDisplayName(base)} (${getProviderShortLabel(providerName)})`,
                    providerPrefix: prefix,
                    jcodeTarget: target,
                });
                idToTarget.set(exposedId, target);
                idToTarget.set(base, target);
                if (info.variants.size > 0) {
                    const vMap = new Map();
                    for (const [eff, rawVar] of info.variants.entries()) {
                        vMap.set(eff, `${prefix}:${rawVar}`);
                    }
                    variantsByExposedId.set(exposedId, vMap);
                }
                if (info.standalone) {
                    rawToExposed.set(`${prefix}:${info.standalone}`, exposedId);
                    rawToExposed.set(info.standalone, exposedId);
                    idToTarget.set(info.standalone, `${prefix}:${info.standalone}`);
                }
                for (const rawVariant of info.variants.values()) {
                    rawToExposed.set(`${prefix}:${rawVariant}`, exposedId);
                    rawToExposed.set(rawVariant, exposedId);
                    idToTarget.set(rawVariant, `${prefix}:${rawVariant}`);
                }
            }
        }
        else {
            const sortedModels = [...models].sort(compareModelNames);
            for (const raw of sortedModels) {
                const exposedId = `${prefix}/${raw}`;
                const target = `${prefix}:${raw}`;
                exposedList.push({
                    id: exposedId,
                    name: `${formatModelDisplayName(raw)} (${getProviderShortLabel(providerName)})`,
                    providerPrefix: prefix,
                    jcodeTarget: target,
                });
                idToTarget.set(exposedId, target);
                rawToExposed.set(`${prefix}:${raw}`, exposedId);
                if (!rawToExposed.has(raw))
                    rawToExposed.set(raw, exposedId);
                if (!idToTarget.has(raw))
                    idToTarget.set(raw, target);
            }
        }
    }
    return { exposedList, idToTarget, rawToExposed, variantsByExposedId, providerPrefixes };
}
let catalog = loadCatalog();
let lastRequestedExposedId = null;
let currentExposedModelId = catalog.exposedList[0]?.id || "antigravity/default";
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
function buildFallbackConfigOptions() {
    const activeModel = lastRequestedExposedId || currentExposedModelId;
    if (lastRewrittenConfigOptions.length > 0) {
        return lastRewrittenConfigOptions.map((opt) => {
            if (!opt || typeof opt !== "object")
                return opt;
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
    }
    const effortOptions = advertisedJcodeEffortOptions.length > 0
        ? advertisedJcodeEffortOptions.map((o) => ({ value: o.value, name: o.label }))
        : [{ value: currentEffort || "medium", name: formatEffortLabel(currentEffort || "medium") }];
    return [
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: activeModel,
            options: [{ value: activeModel, name: formatExposedModelName(activeModel) }],
        },
        {
            id: "reasoning_effort",
            name: "Reasoning Effort",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort || "medium",
            options: effortOptions,
        },
    ];
}
const knownCommands = new Set([
    "ag",
    "usage",
    "fallback",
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
function getDefaultFallbackTargets() {
    const nonAg = catalog.exposedList.filter((e) => e.providerPrefix !== "antigravity");
    const seenProviders = [];
    for (const entry of nonAg) {
        if (!seenProviders.includes(entry.providerPrefix)) {
            seenProviders.push(entry.providerPrefix);
        }
    }
    const picked = [];
    for (const pref of seenProviders) {
        const pool = nonAg.filter((e) => e.providerPrefix === pref);
        if (pool.length === 0)
            continue;
        const primary = pool.find((e) => !/(?:^|[-_/])(auto-review|review|embed|embedding)(?:$|[-_/])/i.test(e.id));
        picked.push((primary || pool[0]).id);
    }
    return picked;
}
function readFallbackConfig() {
    const defaults = { enabled: true, targets: getDefaultFallbackTargets() };
    try {
        if (!fs.existsSync(FALLBACK_CONFIG_PATH))
            return defaults;
        const raw = JSON.parse(fs.readFileSync(FALLBACK_CONFIG_PATH, "utf8"));
        return {
            enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
            targets: Array.isArray(raw.targets) && raw.targets.length > 0 ? raw.targets : defaults.targets,
        };
    }
    catch {
        return defaults;
    }
}
function writeFallbackConfig(cfg) {
    try {
        const tmp = `${FALLBACK_CONFIG_PATH}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, FALLBACK_CONFIG_PATH);
    }
    catch { }
}
function sendInternalModelSwitch(sessionId, targetModel) {
    if (!sessionId || !targetModel)
        return;
    const reqId = `__wrapper_model_${++internalReqSeq}`;
    suppressedInternalIds.add(reqId);
    child.stdin.write(JSON.stringify({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/set_model",
        params: { sessionId, modelId: targetModel },
    }) + "\n");
}
function tryCrossProviderFallback(sessionId, triedModels = new Set()) {
    const cfg = readFallbackConfig();
    if (!cfg.enabled)
        return null;
    for (const candidateId of cfg.targets) {
        if (!candidateId || triedModels.has(candidateId))
            continue;
        const target = resolveTarget(candidateId);
        if (!target || target.startsWith("antigravity:"))
            continue;
        sendInternalModelSwitch(sessionId, target);
        currentExposedModelId = candidateId;
        lastRequestedExposedId = candidateId;
        return { exposedId: candidateId, target };
    }
    return null;
}
function getCurrentProviderPrefix() {
    const id = lastRequestedExposedId || currentExposedModelId || "";
    if (id.includes("/"))
        return id.slice(0, id.indexOf("/")).toLowerCase();
    if (id.includes(":"))
        return id.slice(0, id.indexOf(":")).toLowerCase();
    return "antigravity";
}
function getActiveAntigravityModelGroup() {
    if (getCurrentProviderPrefix() !== "antigravity")
        return null;
    const id = (lastRequestedExposedId || currentExposedModelId || "").toLowerCase();
    const slug = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id.includes(":") ? id.slice(id.indexOf(":") + 1) : id;
    if (slug && slug !== "default" && !slug.startsWith("gemini"))
        return "3p";
    return "gemini";
}
const inFlightPrompts = new Map();
const pendingAgRuntimeRespawnSessions = new Set();
const agHashByEmailCache = new Map();
function findAgHashForEmail(email) {
    if (!email)
        return null;
    const lower = email.toLowerCase();
    if (agHashByEmailCache.has(lower))
        return agHashByEmailCache.get(lower);
    const agDir = path.join(T3_DIR, "userdata", "providers", "antigravity");
    try {
        if (!fs.existsSync(agDir))
            return null;
        for (const entry of fs.readdirSync(agDir, { withFileTypes: true })) {
            if (!entry.isDirectory())
                continue;
            const tokPath = path.join(agDir, entry.name, "antigravity-acp", "antigravity-oauth-token");
            if (!fs.existsSync(tokPath))
                continue;
            try {
                const raw = JSON.parse(fs.readFileSync(tokPath, "utf8"));
                const em = (raw.id_token_email || "").toLowerCase();
                if (em)
                    agHashByEmailCache.set(em, entry.name);
            }
            catch { }
        }
    }
    catch { }
    return agHashByEmailCache.get(lower) || null;
}
function fastCheckCurrentAccountHasQuota(group) {
    try {
        const cur = readActiveAgAccount();
        if (!cur.email)
            return null;
        const targetHash = findAgHashForEmail(cur.email);
        if (!targetHash)
            return null;
        const cachesDir = path.join(T3_DIR, "caches");
        if (!fs.existsSync(cachesDir))
            return null;
        for (const name of fs.readdirSync(cachesDir)) {
            if (!name.startsWith("antigravity") || !name.endsWith(".json"))
                continue;
            try {
                const d = JSON.parse(fs.readFileSync(path.join(cachesDir, name), "utf8"));
                if (d.driver !== "antigravity")
                    continue;
                const id = d.instanceId || d.providerInstanceId || name.replace(/\.json$/, "");
                const h = crypto.createHash("sha256").update(id).digest("hex");
                if (h !== targetHash)
                    continue;
                const windows = d.usageLimits?.windows;
                if (!Array.isArray(windows))
                    return { switched: false, reason: "current_has_quota", current: cur.alias, usedPercent: 50 };
                const byId = new Map(windows.map((w) => [w.id, w]));
                const w5 = byId.get(group === "3p" ? "3p-5h" : "gemini-5h");
                const ww = byId.get(group === "3p" ? "3p-weekly" : "gemini-weekly");
                if (!w5 && !ww)
                    return null; // full or unsupported -> fall back to full switch script
                const vals = [w5?.usedPercent, ww?.usedPercent].filter((v) => typeof v === "number" && Number.isFinite(v));
                const usedPercent = vals.length ? Math.max(...vals) : 100;
                if (usedPercent < 99.5) {
                    return { switched: false, reason: "current_has_quota", current: cur.alias, usedPercent };
                }
                return null; // >= 99.5% -> fall back to full switch script
            }
            catch { }
        }
    }
    catch { }
    return null;
}
function tryAutoSwitchAntigravity({ group, excludeAliases = [], onlyIfFull = false }) {
    if (onlyIfFull) {
        const fast = fastCheckCurrentAccountHasQuota(group);
        if (fast)
            return fast;
    }
    try {
        const args = [SWITCH_SCRIPT, "best", `--group=${group}`, "--switch", "--json"];
        if (onlyIfFull)
            args.push("--if-full");
        if (excludeAliases.length > 0)
            args.push(`--exclude=${excludeAliases.join(",")}`);
        const out = execFileSync(process.execPath, args, {
            encoding: "utf8",
            timeout: 8000,
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (!out)
            return null;
        const parsed = JSON.parse(out);
        if (parsed && parsed.switched) {
            const updated = readActiveAgAccount();
            sessionAgAccount =
                updated.email || updated.hash
                    ? updated
                    : { email: parsed.toEmail, alias: parsed.to, hash: "" };
        }
        return parsed;
    }
    catch {
        return null;
    }
}
function isAntigravityQuotaError(errObj) {
    if (!errObj)
        return false;
    const msg = typeof errObj === "string" ? errObj : JSON.stringify(errObj);
    return /429|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|quota (?:reached|exceeded|exhausted)|exhausted your capacity/i.test(msg);
}
function isAntigravityBrokenPipeError(errObj) {
    if (!errObj)
        return false;
    const msg = typeof errObj === "string" ? errObj : JSON.stringify(errObj);
    return /ACP subprocess closed stdout|broken pipe|EPIPE|os error 32|os error 109|os error 232|pipe is being closed|pipe has been ended|stream closed/i.test(msg);
}
function resolveTarget(requestedValue, effort = currentEffort) {
    if (typeof requestedValue !== "string" || !requestedValue)
        return requestedValue;
    if (requestedValue === "default" && catalog.exposedList.length > 0) {
        const exposedId = catalog.exposedList[0].id;
        lastRequestedExposedId = exposedId;
        const vMap = catalog.variantsByExposedId.get(exposedId);
        if (vMap && effort && vMap.has(effort))
            return vMap.get(effort);
        return catalog.exposedList[0].jcodeTarget;
    }
    if (catalog.idToTarget.has(requestedValue)) {
        const exposedId = catalog.rawToExposed.get(requestedValue) || requestedValue;
        lastRequestedExposedId = exposedId;
        const vMap = catalog.variantsByExposedId.get(exposedId);
        if (vMap && effort && vMap.has(effort))
            return vMap.get(effort);
        return catalog.idToTarget.get(requestedValue);
    }
    if (requestedValue.includes("/")) {
        const idx = requestedValue.indexOf("/");
        const prefix = requestedValue.slice(0, idx);
        const rest = requestedValue.slice(idx + 1);
        if (catalog.providerPrefixes?.has(prefix) || Object.values(PROVIDER_PREFIX_MAP).includes(prefix)) {
            lastRequestedExposedId = requestedValue;
            return `${prefix}:${rest}`;
        }
    }
    if (requestedValue.includes(":"))
        return requestedValue;
    return `antigravity:${requestedValue}`;
}
function mapRawToExposed(rawValue) {
    if (typeof rawValue !== "string" || !rawValue)
        return rawValue;
    if (rawValue === "default" && catalog.exposedList.length > 0) {
        return lastRequestedExposedId || catalog.exposedList[0].id;
    }
    if (catalog.rawToExposed.has(rawValue))
        return catalog.rawToExposed.get(rawValue);
    if (rawValue.includes(":")) {
        const idx = rawValue.indexOf(":");
        const asSlash = `${rawValue.slice(0, idx)}/${rawValue.slice(idx + 1)}`;
        if (catalog.idToTarget.has(asSlash))
            return asSlash;
    }
    return lastRequestedExposedId || rawValue;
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
    const exposedId = entry.id;
    const bareSlug = (exposedId.includes("/") ? exposedId.slice(exposedId.indexOf("/") + 1) : exposedId).toLowerCase();
    // 1. Exact effort variants discovered from `jcode model list --json`
    const vMap = catalog.variantsByExposedId.get(exposedId);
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
    const mappedModelFromOpts = rawModelVal ? mapRawToExposed(rawModelVal) : "";
    const activeModelForConfig = mappedModelFromOpts || lastRequestedExposedId || currentExposedModelId;
    const activeVariantMap = activeModelForConfig ? catalog.variantsByExposedId.get(activeModelForConfig) : null;
    const usesVariantEffort = Boolean(activeVariantMap && activeVariantMap.size > 0);
    const extractedEffort = usesVariantEffort ? extractEffortFromRawModel(rawModelVal) : null;
    const variantEffort = extractedEffort && activeVariantMap?.has(extractedEffort) ? extractedEffort : null;
    const rewritten = configOptions.map((opt) => {
        if (!opt)
            return opt;
        const isReasoningOption = opt.id === "reasoning_effort" ||
            opt.category === "thought_level" ||
            REASONING_OPTION_IDS.has(opt.id);
        if (isReasoningOption) {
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
                return {
                    ...opt,
                    currentValue: effectiveCurrentValue,
                    name: toTitleCaseLabel(opt.name || "Reasoning Effort"),
                    options: formattedOptions,
                };
            }
            return {
                ...opt,
                currentValue: effectiveCurrentValue,
                ...(typeof opt.name === "string" && opt.name ? { name: toTitleCaseLabel(opt.name) } : {}),
            };
        }
        if (opt.id !== "model") {
            if (Array.isArray(opt.options) && opt.options.length > 0) {
                return {
                    ...opt,
                    ...(typeof opt.name === "string" && opt.name ? { name: toTitleCaseLabel(opt.name) } : {}),
                    options: opt.options.map((o) => o && typeof o === "object"
                        ? { ...o, name: toTitleCaseLabel(o.name || o.value) }
                        : o),
                };
            }
            return opt;
        }
        const mappedCurrent = mapRawToExposed(opt.currentValue);
        if (mappedCurrent)
            currentExposedModelId = mappedCurrent;
        if (catalog.exposedList.length === 0) {
            return { ...opt, currentValue: mappedCurrent };
        }
        const options = catalog.exposedList.map((entry) => ({
            value: entry.id,
            name: entry.name,
        }));
        if (mappedCurrent && !options.some((o) => o.value === mappedCurrent)) {
            options.unshift({ value: mappedCurrent, name: formatExposedModelName(mappedCurrent) });
        }
        return {
            ...opt,
            currentValue: mappedCurrent,
            options,
        };
    });
    if (rewritten.length > 0) {
        lastRewrittenConfigOptions = rewritten;
    }
    return rewritten;
}
function rewriteModelsBlock(models) {
    if (!models || typeof models !== "object")
        return models;
    const mappedCurrent = mapRawToExposed(models.currentModelId);
    if (mappedCurrent)
        currentExposedModelId = mappedCurrent;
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
        (msg.params.configId === "reasoning_effort" || REASONING_OPTION_IDS.has(msg.params.configId)) &&
        typeof msg.params.value === "string") {
        const eff = msg.params.value.trim().toLowerCase();
        if (eff) {
            const activeExposed = lastRequestedExposedId || currentExposedModelId;
            const vMap = catalog.variantsByExposedId.get(activeExposed);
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
    for (const cmd of [AG_COMMAND, USAGE_COMMAND, FALLBACK_COMMAND, ...EXTRA_SLASH_COMMANDS]) {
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
    if (a.hash && b.hash)
        return a.hash === b.hash;
    if (a.email && b.email)
        return a.email.toLowerCase() === b.email.toLowerCase();
    return false;
}
function hasAgAccountIdentity(acc) {
    return Boolean(acc && (acc.hash || acc.email));
}
function notifyIfAccountSwitchedExternally(msg) {
    if (!msg || msg.method !== "session/prompt" || !msg.params || !msg.params.sessionId)
        return;
    const current = readActiveAgAccount();
    if (hasAgAccountIdentity(sessionAgAccount) &&
        hasAgAccountIdentity(current) &&
        !isSameAgAccountState(sessionAgAccount, current)) {
        resetAntigravityRuntimeForSwitch(msg.params.sessionId);
        emitChatChunk(msg.params.sessionId, `> 🔄 **Antigravity account switched:** \`${sessionAgAccount.alias}\` (${sessionAgAccount.email}) → \`${current.alias}\` (${current.email}) · **New Antigravity session**\n\n`);
    }
    if (hasAgAccountIdentity(current))
        sessionAgAccount = current;
}
function handleLocalSlashCommand(msg) {
    if (!msg || msg.method !== "session/prompt" || !msg.params)
        return false;
    const text = extractPromptText(msg.params.prompt);
    const isAg = text === "/ag" || text.startsWith("/ag ");
    const isUsage = text === "/usage" || text.startsWith("/usage ");
    const isFallback = text === "/fallback" || text.startsWith("/fallback ");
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
        !isFallback &&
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
        const fallbackCfg = readFallbackConfig();
        const tokensCfg = readTokensConfig();
        const projectSkills = discoverSkillsInRoots(getProjectSkillRoots(sessionCwd));
        const totalSkills = discoverSkillsInRoots(getSkillSearchRoots(sessionCwd));
        output = [
            `Model:        ${lastRequestedExposedId || currentExposedModelId}`,
            `Effort:       ${formatEffortLabel(currentEffort)} (${currentEffort})`,
            `Antigravity:  ${activeAg.alias}${activeAg.email ? ` (${activeAg.email})` : ""}`,
            `Fallback:     ${fallbackCfg.enabled ? `ON (${fallbackCfg.targets.join(" → ")})` : "OFF"}`,
            `Token Footer: ${tokensCfg.footer ? "ON" : "OFF"}`,
            `Workspace:    ${sessionCwd || "(none)"}`,
            `Skills:       ${projectSkills.length} project · ${totalSkills.length} total discovered`,
        ].join("\n");
    }
    else if (isHelp) {
        const allSlash = [AG_COMMAND, USAGE_COMMAND, FALLBACK_COMMAND, ...EXTRA_SLASH_COMMANDS];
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
        const clearedFiles = [];
        for (const target of [MODEL_CATALOG_CACHE_PATH, t3CachePath]) {
            try {
                if (fs.existsSync(target)) {
                    fs.rmSync(target, { force: true });
                    clearedFiles.push(target);
                }
            }
            catch { }
        }
        catalog = loadCatalog({ bypassCache: true });
        if (typeof sessionId === "string" && sessionId && catalog.exposedList.length > 0) {
            const modelOptions = catalog.exposedList.map((entry) => ({
                value: entry.id,
                name: entry.name,
            }));
            process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                    sessionId,
                    update: {
                        sessionUpdate: "config_option_update",
                        configOptions: [
                            {
                                id: "model",
                                name: "Model",
                                category: "model",
                                type: "select",
                                currentValue: currentExposedModelId,
                                options: modelOptions,
                            },
                        ],
                    },
                },
            }) + "\n");
        }
        const providers = [...new Set(catalog.exposedList.map((e) => e.providerPrefix))];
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
        const arg = text.slice(9).trim().toLowerCase();
        const sub = arg === "list" ? "list" : "current";
        try {
            output = execFileSync(JCODE_BIN, ["provider", sub, "--no-update"], {
                encoding: "utf8",
                timeout: 15000,
                stdio: ["ignore", "pipe", "pipe"],
                env: jcodeCliEnv,
            }).trim();
        }
        catch (err) {
            output = (err.stdout || err.stderr || err.message || `Failed to run jcode provider ${sub}`).toString().trim();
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
    else if (isFallback) {
        const arg = text.slice(9).trim();
        const cfg = readFallbackConfig();
        if (!arg || arg === "status") {
            output = [
                `Cross-provider fallback: ${cfg.enabled ? "ON" : "OFF"}`,
                `Targets: ${cfg.targets.length > 0 ? cfg.targets.join(" → ") : "(none)"}`,
                "Usage: /fallback on | off | <provider/model>",
            ].join("\n");
        }
        else if (arg === "on" || arg === "enable") {
            cfg.enabled = true;
            writeFallbackConfig(cfg);
            output = `Cross-provider fallback: ON (${cfg.targets.join(" → ")})`;
        }
        else if (arg === "off" || arg === "disable") {
            cfg.enabled = false;
            writeFallbackConfig(cfg);
            output = "Cross-provider fallback: OFF";
        }
        else {
            const nextTargets = [arg, ...cfg.targets.filter((t) => t !== arg)];
            cfg.enabled = true;
            cfg.targets = nextTargets;
            writeFallbackConfig(cfg);
            output = `Cross-provider fallback: ON (${cfg.targets.join(" → ")})`;
        }
    }
    else if (isAg) {
        const before = readActiveAgAccount();
        const arg = text.slice(3).trim() || "list";
        try {
            output = execFileSync(process.execPath, [SWITCH_SCRIPT, ...arg.split(/\s+/)], {
                encoding: "utf8",
                timeout: 15000,
                stdio: ["ignore", "pipe", "pipe"],
            }).trim();
        }
        catch (err) {
            output = (err.stderr || err.stdout || err.message || "Failed to run /ag").toString().trim();
        }
        const after = readActiveAgAccount();
        if (hasAgAccountIdentity(after))
            sessionAgAccount = after;
        if (hasAgAccountIdentity(after) && !isSameAgAccountState(before, after)) {
            resetAntigravityRuntimeForSwitch(sessionId);
            const fromLabel = hasAgAccountIdentity(before)
                ? `\`${before.alias}\`${before.email ? ` (${before.email})` : ""} → `
                : "";
            header = `🔄 **Switched Antigravity:** ${fromLabel}\`${after.alias}\`${after.email ? ` (${after.email})` : ""} · **New Antigravity session**\n\n`;
        }
    }
    else if (isUsage) {
        const usageArg = text.slice(6).trim().toLowerCase();
        const isAll = usageArg === "all" || usageArg === "--all";
        const useCache = usageArg === "cache" || usageArg === "--cache";
        const aliasMap = {
            ag: "antigravity",
            antigravity: "antigravity",
            openai: "openai",
            gpt: "openai",
            chatgpt: "openai",
            copilot: "copilot",
            github: "copilot",
            gemini: "gemini",
            claude: "claude",
            anthropic: "claude",
            "opencode-go": "opencode-go",
            openrouter: "openrouter",
        };
        const targetProvider = isAll
            ? "all"
            : aliasMap[usageArg] || getCurrentProviderPrefix();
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
                    const matcherByProvider = {
                        openai: (t) => t.includes("openai") || t.includes("chatgpt"),
                        copilot: (t) => t.includes("copilot"),
                        gemini: (t) => t.includes("google gemini") || t === "gemini",
                        claude: (t) => t.includes("claude") || t.includes("anthropic"),
                        "opencode-go": (t) => t.includes("opencode"),
                        openrouter: (t) => t.includes("openrouter"),
                    };
                    const matchFn = matcherByProvider[targetProvider];
                    const matched = matchFn
                        ? providerGroups.filter((g) => matchFn(g.title.toLowerCase()))
                        : [];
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
        notifyIfAccountSwitchedExternally(parsed);
        const transformed = transformInbound(parsed);
        if (transformed && transformed.method === "session/cancel" && transformed.params?.sessionId) {
            const cancelSid = transformed.params.sessionId;
            for (const [reqId, entry] of inFlightPrompts.entries()) {
                if (entry.sessionId === cancelSid)
                    inFlightPrompts.delete(reqId);
            }
        }
        // Pre-flight check: if using Antigravity and current account is 100% full in T3 cache, auto-switch before sending
        if (transformed && transformed.method === "session/prompt" && transformed.params && transformed.id !== undefined) {
            const group = getActiveAntigravityModelGroup();
            if (group) {
                const cur = readActiveAgAccount();
                if (hasAgAccountIdentity(cur))
                    sessionAgAccount = cur;
                const pre = tryAutoSwitchAntigravity({
                    group,
                    excludeAliases: cur.alias ? [cur.alias] : [],
                    onlyIfFull: true,
                });
                if (pre && pre.switched) {
                    resetAntigravityRuntimeForSwitch(transformed.params.sessionId);
                    emitChatChunk(transformed.params.sessionId, `> 🔄 **Auto-switched Antigravity (quota full):** \`${pre.from}\` (${pre.fromEmail}) → \`${pre.to}\` (${pre.toEmail}, ${100 - pre.usedPercent}% left) · **New Antigravity session**\n\n`);
                }
                else if (pre && pre.reason === "all_exhausted") {
                    const fb = tryCrossProviderFallback(transformed.params.sessionId);
                    if (fb) {
                        emitChatChunk(transformed.params.sessionId, `> ⚠️ **All Antigravity accounts exhausted — falling back to** \`${fb.exposedId}\` · **Context preserved**\n\n`);
                    }
                }
                inFlightPrompts.set(transformed.id, {
                    msg: transformed,
                    sessionId: transformed.params.sessionId,
                    group: getActiveAntigravityModelGroup(),
                    triedAliases: new Set([sessionAgAccount.alias].filter(Boolean)),
                    triedFallbackModels: new Set(),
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
            if (parsed.error && isAntigravityQuotaError(parsed.error) && entry.group) {
                const failover = tryAutoSwitchAntigravity({
                    group: entry.group,
                    excludeAliases: [...entry.triedAliases],
                    onlyIfFull: false,
                });
                if (failover && failover.switched) {
                    resetAntigravityRuntimeForSwitch(entry.sessionId);
                    entry.triedAliases.add(failover.to);
                    emitChatChunk(entry.sessionId, `> 🔄 **Auto-switched Antigravity (429 quota reached):** \`${failover.from}\` (${failover.fromEmail}) → \`${failover.to}\` (${failover.toEmail}, ${100 - failover.usedPercent}% left) · **Retrying in new Antigravity session**\n\n`);
                    child.stdin.write(JSON.stringify(entry.msg) + "\n");
                    return;
                }
                const fb = tryCrossProviderFallback(entry.sessionId, entry.triedFallbackModels);
                if (fb) {
                    entry.triedFallbackModels.add(fb.exposedId);
                    entry.group = null;
                    emitChatChunk(entry.sessionId, `> ⚠️ **All Antigravity accounts exhausted — falling back to** \`${fb.exposedId}\` · **Retrying with context preserved**\n\n`);
                    child.stdin.write(JSON.stringify(entry.msg) + "\n");
                    return;
                }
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
