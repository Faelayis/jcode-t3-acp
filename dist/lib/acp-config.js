import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JCODE_DIR } from "./paths.js";
export const DEFAULT_ACP_CONFIG = {
    accountSource: "auto",
    enabledProviders: [],
    disabledProviders: [],
    providerOrder: [],
    modelsDevSync: true,
};
export function getAcpConfigPath(jcodeDir = JCODE_DIR) {
    return path.join(jcodeDir, "acp-config.json");
}
export function normalizeAccountSource(value) {
    if (typeof value !== "string")
        return null;
    const lower = value.trim().toLowerCase();
    if (lower === "auto" || lower === "t3" || lower === "jcode") {
        return lower;
    }
    return null;
}
export function normalizeProviderIdList(values) {
    if (!Array.isArray(values))
        return [];
    const seen = new Set();
    const result = [];
    for (const item of values) {
        if (typeof item !== "string")
            continue;
        const normalized = item.trim().toLowerCase();
        if (!normalized || seen.has(normalized))
            continue;
        seen.add(normalized);
        result.push(normalized);
    }
    return result;
}
function readPersistedConfig(jcodeDir) {
    const cfgPath = getAcpConfigPath(jcodeDir);
    try {
        if (!fs.existsSync(cfgPath)) {
            return {
                ...DEFAULT_ACP_CONFIG,
                enabledProviders: [],
                disabledProviders: [],
                providerOrder: [],
            };
        }
        const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        return {
            accountSource: normalizeAccountSource(raw.accountSource) ?? DEFAULT_ACP_CONFIG.accountSource,
            enabledProviders: normalizeProviderIdList(raw.enabledProviders),
            disabledProviders: normalizeProviderIdList(raw.disabledProviders),
            providerOrder: normalizeProviderIdList(raw.providerOrder),
            modelsDevSync: typeof raw.modelsDevSync === "boolean" ? raw.modelsDevSync : DEFAULT_ACP_CONFIG.modelsDevSync,
        };
    }
    catch {
        return {
            ...DEFAULT_ACP_CONFIG,
            enabledProviders: [],
            disabledProviders: [],
            providerOrder: [],
        };
    }
}
export function readAcpConfig(jcodeDir = JCODE_DIR, env = process.env) {
    const cfg = readPersistedConfig(jcodeDir);
    const envSource = normalizeAccountSource(env.JCODE_ACCOUNT_SOURCE);
    if (envSource) {
        cfg.accountSource = envSource;
    }
    const offlineFlag = (env.JCODE_MODELS_DEV_OFFLINE || "").trim().toLowerCase();
    if (offlineFlag === "1" || offlineFlag === "true") {
        cfg.modelsDevSync = false;
    }
    return cfg;
}
export function writeAcpConfig(config, jcodeDir = JCODE_DIR) {
    const cfgPath = getAcpConfigPath(jcodeDir);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const sanitized = {
        accountSource: normalizeAccountSource(config.accountSource) ?? DEFAULT_ACP_CONFIG.accountSource,
        enabledProviders: normalizeProviderIdList(config.enabledProviders),
        disabledProviders: normalizeProviderIdList(config.disabledProviders),
        providerOrder: normalizeProviderIdList(config.providerOrder),
        modelsDevSync: Boolean(config.modelsDevSync),
    };
    const tmp = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(sanitized, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
    });
    fs.renameSync(tmp, cfgPath);
}
export function updateAcpConfig(patch, jcodeDir = JCODE_DIR) {
    const current = readPersistedConfig(jcodeDir);
    const next = {
        accountSource: patch.accountSource !== undefined
            ? normalizeAccountSource(patch.accountSource) ?? current.accountSource
            : current.accountSource,
        enabledProviders: patch.enabledProviders !== undefined
            ? normalizeProviderIdList(patch.enabledProviders)
            : current.enabledProviders,
        disabledProviders: patch.disabledProviders !== undefined
            ? normalizeProviderIdList(patch.disabledProviders)
            : current.disabledProviders,
        providerOrder: patch.providerOrder !== undefined
            ? normalizeProviderIdList(patch.providerOrder)
            : current.providerOrder,
        modelsDevSync: typeof patch.modelsDevSync === "boolean" ? patch.modelsDevSync : current.modelsDevSync,
    };
    writeAcpConfig(next, jcodeDir);
    return next;
}
function getFileMtimeMs(filePath) {
    try {
        return fs.statSync(filePath).mtimeMs || 0;
    }
    catch {
        return 0;
    }
}
export function computeCatalogFingerprint(params) {
    const parts = [
        `src:${params.accountSource}`,
        `bin:${getFileMtimeMs(params.jcodeBin)}`,
        `toml:${getFileMtimeMs(path.join(params.jcodeDir, "config.toml"))}`,
        `cfg:${getFileMtimeMs(getAcpConfigPath(params.jcodeDir))}`,
        `ag:${getFileMtimeMs(path.join(params.jcodeDir, "ag-active.json"))}`,
        `auth:${getFileMtimeMs(path.join(params.jcodeDir, "auth-validation.json"))}`,
        `mdev:${getFileMtimeMs(params.modelsDevCachePath)}`,
    ];
    const agDir = path.join(params.t3Dir, "userdata", "providers", "antigravity");
    try {
        if (fs.existsSync(agDir)) {
            const entries = fs
                .readdirSync(agDir, { withFileTypes: true })
                .filter((entry) => entry.isDirectory())
                .map((entry) => {
                const tokPath = path.join(agDir, entry.name, "antigravity-acp", "antigravity-oauth-token");
                return `${entry.name}:${getFileMtimeMs(tokPath)}`;
            })
                .sort();
            parts.push(`t3ag:${entries.join(",")}`);
        }
    }
    catch {
        // Ignore unreadable T3 antigravity directory
    }
    return crypto.createHash("sha256").update(parts.join("|")).digest("hex");
}
