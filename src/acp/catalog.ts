import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { type AcpConfig, computeCatalogFingerprint, readAcpConfig } from "../core/config.js";
import {
  type ModelNameResolver,
  createModelNameResolver,
  formatModelDisplayName,
  getModelsDevCachePath,
} from "../core/model-names.js";
import { JCODE_BIN, JCODE_DIR, T3_DIR } from "../core/paths.js";
import {
  type JcodeProviderInfo,
  type ProviderRegistry,
  buildProviderRegistry,
  filterAndOrderProviders,
  getProviderMenuLabel,
  loadJcodeProviders,
  resolveProviderId,
} from "../core/providers.js";
import {
  EFFORT_SORT_ORDER,
  EFFORT_SUFFIX_RE,
  EXCLUDED_PATTERNS,
  PREFERRED_EFFORT_ORDER,
  compareModelNames,
  extractBareModelSlug,
  formatEffortLabel,
  normalizeMergeKey,
} from "./labels.js";
import type {
  CatalogCachePayload,
  JcodeModelRoute,
  ModelCatalog,
  ModelReasoningMeta,
  ProviderRoute,
  ReasoningOptionInfo,
  RouteMatchHit,
  T3ReasoningSpec,
  UnifiedModelEntry,
} from "./types.js";

function writeCatalogCache(
  cachePath: string,
  routes: JcodeModelRoute[],
  providers: JcodeProviderInfo[],
  fingerprint: string
): void {
  try {
    const tmp = `${cachePath}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ fingerprint, cachedAt: Date.now(), routes, providers }) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
    fs.renameSync(tmp, cachePath);
  } catch {}
}

function refreshCatalogCacheAsync(
  cachePath: string,
  fingerprint: string,
  jcodeCliEnv: NodeJS.ProcessEnv
): void {
  try {
    execFile(
      JCODE_BIN,
      ["model", "list", "--json", "--no-update"],
      { encoding: "utf8", timeout: 15000, maxBuffer: 2 * 1024 * 1024, env: jcodeCliEnv },
      (err, stdout) => {
        if (err || !stdout) return;
        try {
          const parsed = JSON.parse(stdout) as { routes?: unknown };
          const routes = Array.isArray(parsed.routes) ? (parsed.routes as JcodeModelRoute[]) : [];
          const providers = loadJcodeProviders(JCODE_BIN, jcodeCliEnv);
          if (routes.length > 0) writeCatalogCache(cachePath, routes, providers, fingerprint);
        } catch {}
      }
    );
  } catch {}
}

export interface LoadedCatalogBundle {
  catalog: ModelCatalog;
  acpConfig: AcpConfig;
  nameResolver: ModelNameResolver;
  providerRegistry: ProviderRegistry;
}

export function loadCatalog(options: {
  bypassCache?: boolean;
  jcodeCliEnv: NodeJS.ProcessEnv;
  modelCatalogCachePath: string;
  cacheTtlMs: number;
}): LoadedCatalogBundle {
  const acpConfig = readAcpConfig(JCODE_DIR, process.env);
  const nameResolver = createModelNameResolver({ jcodeDir: JCODE_DIR, t3Dir: T3_DIR });

  const modelsByProvider = new Map<string, { displayName: string; count: number }>();
  const modelById = new Map<string, UnifiedModelEntry>();
  const routeByProviderAndRaw = new Map<string, RouteMatchHit>();
  const rawBareToExposed = new Map<string, string>();

  const fingerprint = computeCatalogFingerprint({
    jcodeBin: JCODE_BIN,
    jcodeDir: JCODE_DIR,
    t3Dir: T3_DIR,
    modelsDevCachePath: getModelsDevCachePath(JCODE_DIR),
    accountSource: acpConfig.accountSource,
  });

  let routes: JcodeModelRoute[] = [];
  let liveProviders: JcodeProviderInfo[] = [];
  let cacheHit = false;

  if (!options.bypassCache) {
    try {
      if (fs.existsSync(options.modelCatalogCachePath)) {
        const cached = JSON.parse(
          fs.readFileSync(options.modelCatalogCachePath, "utf8")
        ) as Partial<CatalogCachePayload>;
        if (
          cached &&
          Array.isArray(cached.routes) &&
          cached.routes.length > 0 &&
          cached.fingerprint === fingerprint
        ) {
          routes = cached.routes;
          liveProviders = Array.isArray(cached.providers) ? cached.providers : [];
          cacheHit = true;
          if (Date.now() - (Number(cached.cachedAt) || 0) > options.cacheTtlMs) {
            refreshCatalogCacheAsync(
              options.modelCatalogCachePath,
              fingerprint,
              options.jcodeCliEnv
            );
          }
        }
      }
    } catch {}
  }

  if (!cacheHit) {
    liveProviders = loadJcodeProviders(JCODE_BIN, options.jcodeCliEnv);
    try {
      const out = execFileSync(JCODE_BIN, ["model", "list", "--json", "--no-update"], {
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "ignore"],
        env: options.jcodeCliEnv,
      });
      const parsed = JSON.parse(out) as { routes?: unknown };
      routes = Array.isArray(parsed.routes) ? (parsed.routes as JcodeModelRoute[]) : [];
      if (routes.length > 0) {
        writeCatalogCache(options.modelCatalogCachePath, routes, liveProviders, fingerprint);
      }
    } catch {
      routes = [];
    }
  }

  const providerRegistry = buildProviderRegistry(liveProviders);

  const byProviderId = new Map<string, string[]>();
  const providerDisplayNames = new Map<string, string>();
  const providerPrefixes = new Set<string>(providerRegistry.byId.keys());

  for (const r of routes) {
    if (!r || !r.available || !r.model || !r.provider) continue;
    const prefix = resolveProviderId(r.provider, providerRegistry);
    if (!prefix) continue;
    providerPrefixes.add(prefix);
    if (!providerDisplayNames.has(prefix)) providerDisplayNames.set(prefix, r.provider);
    if (EXCLUDED_PATTERNS.some((re) => re.test(r.model!))) continue;
    let bucket = byProviderId.get(prefix);
    if (!bucket) {
      bucket = [];
      byProviderId.set(prefix, bucket);
    }
    bucket.push(r.model);
  }

  const orderedProviderIds = filterAndOrderProviders([...byProviderId.keys()], acpConfig);
  const unifiedByKey = new Map<string, UnifiedModelEntry>();

  const addRouteToUnifiedCatalog = (prefix: string, bareSlug: string, route: ProviderRoute) => {
    const baseKey = normalizeMergeKey(bareSlug);
    let entryKey = baseKey;
    let isCollision = false;
    const existing = unifiedByKey.get(baseKey);
    if (
      existing &&
      existing.providers.some((p) => p.providerId === prefix && p.defaultRaw !== route.defaultRaw)
    ) {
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
    } else if (!isCollision && !entry.id.includes(".") && bareSlug.includes(".")) {
      entry.id = bareSlug;
    }
    entry.providers.push(route);
  };

  for (const prefix of orderedProviderIds) {
    const providerDisplayName =
      providerDisplayNames.get(prefix) || providerRegistry.byId.get(prefix)?.displayName || prefix;
    const providerLabel = getProviderMenuLabel(prefix, providerRegistry, providerDisplayName);
    const models = byProviderId.get(prefix) || [];

    if (prefix === "antigravity") {
      const groups = new Map<
        string,
        { variants: Map<string, string>; standalone: string | null }
      >();
      for (const raw of models) {
        const m = raw.match(EFFORT_SUFFIX_RE);
        if (m) {
          const [, base, effort] = m;
          let grp = groups.get(base);
          if (!grp) {
            grp = { variants: new Map(), standalone: null };
            groups.set(base, grp);
          }
          grp.variants.set(effort, raw);
        } else {
          let grp = groups.get(raw);
          if (!grp) {
            grp = { variants: new Map(), standalone: null };
            groups.set(raw, grp);
          }
          grp.standalone = raw;
        }
      }

      const sortedGroups = [...groups.entries()].sort(([a], [b]) => compareModelNames(a, b));
      modelsByProvider.set(prefix, {
        displayName: providerDisplayName,
        count: sortedGroups.length,
      });
      for (const [base, info] of sortedGroups) {
        let defaultRaw = info.standalone;
        if (info.variants.size > 0) {
          for (const eff of PREFERRED_EFFORT_ORDER) {
            if (info.variants.has(eff)) {
              defaultRaw = info.variants.get(eff) ?? null;
              break;
            }
          }
          if (!defaultRaw) defaultRaw = info.variants.values().next().value ?? null;
        }
        if (!defaultRaw) continue;

        const vMap = info.variants.size > 0 ? new Map<string, string>() : null;
        if (vMap) {
          for (const [eff, rawVar] of info.variants.entries()) {
            vMap.set(eff, `${prefix}:${rawVar}`);
          }
        }
        const rawSlugs = [...(info.standalone ? [info.standalone] : []), ...info.variants.values()];

        addRouteToUnifiedCatalog(prefix, base, {
          providerId: prefix,
          providerLabel,
          defaultRaw,
          jcodeTarget: `${prefix}:${defaultRaw}`,
          variants: vMap,
          rawSlugs,
        });
      }
    } else {
      const sortedModels = [...models].sort(compareModelNames);
      modelsByProvider.set(prefix, {
        displayName: providerDisplayName,
        count: sortedModels.length,
      });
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
    if (ra !== rb) return ra - rb;
    return compareModelNames(a.id, b.id);
  });

  for (const entry of exposedList) {
    const displaySlug =
      entry.id.includes("/") && !entry.entryKey.includes(":")
        ? extractBareModelSlug(entry.id)
        : entry.id;
    entry.name = formatModelDisplayName(displaySlug, nameResolver);
    modelById.set(entry.id, entry);
    modelById.set(entry.id.toLowerCase(), entry);
    if (!modelById.has(entry.entryKey)) modelById.set(entry.entryKey, entry);
    if (!rawBareToExposed.has(entry.id)) rawBareToExposed.set(entry.id, entry.id);
    if (!rawBareToExposed.has(entry.id.toLowerCase())) {
      rawBareToExposed.set(entry.id.toLowerCase(), entry.id);
    }

    for (const route of entry.providers) {
      const hit: RouteMatchHit = { exposedId: entry.id, providerId: route.providerId, route };
      routeByProviderAndRaw.set(`${route.providerId}:${entry.id}`, hit);
      routeByProviderAndRaw.set(`${route.providerId}/${entry.id}`, hit);
      routeByProviderAndRaw.set(`${route.providerId}:${entry.id.toLowerCase()}`, hit);
      routeByProviderAndRaw.set(`${route.providerId}/${entry.id.toLowerCase()}`, hit);

      for (const rawSlug of route.rawSlugs) {
        routeByProviderAndRaw.set(`${route.providerId}:${rawSlug}`, hit);
        routeByProviderAndRaw.set(`${route.providerId}/${rawSlug}`, hit);
        routeByProviderAndRaw.set(`${route.providerId}:${rawSlug.toLowerCase()}`, hit);
        routeByProviderAndRaw.set(`${route.providerId}/${rawSlug.toLowerCase()}`, hit);

        if (!rawBareToExposed.has(rawSlug)) rawBareToExposed.set(rawSlug, entry.id);
        if (!rawBareToExposed.has(rawSlug.toLowerCase())) {
          rawBareToExposed.set(rawSlug.toLowerCase(), entry.id);
        }
        const bare = extractBareModelSlug(rawSlug);
        if (bare) {
          if (!rawBareToExposed.has(bare)) rawBareToExposed.set(bare, entry.id);
          if (!rawBareToExposed.has(bare.toLowerCase())) {
            rawBareToExposed.set(bare.toLowerCase(), entry.id);
          }
        }
      }
    }
  }

  return {
    catalog: {
      exposedList,
      modelById,
      routeByProviderAndRaw,
      rawBareToExposed,
      providerPrefixes,
      modelsByProvider,
      allDiscoveredProviders: [...byProviderId.keys()],
    },
    acpConfig,
    nameResolver,
    providerRegistry,
  };
}

export function formatExposedModelName(
  exposedId: string,
  catalog: ModelCatalog,
  nameResolver: ModelNameResolver
): string {
  const str = String(exposedId || "").trim();
  if (!str) return "";
  const entry = catalog.modelById.get(str) || catalog.modelById.get(str.toLowerCase());
  if (entry?.name) return entry.name;
  return formatModelDisplayName(extractBareModelSlug(str), nameResolver);
}

export function buildModelReasoningMeta(
  entry: UnifiedModelEntry,
  t3ModelReasoningMap: Map<string, T3ReasoningSpec>,
  advertisedJcodeEffortOptions: ReasoningOptionInfo[],
  currentEffort: string
): ModelReasoningMeta | undefined {
  if (Array.isArray(entry?.providers) && entry.providers.length > 0) {
    // Omit static _meta.reasoningEfforts so T3 Code probes models and discovers per-model `provider` (+ `account`)
    return undefined;
  }
  const exposedId = entry.id;
  const bareSlug = extractBareModelSlug(exposedId).toLowerCase();

  const vMap = entry?.providers?.[0]?.variants || null;
  if (vMap && vMap.size > 0) {
    const keys = [...vMap.keys()].sort((a, b) => {
      const ia = EFFORT_SORT_ORDER.indexOf(a);
      const ib = EFFORT_SORT_ORDER.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    const defaultVal = PREFERRED_EFFORT_ORDER.find((e) => vMap.has(e)) || keys[0];
    return {
      supportsReasoningEffort: true,
      reasoningEffort: defaultVal,
      reasoningEfforts: keys.map((k) => ({ value: k, label: formatEffortLabel(k) })),
    };
  }

  const cached =
    t3ModelReasoningMap.get(bareSlug) || t3ModelReasoningMap.get(exposedId.toLowerCase());
  if (cached) {
    if (!cached.supports) {
      return { supportsReasoningEffort: false };
    }
    const allowedByJcode =
      advertisedJcodeEffortOptions.length > 0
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

  if (advertisedJcodeEffortOptions.length > 0) {
    return {
      supportsReasoningEffort: true,
      reasoningEffort:
        advertisedJcodeEffortOptions.find((o) => o.value === currentEffort)?.value ||
        advertisedJcodeEffortOptions[0].value,
      reasoningEfforts: advertisedJcodeEffortOptions,
    };
  }

  return undefined;
}
