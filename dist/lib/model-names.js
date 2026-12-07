import fs from "node:fs";
import path from "node:path";
import { APPDATA, JCODE_DIR, T3_DIR } from "./paths.js";
export const DEFAULT_MODELS_DEV_URL = "https://models.dev/models.json";
export const MODELS_DEV_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SEED_TOKEN_CASING = {
    glm: "GLM",
    gpt: "GPT",
    deepseek: "DeepSeek",
    minimax: "MiniMax",
    mimo: "MiMo",
    qwen: "Qwen",
    longcat: "LongCat",
    subq: "SubQ",
    xai: "xAI",
    openrouter: "OpenRouter",
    ai: "AI",
    api: "API",
    cli: "CLI",
    oss: "OSS",
    vl: "VL",
    moe: "MoE",
    it: "IT",
    sealion: "SEA-LION",
};
const MODIFIER_SUFFIXES = [
    "fast",
    "thinking",
    "preview",
    "free",
    "contributor",
    "latest",
    "beta",
    "alpha",
    "pro",
    "flash",
    "mini",
    "max",
    "plus",
    "lite",
    "nano",
    "turbo",
    "codex",
    "coder",
];
export function getModelsDevCachePath(jcodeDir = JCODE_DIR) {
    return path.join(jcodeDir, "models-dev-names-cache.json");
}
export function cleanRegistryDisplayName(rawName) {
    if (typeof rawName !== "string")
        return "";
    let name = rawName.trim().replace(/_/g, " ");
    if (!name)
        return "";
    // Strip redundant "Vendor: Model Name" prefixes from aggregators
    name = name.replace(/^[^:]{2,36}:\s+/, "");
    // Strip noisy "(latest)" tag
    name = name.replace(/\s*\(latest\)\s*$/i, "");
    name = name.replace(/\s{2,}/g, " ").trim();
    if (!name)
        return "";
    // Reject raw all-lowercase IDs (e.g. "gpt-5.2" or "text-embedding-3-small"), except official OpenAI o-series like "o3-mini"
    if (name === name.toLowerCase() && /[a-z]/.test(name) && !/^o\d+(?:\b|[-.])/.test(name)) {
        return "";
    }
    return name;
}
export function extractTokenCasingFromNames(names) {
    const counts = new Map();
    const record = (canonical) => {
        const key = canonical.toLowerCase();
        let variants = counts.get(key);
        if (!variants) {
            variants = new Map();
            counts.set(key, variants);
        }
        variants.set(canonical, (variants.get(canonical) || 0) + 1);
    };
    for (const name of names) {
        if (!name)
            continue;
        const tokens = name.split(/[\s\-/()\[\],:]+/).filter(Boolean);
        for (const token of tokens) {
            if (/^[A-Z]{2,8}$/.test(token)) {
                record(token);
                continue;
            }
            if (/[A-Z]/.test(token) && (/[a-z][A-Z]/.test(token) || /[A-Z].*[a-z].*[A-Z]/.test(token))) {
                record(token);
                continue;
            }
            const alphaStem = token.match(/^([A-Za-z]{2,14})\d+(?:\.\d+)*$/);
            if (alphaStem) {
                const stem = alphaStem[1];
                if (/[A-Z]/.test(stem)) {
                    record(stem);
                }
            }
        }
    }
    const out = {};
    for (const [key, variants] of counts.entries()) {
        let best = "";
        let bestCount = -1;
        for (const [variant, count] of variants.entries()) {
            if (count > bestCount) {
                best = variant;
                bestCount = count;
            }
        }
        if (best)
            out[key] = best;
    }
    return out;
}
function indexSlugName(map, rawSlug, cleanName) {
    const lower = rawSlug.trim().toLowerCase();
    if (!lower || !cleanName)
        return;
    map.set(lower, cleanName);
    map.set(lower.replace(/\./g, "-"), cleanName);
    const slashIdx = lower.lastIndexOf("/");
    if (slashIdx !== -1) {
        const bare = lower.slice(slashIdx + 1);
        if (bare) {
            if (!map.has(bare))
                map.set(bare, cleanName);
            const bareNorm = bare.replace(/\./g, "-");
            if (!map.has(bareNorm))
                map.set(bareNorm, cleanName);
        }
    }
}
function loadLocalNameMaps(jcodeDir = JCODE_DIR, t3Dir = T3_DIR) {
    const t3Names = new Map();
    const jcodeNames = new Map();
    // 1a. T3 provider caches (~/.t3/caches/*.json excluding jcode/auth/model-options)
    const t3CachesDir = path.join(t3Dir, "caches");
    try {
        if (fs.existsSync(t3CachesDir)) {
            for (const file of fs.readdirSync(t3CachesDir)) {
                if (!file.endsWith(".json") ||
                    file === "jcode.json" ||
                    file.startsWith("acp-auth-") ||
                    file.startsWith("acp-model-options-")) {
                    continue;
                }
                try {
                    const parsed = JSON.parse(fs.readFileSync(path.join(t3CachesDir, file), "utf8"));
                    if (!Array.isArray(parsed.models))
                        continue;
                    for (const m of parsed.models) {
                        const slug = typeof m?.slug === "string" ? m.slug : typeof m?.id === "string" ? m.id : "";
                        const clean = cleanRegistryDisplayName(m?.name);
                        if (slug && clean)
                            indexSlugName(t3Names, slug, clean);
                    }
                }
                catch {
                    // Ignore malformed T3 cache
                }
            }
        }
    }
    catch {
        // Ignore unreadable T3 caches dir
    }
    // 1b. T3 model-manifest.json (authoritative T3 names override hyphenated codex cache names)
    const manifestPath = path.join(t3Dir, "userdata", "model-manifest.json");
    try {
        if (fs.existsSync(manifestPath)) {
            const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            const providers = parsed?.manifest?.providers;
            if (providers && typeof providers === "object") {
                for (const p of Object.values(providers)) {
                    if (!p || !Array.isArray(p.models))
                        continue;
                    for (const m of p.models) {
                        const slug = typeof m?.slug === "string" ? m.slug : typeof m?.id === "string" ? m.id : "";
                        const clean = cleanRegistryDisplayName(m?.name);
                        if (slug && clean)
                            indexSlugName(t3Names, slug, clean);
                    }
                }
            }
        }
    }
    catch {
        // Ignore malformed manifest
    }
    // 1c. J-Code local provider model caches (~/.jcode/cache/*_models.json)
    const jcodeCacheDir = path.join(jcodeDir, "cache");
    try {
        if (fs.existsSync(jcodeCacheDir)) {
            for (const file of fs.readdirSync(jcodeCacheDir)) {
                if (!file.endsWith("_models.json"))
                    continue;
                try {
                    const parsed = JSON.parse(fs.readFileSync(path.join(jcodeCacheDir, file), "utf8"));
                    const list = Array.isArray(parsed)
                        ? parsed
                        : Array.isArray(parsed?.models)
                            ? parsed.models
                            : [];
                    for (const m of list) {
                        const slug = typeof m?.id === "string" ? m.id : typeof m?.slug === "string" ? m.slug : "";
                        const clean = cleanRegistryDisplayName(m?.name);
                        if (slug && clean)
                            indexSlugName(jcodeNames, slug, clean);
                    }
                }
                catch {
                    // Ignore malformed jcode model cache
                }
            }
        }
    }
    catch {
        // Ignore unreadable jcode cache dir
    }
    // Also check %APPDATA%/jcode/*_cache.json when running on default Windows paths
    if (jcodeDir === JCODE_DIR && APPDATA && fs.existsSync(path.join(APPDATA, "jcode"))) {
        try {
            const appJcodeDir = path.join(APPDATA, "jcode");
            for (const file of fs.readdirSync(appJcodeDir)) {
                if (!file.endsWith("_cache.json"))
                    continue;
                const full = path.join(appJcodeDir, file);
                try {
                    if (fs.statSync(full).size > 1_000_000)
                        continue;
                    const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
                    const list = Array.isArray(parsed?.models) ? parsed.models : [];
                    for (const m of list) {
                        const slug = typeof m?.id === "string" ? m.id : typeof m?.slug === "string" ? m.slug : "";
                        const clean = cleanRegistryDisplayName(m?.name);
                        if (slug && clean)
                            indexSlugName(jcodeNames, slug, clean);
                    }
                }
                catch {
                    // Ignore malformed cache
                }
            }
        }
        catch {
            // Ignore unreadable APPDATA/jcode dir
        }
    }
    return { t3Names, jcodeNames };
}
export function parseModelsDevPayload(payload) {
    const scored = new Map();
    const recordCandidate = (key, cleanName, score) => {
        const existing = scored.get(key);
        if (!existing ||
            score > existing.score ||
            (score === existing.score && cleanName.length < existing.name.length)) {
            scored.set(key, { name: cleanName, score });
        }
    };
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        for (const [fullId, value] of Object.entries(payload)) {
            if (!value || typeof value !== "object")
                continue;
            const entry = value;
            const rawName = typeof entry.name === "string" ? entry.name : "";
            const cleanName = cleanRegistryDisplayName(rawName);
            if (!cleanName)
                continue;
            const hadVendorPrefix = /^[^:]{2,36}:\s+/.test(rawName.trim());
            const hadLatest = /\(latest\)\s*$/i.test(rawName);
            const score = (hadVendorPrefix ? 0 : 2) + (hadLatest ? 0 : 1);
            const keyId = (typeof entry.id === "string" && entry.id.trim() ? entry.id : fullId).toLowerCase();
            const slashIdx = keyId.lastIndexOf("/");
            const bare = slashIdx !== -1 ? keyId.slice(slashIdx + 1) : keyId;
            if (bare) {
                recordCandidate(bare, cleanName, score);
                recordCandidate(bare.replace(/\./g, "-"), cleanName, score);
            }
            if (keyId.includes("/")) {
                recordCandidate(keyId, cleanName, score);
            }
        }
    }
    const names = {};
    for (const [key, item] of scored.entries()) {
        names[key] = item.name;
    }
    const tokenCasing = extractTokenCasingFromNames(Object.values(names));
    return { names, tokenCasing };
}
export function loadModelsDevCache(jcodeDir = JCODE_DIR) {
    const cachePath = getModelsDevCachePath(jcodeDir);
    try {
        if (!fs.existsSync(cachePath))
            return null;
        const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (!raw || typeof raw.names !== "object" || raw.names === null)
            return null;
        return {
            fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
            names: raw.names,
            tokenCasing: raw.tokenCasing && typeof raw.tokenCasing === "object"
                ? raw.tokenCasing
                : {},
        };
    }
    catch {
        return null;
    }
}
export async function refreshModelsDevCache(options = {}) {
    const jcodeDir = options.jcodeDir ?? JCODE_DIR;
    const env = options.env ?? process.env;
    const url = options.url || env.JCODE_MODELS_DEV_URL || DEFAULT_MODELS_DEV_URL;
    const timeoutMs = options.timeoutMs ?? 15_000;
    try {
        const response = await fetch(url, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok)
            return null;
        const payload = (await response.json());
        const parsed = parseModelsDevPayload(payload);
        if (Object.keys(parsed.names).length === 0)
            return null;
        const cache = {
            fetchedAt: Date.now(),
            names: parsed.names,
            tokenCasing: parsed.tokenCasing,
        };
        const cachePath = getModelsDevCachePath(jcodeDir);
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(cache) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, cachePath);
        return cache;
    }
    catch {
        return null;
    }
}
const inFlightBgRefreshes = new Set();
export function maybeBackgroundRefreshModelsDev(config, jcodeDir = JCODE_DIR, env = process.env) {
    if (!config.modelsDevSync)
        return;
    const existing = loadModelsDevCache(jcodeDir);
    if (existing &&
        Date.now() - existing.fetchedAt < MODELS_DEV_CACHE_TTL_MS &&
        Object.keys(existing.names).length > 0) {
        return;
    }
    if (inFlightBgRefreshes.has(jcodeDir))
        return;
    inFlightBgRefreshes.add(jcodeDir);
    void refreshModelsDevCache({ jcodeDir, env }).finally(() => {
        inFlightBgRefreshes.delete(jcodeDir);
    });
}
export function createModelNameResolver(options = {}) {
    const jcodeDir = options.jcodeDir ?? JCODE_DIR;
    const t3Dir = options.t3Dir ?? T3_DIR;
    const { t3Names, jcodeNames } = loadLocalNameMaps(jcodeDir, t3Dir);
    const modelsDevCache = loadModelsDevCache(jcodeDir);
    const modelsDevNames = new Map(modelsDevCache ? Object.entries(modelsDevCache.names) : []);
    const tokenCasing = new Map(Object.entries(SEED_TOKEN_CASING));
    if (modelsDevCache?.tokenCasing) {
        for (const [k, v] of Object.entries(modelsDevCache.tokenCasing)) {
            if (k && v)
                tokenCasing.set(k.toLowerCase(), v);
        }
    }
    const localCasing = extractTokenCasingFromNames([
        ...jcodeNames.values(),
        ...t3Names.values(),
    ]);
    for (const [k, v] of Object.entries(localCasing)) {
        if (k && v)
            tokenCasing.set(k.toLowerCase(), v);
    }
    return { t3Names, modelsDevNames, jcodeNames, tokenCasing };
}
function lookupAcrossLayers(slug, resolver) {
    const lower = slug.trim().toLowerCase();
    if (!lower)
        return null;
    const slashIdx = lower.lastIndexOf("/");
    const bare = slashIdx !== -1 ? lower.slice(slashIdx + 1) : lower;
    const candidates = Array.from(new Set([lower, lower.replace(/\./g, "-"), bare, bare.replace(/\./g, "-")]));
    for (const map of [resolver.t3Names, resolver.modelsDevNames, resolver.jcodeNames]) {
        for (const key of candidates) {
            const hit = map.get(key);
            if (hit)
                return hit;
        }
    }
    return null;
}
function formatFallbackToken(word, tokenCasing) {
    if (!word)
        return "";
    if (/^\d+(?:\.\d+)*$/.test(word))
        return word;
    if (/^v\d+(?:\.\d+)*$/i.test(word)) {
        return `V${word.slice(1)}`;
    }
    if (/^\d+(?:\.\d+)?[bmk]$/i.test(word)) {
        return word.slice(0, -1) + word.slice(-1).toUpperCase();
    }
    if (/^\d+[a-z]{1,2}$/i.test(word)) {
        return word.toLowerCase();
    }
    const lower = word.toLowerCase();
    const cased = tokenCasing.get(lower);
    if (cased)
        return cased;
    const stemVer = word.match(/^([A-Za-z]+)(\d+(?:\.\d+)*)$/);
    if (stemVer) {
        const [, stem, ver] = stemVer;
        const stemLower = stem.toLowerCase();
        const stemCased = tokenCasing.get(stemLower) ||
            (stem.length === 1 ? stem.toUpperCase() : stem.charAt(0).toUpperCase() + stemLower.slice(1));
        return `${stemCased}${ver}`;
    }
    if (word.length > 1 && word === word.toUpperCase() && /^[A-Z0-9]+$/.test(word)) {
        return word;
    }
    return lower.charAt(0).toUpperCase() + lower.slice(1);
}
function formatWithDynamicTokenCasing(slug, tokenCasing) {
    const slashIdx = slug.lastIndexOf("/");
    const bare = slashIdx !== -1 ? slug.slice(slashIdx + 1) : slug;
    const rawTokens = bare.split(/[-_\s]+/).filter(Boolean);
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
    return mergedTokens.map((word) => formatFallbackToken(word, tokenCasing)).join(" ");
}
export function formatModelDisplayName(rawName, resolver) {
    const input = String(rawName || "").trim();
    if (!input)
        return "";
    const tags = [];
    const baseWithoutTags = input
        .replace(/\[([^\]]+)\]/g, (_, tag) => {
        const trimmed = String(tag || "").trim();
        if (trimmed)
            tags.push(`[${trimmed}]`);
        return "";
    })
        .trim();
    if (!baseWithoutTags)
        return tags.join(" ");
    const activeResolver = resolver ??
        {
            t3Names: new Map(),
            modelsDevNames: new Map(),
            jcodeNames: new Map(),
            tokenCasing: new Map(Object.entries(SEED_TOKEN_CASING)),
        };
    let formattedCore = lookupAcrossLayers(baseWithoutTags, activeResolver);
    if (!formattedCore) {
        // Handle colon tags such as Ollama "qwen3:32b"
        const colonIdx = baseWithoutTags.lastIndexOf(":");
        if (colonIdx > 0 && !baseWithoutTags.includes(" ")) {
            const head = baseWithoutTags.slice(0, colonIdx);
            const tail = baseWithoutTags.slice(colonIdx + 1);
            if (head && tail) {
                const headName = lookupAcrossLayers(head, activeResolver) ||
                    formatWithDynamicTokenCasing(head, activeResolver.tokenCasing);
                const tailName = formatFallbackToken(tail, activeResolver.tokenCasing);
                formattedCore = `${headName}:${tailName}`;
            }
        }
    }
    if (!formattedCore) {
        // Peel a single known modifier suffix and re-check Layer 1 / Layer 2
        const lower = baseWithoutTags.toLowerCase();
        for (const suffix of MODIFIER_SUFFIXES) {
            const dashSuffix = `-${suffix}`;
            if (lower.endsWith(dashSuffix) && baseWithoutTags.length > dashSuffix.length + 1) {
                const stem = baseWithoutTags.slice(0, -dashSuffix.length);
                const stemHit = lookupAcrossLayers(stem, activeResolver);
                if (stemHit) {
                    formattedCore = `${stemHit} ${formatFallbackToken(suffix, activeResolver.tokenCasing)}`;
                    break;
                }
            }
        }
    }
    if (!formattedCore) {
        formattedCore = formatWithDynamicTokenCasing(baseWithoutTags, activeResolver.tokenCasing);
    }
    return tags.length > 0 ? `${formattedCore} ${tags.join(" ")}` : formattedCore;
}
export function formatModelWithProviderLabel(displayName, providerShortLabel) {
    const cleanDisplay = displayName
        .replace(/\s*\(([^()]+)\)\s*$/g, " $1")
        .replace(/\s{2,}/g, " ")
        .trim();
    if (!providerShortLabel)
        return cleanDisplay;
    return `${cleanDisplay} (${providerShortLabel})`;
}
