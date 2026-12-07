#!/usr/bin/env node
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  type ActiveAccountState,
  findAccountChoiceValue,
  getT3AcpModelOptionsCachePath,
  listSelectableAntigravityAccounts,
  readAccountStateFile,
  resolveActiveAntigravityAccount,
  writeAccountStateFile,
} from "../accounts/index.js";
import {
  type ExtraMcpServer,
  findHeaderIgnoreCase,
  mergeHeadersCaseInsensitive,
  parseAcpMcpServers,
} from "../bridge/mcp-state.js";
import {
  normalizeAccountSource,
  normalizeProviderIdList,
  readAcpConfig,
  updateAcpConfig,
} from "../core/config.js";
import { getModelsDevCachePath, maybeBackgroundRefreshModelsDev } from "../core/model-names.js";
import {
  AGY_SHIM_PATH,
  HOME_DIR,
  JCODE_BIN,
  JCODE_DIR,
  T3_DIR,
  getPackageVersion,
} from "../core/paths.js";
import {
  getProviderMenuLabel,
  getProviderShortLabel,
  matchesUsageHeading,
  resolveProviderId,
  resolveUsageTargetProvider,
} from "../core/providers.js";
import { buildModelReasoningMeta, formatExposedModelName, loadCatalog } from "./catalog.js";
import {
  EFFORT_SORT_ORDER,
  PREFERRED_EFFORT_ORDER,
  REASONING_OPTION_IDS,
  extractBareModelSlug,
  extractEffortFromRawModel,
  formatEffortLabel,
  isAntigravityBrokenPipeError,
  isLikelyAuthErrorMessage,
  isUnsupportedReasoningEffortError,
  loadT3ModelReasoningMap,
  normalizeMergeKey,
  toTitleCaseLabel,
} from "./labels.js";
import { createPlanTracker } from "./plan.js";
import {
  AG_COMMAND,
  EXTRA_SLASH_COMMANDS,
  PROJECT_SKILL_SUBDIRS,
  USAGE_COMMAND,
  buildNormalizedAvailableCommands,
  discoverSkillsInRoots,
  getProjectSkillRoots,
  getSkillSearchRoots,
  rewritePromptDollarSkills,
} from "./skills.js";
import { createTokenTracker, readTokensConfig, writeTokensConfig } from "./tokens.js";
import type {
  AcpConfigOption,
  AvailableCommand,
  InFlightPrompt,
  JsonRpcId,
  JsonRpcMessage,
  PendingReasoningReq,
  ProviderRoute,
  ReasoningOptionInfo,
} from "./types.js";

const PACKAGE_VERSION = getPackageVersion();
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
const INSTANCE_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const ISOLATED_SOCKET_ENABLED =
  process.env.JCODE_SHARED_DAEMON !== "1" && !process.argv.slice(2).includes("--socket");
const PRIVATE_SOCKET_PATH = ISOLATED_SOCKET_ENABLED
  ? path.join(os.tmpdir(), `jcode-t3code-acp-${INSTANCE_ID}.sock`)
  : null;
const T3_MCP_BRIDGE_STATE_PATH = ISOLATED_SOCKET_ENABLED
  ? path.join(os.tmpdir(), `jcode-t3code-bridge-${INSTANCE_ID}.json`)
  : path.join(JCODE_DIR, "t3-mcp-bridge.json");
const AG_INSTANCE_STATE_PATH = ISOLATED_SOCKET_ENABLED
  ? path.join(os.tmpdir(), `jcode-t3code-ag-${INSTANCE_ID}.json`)
  : AG_ACTIVE_PATH;
const TOKENS_CONFIG_PATH = path.join(JCODE_DIR, "tokens-config.json");
const MODEL_CATALOG_CACHE_PATH = path.join(JCODE_DIR, "acp-model-catalog-cache.json");
const MODEL_CATALOG_CACHE_TTL_MS = Math.max(
  30_000,
  Number(process.env.JCODE_CATALOG_CACHE_TTL_MS) || 10 * 60 * 1000
);
const SWITCH_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "accounts",
  "switch-ag.js"
);
const jcodeCliEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...(!process.env.JCODE_ANTIGRAVITY_CLI && fs.existsSync(AGY_SHIM_PATH)
    ? { JCODE_ANTIGRAVITY_CLI: AGY_SHIM_PATH }
    : {}),
};

let acpConfig = readAcpConfig(JCODE_DIR, process.env);
maybeBackgroundRefreshModelsDev(acpConfig, JCODE_DIR, process.env);

const capturedMcpState: {
  endpoint: string;
  authorization: string;
  toolExposure: string;
  headers: Record<string, string>;
  cwd: string;
  sessionMcpServers: ExtraMcpServer[] | undefined;
  jcodeExtraMcpServers: ExtraMcpServer[] | undefined;
} = {
  endpoint: "",
  authorization: "",
  toolExposure: "",
  headers: {},
  cwd: "",
  sessionMcpServers: undefined,
  jcodeExtraMcpServers: undefined,
};

function syncT3McpBridgeState(
  extra: {
    endpoint?: string;
    authorization?: string;
    toolExposure?: string;
    headers?: Record<string, string>;
    cwd?: string;
  } = {}
): void {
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
  const authorization =
    capturedMcpState.authorization ||
    findHeaderIgnoreCase(capturedMcpState.headers, "authorization") ||
    process.env.T3_ACP_MCP_AUTHORIZATION ||
    "";
  const toolExposure =
    capturedMcpState.toolExposure ||
    findHeaderIgnoreCase(capturedMcpState.headers, "t3-tool-exposure") ||
    process.env.T3_ACP_MCP_TOOL_EXPOSURE ||
    "";
  const envFallbackHeaders: Record<string, string> = {
    ...(process.env.T3_ACP_MCP_AUTHORIZATION
      ? { Authorization: process.env.T3_ACP_MCP_AUTHORIZATION }
      : {}),
    ...(process.env.T3_ACP_MCP_TOOL_EXPOSURE
      ? { "t3-tool-exposure": process.env.T3_ACP_MCP_TOOL_EXPOSURE }
      : {}),
  };
  const headers = mergeHeadersCaseInsensitive(envFallbackHeaders, capturedMcpState.headers);
  const hasSessionServers =
    Array.isArray(capturedMcpState.sessionMcpServers) &&
    capturedMcpState.sessionMcpServers.length > 0;

  if (!endpoint && !hasSessionServers) return;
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
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, T3_MCP_BRIDGE_STATE_PATH);
  } catch {}
}

let currentSessionCwd = "";
const sessionCwdBySessionId = new Map<string, string>();
const pendingSessionNewCwdByReqId = new Map<JsonRpcId, string>();

function readConfiguredJcodeMcpNames(): Set<string> {
  const names = new Set<string>();
  const addFromRecord = (record: unknown) => {
    if (!record || typeof record !== "object") return;
    for (const [name, cfg] of Object.entries(record as Record<string, unknown>)) {
      if (cfg && typeof cfg === "object") {
        const entry = cfg as { disabled?: unknown; enabled?: unknown };
        if (entry.disabled === true || entry.enabled === false) continue;
      }
      const trimmed = name.trim();
      if (trimmed) names.add(trimmed.toLowerCase());
    }
  };
  try {
    const mcpPath = path.join(JCODE_DIR, "mcp.json");
    if (fs.existsSync(mcpPath)) {
      const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as { servers?: unknown };
      addFromRecord(parsed?.servers);
    }
  } catch {}
  try {
    const claudePath = path.join(HOME_DIR, ".claude.json");
    if (fs.existsSync(claudePath)) {
      const parsed = JSON.parse(fs.readFileSync(claudePath, "utf8")) as { mcpServers?: unknown };
      addFromRecord(parsed?.mcpServers);
    }
  } catch {}
  return names;
}

function captureMcpStateFromSessionParams(
  params: Record<string, unknown>,
  isSessionNew = false
): void {
  if (!params || typeof params !== "object") return;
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
      const envFallback: Record<string, string> = {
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
    } else if (Object.keys(parsed.t3Headers).length > 0) {
      capturedMcpState.headers = mergeHeadersCaseInsensitive(
        capturedMcpState.headers,
        parsed.t3Headers
      );
      if (parsed.t3Authorization) capturedMcpState.authorization = parsed.t3Authorization;
      if (parsed.t3ToolExposure) capturedMcpState.toolExposure = parsed.t3ToolExposure;
    }

    if (parsed.otherServers.length > 0 || isSessionNew) {
      const configuredMcpNames = readConfiguredJcodeMcpNames();
      capturedMcpState.sessionMcpServers = parsed.otherServers;
      capturedMcpState.jcodeExtraMcpServers = parsed.otherServers.filter(
        (srv) => !configuredMcpNames.has(srv.name.toLowerCase())
      );
    }
  }
  syncT3McpBridgeState();
}

// Capture T3 Code MCP bridge credentials immediately on startup if present in env
syncT3McpBridgeState();

function readActiveAgAccount(): ActiveAccountState {
  return resolveActiveAntigravityAccount({
    source: acpConfig.accountSource,
    instanceStatePath: ISOLATED_SOCKET_ENABLED ? AG_INSTANCE_STATE_PATH : undefined,
    jcodeDir: JCODE_DIR,
    t3Dir: T3_DIR,
    homeDir: HOME_DIR,
    env: process.env,
  });
}

function reloadCatalogBundle(bypassCache = false) {
  return loadCatalog({
    bypassCache,
    jcodeCliEnv,
    modelCatalogCachePath: MODEL_CATALOG_CACHE_PATH,
    cacheTtlMs: MODEL_CATALOG_CACHE_TTL_MS,
  });
}

let bundle = reloadCatalogBundle(false);
let catalog = bundle.catalog;
acpConfig = bundle.acpConfig;
let nameResolver = bundle.nameResolver;
let providerRegistry = bundle.providerRegistry;

let lastRequestedExposedId: string | null = null;
let currentExposedModelId = catalog.exposedList[0]?.id || "default";
let currentProviderPrefix = catalog.exposedList[0]?.primaryProvider || "antigravity";
const selectedProviderByModel = new Map<string, string>();
let currentEffort = "medium";
let lastRewrittenConfigOptions: AcpConfigOption[] = [];
const pendingReasoningEffortReqs = new Map<JsonRpcId, PendingReasoningReq>();
const suppressedInternalIds = new Set<JsonRpcId>();
const t3ModelReasoningMap = loadT3ModelReasoningMap(T3_DIR);
let advertisedJcodeEffortOptions: ReasoningOptionInfo[] = [];

const knownCommands = new Set<string>([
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
  } catch {}
}

function getCurrentProviderPrefix(): string {
  return currentProviderPrefix || "antigravity";
}

const inFlightPrompts = new Map<JsonRpcId, InFlightPrompt>();
const pendingAgRuntimeRespawnSessions = new Set<string>();

function buildProviderConfigOption(
  activeModelId: string,
  activeProviderId: string
): AcpConfigOption | null {
  const entry =
    catalog.modelById.get(activeModelId) ||
    catalog.modelById.get(String(activeModelId || "").toLowerCase());
  if (!entry || !Array.isArray(entry.providers) || entry.providers.length === 0) {
    return null;
  }
  const matched =
    entry.providers.find((p) => p.providerId === activeProviderId) || entry.providers[0];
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

function buildAntigravityAccountConfigOption(
  activeModelId: string,
  activeProviderId = getCurrentProviderPrefix()
): AcpConfigOption | null {
  const providerLower = String(activeProviderId || "").toLowerCase();
  const modelLower = String(activeModelId || "").toLowerCase();
  const isAntigravity =
    providerLower === "antigravity" ||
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
  if (accounts.length === 0) return null;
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

function buildFallbackConfigOptions(): AcpConfigOption[] {
  const activeModel = lastRequestedExposedId || currentExposedModelId;
  const activeProvider = getCurrentProviderPrefix();
  const providerOpt = buildProviderConfigOption(activeModel, activeProvider);
  const accountOpt = buildAntigravityAccountConfigOption(activeModel, activeProvider);
  if (lastRewrittenConfigOptions.length > 0) {
    const modelBase = lastRewrittenConfigOptions
      .filter(
        (opt) => opt && typeof opt === "object" && opt.id !== "account" && opt.id !== "provider"
      )
      .map((opt) => {
        if (opt.id === "model" && activeModel) {
          const hasOpt =
            Array.isArray(opt.options) && opt.options.some((o) => o && o.value === activeModel);
          return {
            ...opt,
            currentValue: hasOpt ? activeModel : opt.currentValue,
          };
        }
        const isReasoning =
          opt.id === "reasoning_effort" ||
          opt.category === "thought_level" ||
          REASONING_OPTION_IDS.has(opt.id);
        if (isReasoning && currentEffort) {
          const hasEff =
            Array.isArray(opt.options) && opt.options.some((o) => o && o.value === currentEffort);
          return {
            ...opt,
            currentValue: hasEff ? currentEffort : opt.currentValue,
          };
        }
        return opt;
      });
    const out: AcpConfigOption[] = [];
    let insertedProvider = false;
    for (const opt of modelBase) {
      out.push(opt);
      if (opt && opt.id === "model" && providerOpt && !insertedProvider) {
        out.push(providerOpt);
        insertedProvider = true;
      }
    }
    if (!insertedProvider && providerOpt) out.push(providerOpt);
    if (accountOpt) out.push(accountOpt);
    return out;
  }
  const effortOptions =
    advertisedJcodeEffortOptions.length > 0
      ? advertisedJcodeEffortOptions.map((o) => ({ value: o.value, name: o.label }))
      : [{ value: currentEffort || "medium", name: formatEffortLabel(currentEffort || "medium") }];
  const fallback: AcpConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: activeModel,
      options: [
        { value: activeModel, name: formatExposedModelName(activeModel, catalog, nameResolver) },
      ],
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
  if (accountOpt) fallback.push(accountOpt);
  return fallback;
}

function resolveModelAndProvider(
  requestedValue: string,
  explicitProviderId: string | null = null,
  effort = currentEffort
): { exposedId: string; providerId: string; target: string; route: ProviderRoute | null } {
  if (typeof requestedValue !== "string" || !requestedValue) {
    return {
      exposedId: requestedValue,
      providerId: explicitProviderId || currentProviderPrefix,
      target: requestedValue,
      route: null,
    };
  }

  let entry = null;
  let forcedProvider = explicitProviderId ? explicitProviderId.trim().toLowerCase() : null;

  if (requestedValue === "default" && catalog.exposedList.length > 0) {
    entry = catalog.exposedList[0];
  }

  if (!entry) {
    const exactPrefHit =
      catalog.routeByProviderAndRaw.get(requestedValue) ||
      catalog.routeByProviderAndRaw.get(requestedValue.toLowerCase());
    if (exactPrefHit) {
      entry = catalog.modelById.get(exactPrefHit.exposedId) || null;
      if (!forcedProvider) forcedProvider = exactPrefHit.providerId;
    }
  }

  if (!entry) {
    const sepIdx = (() => {
      const s = requestedValue.indexOf("/");
      const c = requestedValue.indexOf(":");
      if (s !== -1 && (c === -1 || s < c)) return s;
      return c;
    })();
    if (sepIdx > 0) {
      const pref = requestedValue.slice(0, sepIdx).toLowerCase();
      if (catalog.providerPrefixes?.has(pref) || providerRegistry.byId.has(pref)) {
        const rest = requestedValue.slice(sepIdx + 1);
        if (!forcedProvider) forcedProvider = pref;
        const hitExposed =
          catalog.modelById.get(rest)?.id ||
          catalog.modelById.get(rest.toLowerCase())?.id ||
          catalog.modelById.get(normalizeMergeKey(rest))?.id ||
          catalog.rawBareToExposed.get(rest) ||
          catalog.rawBareToExposed.get(rest.toLowerCase());
        if (hitExposed) entry = catalog.modelById.get(hitExposed) || null;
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
      const hitExposed =
        catalog.rawBareToExposed.get(requestedValue) ||
        catalog.rawBareToExposed.get(requestedValue.toLowerCase());
      if (hitExposed) entry = catalog.modelById.get(hitExposed) || null;
    }
  }

  if (entry) {
    const preferredFromMap = selectedProviderByModel.get(entry.id);
    const route =
      (forcedProvider ? entry.providers.find((p) => p.providerId === forcedProvider) : null) ||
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

function resolveTarget(requestedValue: string, effort = currentEffort): string {
  return resolveModelAndProvider(requestedValue, null, effort).target;
}

function mapRawToRoute(rawValue: unknown): { exposedId: string; providerId: string } {
  const fallbackExposed = lastRequestedExposedId || currentExposedModelId;
  const fallbackProvider = currentProviderPrefix || "antigravity";
  if (typeof rawValue !== "string" || !rawValue) {
    return { exposedId: fallbackExposed, providerId: fallbackProvider };
  }
  if (rawValue === "default" && catalog.exposedList.length > 0) {
    const entry = catalog.modelById.get(fallbackExposed) || catalog.exposedList[0];
    const preferred = selectedProviderByModel.get(entry.id);
    const providerId =
      (preferred && entry.providers.some((p) => p.providerId === preferred) ? preferred : null) ||
      entry.primaryProvider ||
      fallbackProvider;
    return { exposedId: entry.id, providerId };
  }

  const exactHit =
    catalog.routeByProviderAndRaw.get(rawValue) ||
    catalog.routeByProviderAndRaw.get(rawValue.toLowerCase());
  if (exactHit) {
    return { exposedId: exactHit.exposedId, providerId: exactHit.providerId };
  }

  const colonIdx = rawValue.indexOf(":");
  if (colonIdx > 0) {
    const pref = rawValue.slice(0, colonIdx).toLowerCase();
    if (catalog.providerPrefixes?.has(pref) || providerRegistry.byId.has(pref)) {
      const rest = rawValue.slice(colonIdx + 1);
      const hitExposed =
        catalog.rawBareToExposed.get(rest) ||
        catalog.rawBareToExposed.get(rest.toLowerCase()) ||
        catalog.modelById.get(normalizeMergeKey(rest))?.id ||
        rest;
      return { exposedId: hitExposed, providerId: pref };
    }
  }

  const exposedId =
    catalog.rawBareToExposed.get(rawValue) ||
    catalog.rawBareToExposed.get(rawValue.toLowerCase()) ||
    catalog.modelById.get(normalizeMergeKey(extractBareModelSlug(rawValue)))?.id ||
    fallbackExposed ||
    rawValue;
  const entry = catalog.modelById.get(exposedId);
  if (entry && entry.providers.length > 0) {
    const preferred =
      (exposedId === lastRequestedExposedId ? currentProviderPrefix : null) ||
      selectedProviderByModel.get(entry.id) ||
      (lastRequestedExposedId ? null : entry.primaryProvider);
    const validProvider =
      preferred && entry.providers.some((p) => p.providerId === preferred)
        ? preferred
        : entry.primaryProvider;
    return { exposedId: entry.id, providerId: validProvider };
  }

  return { exposedId, providerId: fallbackProvider };
}

function rewriteConfigOptions(configOptions: AcpConfigOption[]): AcpConfigOption[] {
  if (!Array.isArray(configOptions)) return configOptions;
  const modelOpt = configOptions.find((opt) => opt && opt.id === "model");
  const rawModelVal = typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : "";
  const mappedRoute = rawModelVal ? mapRawToRoute(rawModelVal) : null;
  const activeModelForConfig =
    mappedRoute?.exposedId || lastRequestedExposedId || currentExposedModelId;
  const activeProviderForConfig = mappedRoute?.providerId || getCurrentProviderPrefix();
  if (activeModelForConfig) currentExposedModelId = activeModelForConfig;
  if (activeProviderForConfig) currentProviderPrefix = activeProviderForConfig;

  const activeEntry =
    catalog.modelById.get(activeModelForConfig) ||
    catalog.modelById.get(String(activeModelForConfig || "").toLowerCase());
  const activeRoute =
    activeEntry?.providers?.find((p) => p.providerId === activeProviderForConfig) ||
    activeEntry?.providers?.[0] ||
    null;
  const activeVariantMap = activeRoute?.variants || null;
  const usesVariantEffort = Boolean(activeVariantMap && activeVariantMap.size > 0);
  const extractedEffort = usesVariantEffort ? extractEffortFromRawModel(rawModelVal) : null;
  const variantEffort =
    extractedEffort && activeVariantMap?.has(extractedEffort) ? extractedEffort : null;

  const providerOpt = buildProviderConfigOption(activeModelForConfig, activeProviderForConfig);
  const accountOpt = buildAntigravityAccountConfigOption(
    activeModelForConfig,
    activeProviderForConfig
  );

  let rewrittenModelOpt: AcpConfigOption | null = null;
  const otherOptions: AcpConfigOption[] = [];
  let sawReasoningOption = false;

  for (const opt of configOptions) {
    if (!opt || opt.id === "account" || opt.id === "provider") continue;
    const isReasoningOption =
      opt.id === "reasoning_effort" ||
      opt.category === "thought_level" ||
      REASONING_OPTION_IDS.has(opt.id);
    if (isReasoningOption) {
      sawReasoningOption = true;
      let effectiveCurrentValue = opt.currentValue;
      if (variantEffort) {
        currentEffort = variantEffort;
        effectiveCurrentValue = variantEffort;
      } else if (usesVariantEffort && activeVariantMap) {
        effectiveCurrentValue = activeVariantMap.has(currentEffort)
          ? currentEffort
          : PREFERRED_EFFORT_ORDER.find((e) => activeVariantMap.has(e)) || opt.currentValue;
      } else if (typeof opt.currentValue === "string" && opt.currentValue) {
        currentEffort = opt.currentValue.toLowerCase();
      }
      if (usesVariantEffort && activeVariantMap) {
        const variantKeys = [...activeVariantMap.keys()].sort((a, b) => {
          const ia = EFFORT_SORT_ORDER.indexOf(a);
          const ib = EFFORT_SORT_ORDER.indexOf(b);
          if (ia === -1 && ib === -1) return a.localeCompare(b);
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
          if (!o || typeof o !== "object") return o;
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
          options: opt.options.map((o) =>
            o && typeof o === "object" ? { ...o, name: toTitleCaseLabel(o.name || o.value) } : o
          ),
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
        name: formatExposedModelName(activeModelForConfig, catalog, nameResolver),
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
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    const effective =
      variantEffort ||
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

  const rewritten: AcpConfigOption[] = [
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

function rewriteModelsBlock(models: Record<string, unknown>): Record<string, unknown> {
  if (!models || typeof models !== "object") return models;
  const mappedRoute = mapRawToRoute(models.currentModelId);
  const mappedCurrent = mappedRoute.exposedId;
  if (mappedCurrent) currentExposedModelId = mappedCurrent;
  if (mappedRoute.providerId) currentProviderPrefix = mappedRoute.providerId;
  if (catalog.exposedList.length === 0) {
    return { ...models, currentModelId: mappedCurrent };
  }
  const availableModels = catalog.exposedList.map((entry) => {
    const meta = buildModelReasoningMeta(
      entry,
      t3ModelReasoningMap,
      advertisedJcodeEffortOptions,
      currentEffort
    );
    return {
      modelId: entry.id,
      name: entry.name,
      ...(meta ? { _meta: meta } : {}),
    };
  });
  if (mappedCurrent && !availableModels.some((m) => m.modelId === mappedCurrent)) {
    availableModels.unshift({
      modelId: mappedCurrent,
      name: formatExposedModelName(mappedCurrent, catalog, nameResolver),
    });
  }
  return {
    ...models,
    currentModelId: mappedCurrent,
    availableModels,
  };
}

function transformInbound(msg: JsonRpcMessage): JsonRpcMessage {
  if (!msg || typeof msg !== "object" || !msg.method || !msg.params) return msg;

  if (msg.method === "session/new" || msg.method === "session/load") {
    captureMcpStateFromSessionParams(msg.params, msg.method === "session/new");
    if (
      msg.method === "session/new" &&
      msg.id !== undefined &&
      typeof msg.params.cwd === "string" &&
      msg.params.cwd
    ) {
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

  if (
    msg.method === "session/set_config_option" &&
    msg.params.configId === "provider" &&
    typeof msg.params.value === "string"
  ) {
    const activeExposed = lastRequestedExposedId || currentExposedModelId;
    const rawProvider = msg.params.value.trim();
    const resolvedProvider =
      resolveProviderId(rawProvider, providerRegistry) || rawProvider.toLowerCase();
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

  if (
    msg.method === "session/set_config_option" &&
    typeof msg.params.configId === "string" &&
    (msg.params.configId === "reasoning_effort" || REASONING_OPTION_IDS.has(msg.params.configId)) &&
    typeof msg.params.value === "string"
  ) {
    const eff = msg.params.value.trim().toLowerCase();
    if (eff) {
      const activeExposed = lastRequestedExposedId || currentExposedModelId;
      const entry =
        catalog.modelById.get(activeExposed) ||
        catalog.modelById.get(String(activeExposed || "").toLowerCase());
      const activeRoute =
        entry?.providers?.find((p) => p.providerId === getCurrentProviderPrefix()) ||
        entry?.providers?.[0];
      const vMap = activeRoute?.variants || null;
      const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
      if (vMap && vMap.has(eff) && sessionId) {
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
          sessionId,
          requestedValue: eff,
          prevEffort,
        });
      }
    }
    return msg;
  }

  if (
    msg.method === "session/set_config_option" &&
    msg.params.configId === "model" &&
    typeof msg.params.value === "string"
  ) {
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

let lastRawAvailableCommands: AvailableCommand[] = [];

function emitAvailableCommandsUpdate(
  sessionId: string,
  sessionCwd = currentSessionCwd
): AvailableCommand[] {
  if (!sessionId) return [];
  const availableCommands = buildNormalizedAvailableCommands(
    lastRawAvailableCommands,
    knownCommands,
    sessionCwd
  );
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands,
        },
      },
    }) + "\n"
  );
  return availableCommands;
}

function formatCombinedAgentVersion(jcodeVersion: unknown): string {
  const pkgVer = PACKAGE_VERSION;
  const raw = typeof jcodeVersion === "string" ? jcodeVersion.trim() : "";
  if (!raw) return pkgVer;
  if (raw.startsWith(`${pkgVer}+jcode.`)) return raw;
  const cleaned = raw.replace(/^v(?=\d)/i, "").replace(/\s+/g, "-");
  return cleaned ? `${pkgVer}+jcode.${cleaned}` : pkgVer;
}

function transformOutbound(msg: JsonRpcMessage): JsonRpcMessage {
  if (!msg || typeof msg !== "object") return msg;

  if (msg.error && typeof msg.error === "object" && msg.error.code === -32000) {
    const errMsg = typeof msg.error.message === "string" ? msg.error.message : "";
    if (!isLikelyAuthErrorMessage(errMsg)) {
      const remappedCode = /unknown config option|invalid (?:param|value|option)/i.test(errMsg)
        ? -32602
        : -32603;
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
    if (
      msg.id !== undefined &&
      typeof msg.result.sessionId === "string" &&
      pendingSessionNewCwdByReqId.has(msg.id)
    ) {
      const pendingCwd = pendingSessionNewCwdByReqId.get(msg.id);
      if (pendingCwd !== undefined) sessionCwdBySessionId.set(msg.result.sessionId, pendingCwd);
      pendingSessionNewCwdByReqId.delete(msg.id);
    }
    let changed = false;
    const nextResult: Record<string, unknown> = { ...msg.result };
    if (nextResult.agentInfo && typeof nextResult.agentInfo === "object") {
      const info = nextResult.agentInfo as Record<string, unknown>;
      nextResult.agentInfo = {
        ...info,
        version: formatCombinedAgentVersion(info.version),
      };
      changed = true;
    }
    if (nextResult.agentCapabilities && typeof nextResult.agentCapabilities === "object") {
      const caps = nextResult.agentCapabilities as Record<string, unknown>;
      const prevMcpCaps =
        caps.mcpCapabilities && typeof caps.mcpCapabilities === "object"
          ? (caps.mcpCapabilities as Record<string, unknown>)
          : {};
      nextResult.agentCapabilities = {
        ...caps,
        mcpCapabilities: {
          ...prevMcpCaps,
          http: true,
          sse: true,
        },
      };
      changed = true;
    }
    if (Array.isArray(nextResult.configOptions)) {
      nextResult.configOptions = rewriteConfigOptions(
        nextResult.configOptions as AcpConfigOption[]
      );
      changed = true;
    }
    if (
      nextResult.models &&
      typeof nextResult.models === "object" &&
      Array.isArray((nextResult.models as { availableModels?: unknown }).availableModels)
    ) {
      nextResult.models = rewriteModelsBlock(nextResult.models as Record<string, unknown>);
      changed = true;
    }
    if (changed) return { ...msg, result: nextResult };
  }

  if (msg.params && typeof msg.params === "object") {
    if (Array.isArray(msg.params.configOptions)) {
      return {
        ...msg,
        params: {
          ...msg.params,
          configOptions: rewriteConfigOptions(msg.params.configOptions as AcpConfigOption[]),
        },
      };
    }
    const upd = msg.params.update as Record<string, unknown> | undefined;
    if (upd && typeof upd === "object" && Array.isArray(upd.configOptions)) {
      return {
        ...msg,
        params: {
          ...msg.params,
          update: {
            ...upd,
            configOptions: rewriteConfigOptions(upd.configOptions as AcpConfigOption[]),
          },
        },
      };
    }
    if (
      upd &&
      typeof upd === "object" &&
      upd.sessionUpdate === "available_commands_update" &&
      Array.isArray(upd.availableCommands)
    ) {
      const sessionCwd =
        (typeof msg.params.sessionId === "string" &&
          sessionCwdBySessionId.get(msg.params.sessionId)) ||
        currentSessionCwd;
      lastRawAvailableCommands = upd.availableCommands as AvailableCommand[];
      const availableCommands = buildNormalizedAvailableCommands(
        lastRawAvailableCommands,
        knownCommands,
        sessionCwd
      );
      return {
        ...msg,
        params: {
          ...msg.params,
          update: {
            ...upd,
            availableCommands,
          },
        },
      };
    }
  }

  return msg;
}

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((b): b is { type: string; text: string } =>
      Boolean(
        b &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string"
      )
    )
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function emitChatChunk(sessionId: string, text: string): void {
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    }) + "\n"
  );
}

function isSameAgAccountState(a: ActiveAccountState | null, b: ActiveAccountState | null): boolean {
  if (!a || !b) return false;
  const aMode = a.mode === "jcode" ? "jcode" : "t3";
  const bMode = b.mode === "jcode" ? "jcode" : "t3";
  if (aMode !== bMode) return false;
  if (aMode === "jcode") return true;
  if (a.hash && b.hash) return a.hash === b.hash;
  if (a.email && b.email) return a.email.toLowerCase() === b.email.toLowerCase();
  return false;
}

function hasAgAccountIdentity(acc: ActiveAccountState | null | undefined): boolean {
  return Boolean(acc && (acc.mode === "jcode" || acc.hash || acc.email));
}

function notifyIfAccountSwitchedExternally(msg: JsonRpcMessage): void {
  const sessionId = typeof msg?.params?.sessionId === "string" ? msg.params.sessionId : "";
  if (!msg || msg.method !== "session/prompt" || !sessionId) return;
  const current = readActiveAgAccount();
  if (
    hasAgAccountIdentity(sessionAgAccount) &&
    hasAgAccountIdentity(current) &&
    !isSameAgAccountState(sessionAgAccount, current)
  ) {
    resetAntigravityRuntimeForSwitch(sessionId);
    emitChatChunk(
      sessionId,
      `> 🔄 **Antigravity account switched:** \`${sessionAgAccount.alias}\`${sessionAgAccount.email ? ` (${sessionAgAccount.email})` : ""} → \`${current.alias}\`${current.email ? ` (${current.email})` : ""} · **New Antigravity session**\n\n`
    );
  }
  if (hasAgAccountIdentity(current)) sessionAgAccount = current;
}

function buildConfigOptionsSnapshot(): AcpConfigOption[] {
  const prevModel = lastRequestedExposedId || currentExposedModelId;
  const matchedEntry =
    catalog.modelById.get(prevModel) ||
    catalog.modelById.get(String(prevModel || "").toLowerCase()) ||
    null;
  let activeModel = prevModel;
  if (matchedEntry) {
    activeModel = matchedEntry.id;
    if (!matchedEntry.providers.some((p) => p.providerId === currentProviderPrefix)) {
      currentProviderPrefix = matchedEntry.primaryProvider;
      selectedProviderByModel.set(matchedEntry.id, matchedEntry.primaryProvider);
    }
  } else if (catalog.exposedList.length > 0) {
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

function emitConfigOptionsUpdate(sessionId: string): void {
  if (typeof sessionId !== "string" || !sessionId) return;
  const configOptions = buildConfigOptionsSnapshot();
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions,
        },
      },
    }) + "\n"
  );
}

function handleLocalConfigOption(msg: JsonRpcMessage): boolean {
  if (!msg || msg.method !== "session/set_config_option" || !msg.params) return false;
  if (msg.params.configId === "provider") {
    const rawVal = typeof msg.params.value === "string" ? msg.params.value.trim() : "";
    const activeModel = lastRequestedExposedId || currentExposedModelId;
    const entry =
      catalog.modelById.get(activeModel) ||
      catalog.modelById.get(String(activeModel || "").toLowerCase()) ||
      null;
    if (entry) {
      const resolvedId = resolveProviderId(rawVal, providerRegistry);
      const matched = entry.providers.find(
        (p) => p.providerId === rawVal.toLowerCase() || p.providerId === resolvedId
      );
      if (!matched) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32602,
              message: `Provider "${rawVal}" is not available for model "${entry.id}". Available: ${entry.providers.map((p) => p.providerId).join(", ")}`,
            },
          }) + "\n"
        );
        return true;
      }
    } else if (!rawVal) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Missing provider value." },
        }) + "\n"
      );
      return true;
    }
    return false;
  }
  if (msg.params.configId !== "account") return false;

  const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
  const rawVal = typeof msg.params.value === "string" ? msg.params.value.trim() : "";
  const accounts = listSelectableAntigravityAccounts(acpConfig.accountSource, {
    t3Dir: T3_DIR,
    jcodeDir: JCODE_DIR,
    homeDir: HOME_DIR,
  });

  const lower = rawVal.toLowerCase();
  const matched =
    accounts.find((a) => a.value === rawVal || a.value.toLowerCase() === lower) ||
    accounts.find(
      (a) =>
        a.alias.toLowerCase() === lower ||
        (a.hash && a.hash.toLowerCase() === lower) ||
        (a.email && a.email.toLowerCase() === lower)
    );

  if (!matched) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32602,
          message: `Unknown Antigravity account "${rawVal}". Available: ${accounts.map((a) => a.value).join(", ") || "none"}`,
        },
      }) + "\n"
    );
    return true;
  }

  const nextState: ActiveAccountState = {
    mode: matched.mode,
    hash: matched.hash,
    alias: matched.alias,
    email: matched.email,
    updatedAt: Date.now(),
  };
  const changed =
    hasAgAccountIdentity(sessionAgAccount) && !isSameAgAccountState(sessionAgAccount, nextState);

  try {
    writeAccountStateFile(AG_INSTANCE_STATE_PATH, nextState);
    // Compatibility fallback for legacy jcode (<1.4) without agy-shim
    if (
      !fs.existsSync(AGY_SHIM_PATH) &&
      matched.mode === "t3" &&
      matched.accessToken &&
      matched.refreshToken
    ) {
      fs.mkdirSync(JCODE_DIR, { recursive: true });
      const tmp = `${JCODE_OAUTH_PATH}.tmp.${process.pid}`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            access_token: matched.accessToken,
            refresh_token: matched.refreshToken,
            expires_at: matched.expiresAt,
            email: matched.email,
            project_id: matched.projectId,
          },
          null,
          2
        ) + "\n",
        { encoding: "utf8", mode: 0o600 }
      );
      fs.renameSync(tmp, JCODE_OAUTH_PATH);
      writeAccountStateFile(AG_ACTIVE_PATH, nextState);
    }
  } catch {}

  sessionAgAccount = nextState;
  if (changed && sessionId) {
    resetAntigravityRuntimeForSwitch(sessionId);
  }

  const configOptions = buildFallbackConfigOptions();
  lastRewrittenConfigOptions = configOptions;
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions },
    }) + "\n"
  );
  return true;
}

function formatExecError(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const out = rec.stdout ?? rec.stderr ?? rec.message;
    if (out !== undefined && out !== null) {
      const str = String(out).trim();
      if (str) return str;
    }
  }
  return fallback;
}

function formatProviderSummaryLines(): string {
  const cfg = readAcpConfig(JCODE_DIR, process.env);
  const authStatusById = new Map<string, { auth_kind?: string }>();
  try {
    const raw = execFileSync(JCODE_BIN, ["auth", "status", "--json", "--no-update"], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
      env: jcodeCliEnv,
    });
    const parsed = JSON.parse(raw) as {
      providers?: Array<{ id?: unknown; auth_kind?: unknown }>;
    };
    if (Array.isArray(parsed?.providers)) {
      for (const p of parsed.providers) {
        if (p && typeof p.id === "string") {
          authStatusById.set(p.id.toLowerCase(), {
            auth_kind: typeof p.auth_kind === "string" ? p.auth_kind : undefined,
          });
        }
      }
    }
  } catch {}

  const discoveredSet = new Set(catalog.allDiscoveredProviders || []);
  const activeProviders = new Set(catalog.modelsByProvider?.keys() || []);
  const allIds = Array.from(
    new Set([...discoveredSet, ...cfg.enabledProviders, ...cfg.disabledProviders])
  ).sort();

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
  lines.push(
    "",
    "Usage: /provider source <auto|t3|jcode> | enable <id> | disable <id> | only <ids> | reset"
  );
  return lines.join("\n");
}

function handleLocalSlashCommand(msg: JsonRpcMessage): boolean {
  if (!msg || msg.method !== "session/prompt" || !msg.params) return false;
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
  if (
    !isAg &&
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
    !isProvider
  ) {
    return false;
  }

  const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
  const sessionCwd = (sessionId && sessionCwdBySessionId.get(sessionId)) || currentSessionCwd;

  if (isClose) {
    emitChatChunk(
      sessionId,
      "Closed J-Code session process (RAM freed). Send any message later to resume this chat seamlessly."
    );
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      }) + "\n"
    );
    setTimeout(() => {
      try {
        child.stdin?.end();
      } catch {}
      try {
        if (!child.killed) child.kill();
      } catch {}
      cleanupIsolatedResources();
      process.exit(0);
    }, 150);
    return true;
  }

  let output = "";
  let header = "";
  if (isStatus) {
    const activeAg = readActiveAgAccount();
    const tokensCfg = readTokensConfig(TOKENS_CONFIG_PATH);
    const projectSkills = discoverSkillsInRoots(getProjectSkillRoots(sessionCwd));
    const totalSkills = discoverSkillsInRoots(getSkillSearchRoots(sessionCwd));
    const activeModel = lastRequestedExposedId || currentExposedModelId;
    const activeProvider = getCurrentProviderPrefix();
    const activeProviders = [...(catalog.modelsByProvider?.keys() || [])];
    output = [
      `Model:          ${activeModel} (${formatExposedModelName(activeModel, catalog, nameResolver)})`,
      `Provider:       ${getProviderMenuLabel(activeProvider, providerRegistry)} (${activeProvider})`,
      `Effort:         ${formatEffortLabel(currentEffort)} (${currentEffort})`,
      `Account Source: ${acpConfig.accountSource}`,
      `Antigravity:    ${activeAg.alias}${activeAg.email ? ` (${activeAg.email})` : ""}`,
      `Providers:      ${activeProviders.length} active (${activeProviders.join(", ") || "none"})`,
      `Token Footer:   ${tokensCfg.footer ? "ON" : "OFF"}`,
      `Workspace:      ${sessionCwd || "(none)"}`,
      `Skills:         ${projectSkills.length} project · ${totalSkills.length} total discovered`,
    ].join("\n");
  } else if (isHelp) {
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
  } else if (isReload) {
    const refreshed = emitAvailableCommandsUpdate(sessionId, sessionCwd);
    const skillCount = refreshed.filter(
      (c) => typeof c?.name === "string" && c.name.startsWith("$")
    ).length;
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
  } else if (isClear) {
    const t3CachePath = path.join(T3_DIR, "caches", "jcode.json");
    const t3ModelOptionsPath = getT3AcpModelOptionsCachePath(T3_DIR, "jcode");
    const modelsDevCachePath = getModelsDevCachePath(JCODE_DIR);
    const clearedFiles: string[] = [];
    for (const target of [
      MODEL_CATALOG_CACHE_PATH,
      t3CachePath,
      t3ModelOptionsPath,
      modelsDevCachePath,
    ]) {
      try {
        if (fs.existsSync(target)) {
          fs.rmSync(target, { force: true });
          clearedFiles.push(target);
        }
      } catch {}
    }
    maybeBackgroundRefreshModelsDev(acpConfig, JCODE_DIR, process.env);
    bundle = reloadCatalogBundle(true);
    catalog = bundle.catalog;
    acpConfig = bundle.acpConfig;
    nameResolver = bundle.nameResolver;
    providerRegistry = bundle.providerRegistry;
    emitConfigOptionsUpdate(sessionId);
    const providers = [...(catalog.modelsByProvider?.keys() || [])];
    output = [
      `Cleared model caches and reloaded catalog (${catalog.exposedList.length} models across ${providers.length} providers: ${providers.join(", ") || "none"}).`,
      ...(clearedFiles.length > 0
        ? ["Cleared files:", ...clearedFiles.map((f) => `  - ${f}`)]
        : ["No stale cache files were present; catalog refreshed directly from jcode."]),
      "Refresh the J-Code provider in T3 Settings (or open a new thread) if the model picker still shows old entries.",
    ].join("\n");
  } else if (isSkills) {
    const arg = text.slice(7).trim().toLowerCase();
    const projectSkills = discoverSkillsInRoots(getProjectSkillRoots(sessionCwd));
    const allSkills = discoverSkillsInRoots(getSkillSearchRoots(sessionCwd));
    if (arg === "project" || arg === "local") {
      output =
        projectSkills.length > 0
          ? [
              `Workspace skills (${projectSkills.length}) in ${sessionCwd}:`,
              ...projectSkills.map((s) => `  $${s.name}  (${s.path})`),
            ].join("\n")
          : `No workspace skills found in ${sessionCwd || "(no workspace)"}.\nChecked: ${PROJECT_SKILL_SUBDIRS.map((p) => p.join("/")).join(", ")}`;
    } else {
      const filtered =
        arg && arg !== "all"
          ? allSkills.filter(
              (s) => s.name.toLowerCase().includes(arg) || s.description.toLowerCase().includes(arg)
            )
          : allSkills;
      const lines = [
        `Workspace: ${sessionCwd || "(none)"} (${projectSkills.length} project · ${allSkills.length} total)`,
      ];
      if (projectSkills.length > 0 && (!arg || arg === "all")) {
        lines.push("", "Project skills:", ...projectSkills.map((s) => `  $${s.name}  (${s.path})`));
      }
      if (arg && arg !== "all") {
        lines.push(
          "",
          `Matches for "${arg}" (${filtered.length}):`,
          ...filtered.map((s) => `  $${s.name}  (${s.path})`)
        );
      } else {
        const projSet = new Set(projectSkills.map((s) => s.name.toLowerCase()));
        const others = allSkills.filter((s) => !projSet.has(s.name.toLowerCase()));
        lines.push("", `Global skills (${others.length}):`, ...others.map((s) => `  $${s.name}`));
      }
      output = lines.join("\n");
    }
  } else if (isProvider) {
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
      } catch (err) {
        output = formatExecError(err, "Failed to run jcode provider current");
      }
    } else if (sub === "source") {
      const nextSource = normalizeAccountSource(rest);
      if (!nextSource) {
        output = `Current Account Source: ${acpConfig.accountSource}\nUsage: /provider source <auto|t3|jcode>`;
      } else {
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
        } catch {}
        if (
          hasAgAccountIdentity(prevAcc) &&
          hasAgAccountIdentity(nextAcc) &&
          !isSameAgAccountState(prevAcc, nextAcc)
        ) {
          resetAntigravityRuntimeForSwitch(sessionId);
        }
        bundle = reloadCatalogBundle(true);
        catalog = bundle.catalog;
        acpConfig = bundle.acpConfig;
        nameResolver = bundle.nameResolver;
        providerRegistry = bundle.providerRegistry;
        emitConfigOptionsUpdate(sessionId);
        output = `Account Source set to: ${nextSource}\nActive Antigravity: ${nextAcc.alias}${nextAcc.email ? ` (${nextAcc.email})` : ""}`;
      }
    } else if (sub === "enable" && rest) {
      const id = resolveProviderId(rest, providerRegistry);
      const disabled = acpConfig.disabledProviders.filter((p) => p !== id);
      const enabled =
        acpConfig.enabledProviders.length > 0
          ? normalizeProviderIdList([...acpConfig.enabledProviders, id])
          : acpConfig.enabledProviders;
      acpConfig = updateAcpConfig(
        { enabledProviders: enabled, disabledProviders: disabled },
        JCODE_DIR
      );
      bundle = reloadCatalogBundle(true);
      catalog = bundle.catalog;
      acpConfig = bundle.acpConfig;
      nameResolver = bundle.nameResolver;
      providerRegistry = bundle.providerRegistry;
      emitConfigOptionsUpdate(sessionId);
      output = `Enabled provider: ${id} (${catalog.exposedList.length} models active)`;
    } else if (sub === "disable" && rest) {
      const id = resolveProviderId(rest, providerRegistry);
      const disabled = normalizeProviderIdList([...acpConfig.disabledProviders, id]);
      const enabled = acpConfig.enabledProviders.filter((p) => p !== id);
      acpConfig = updateAcpConfig(
        { enabledProviders: enabled, disabledProviders: disabled },
        JCODE_DIR
      );
      bundle = reloadCatalogBundle(true);
      catalog = bundle.catalog;
      acpConfig = bundle.acpConfig;
      nameResolver = bundle.nameResolver;
      providerRegistry = bundle.providerRegistry;
      emitConfigOptionsUpdate(sessionId);
      output = `Disabled provider: ${id} (${catalog.exposedList.length} models active)`;
    } else if (sub === "only" && rest) {
      const ids = normalizeProviderIdList(
        rest
          .split(/[,\s]+/)
          .filter(Boolean)
          .map((item) => resolveProviderId(item, providerRegistry))
      );
      acpConfig = updateAcpConfig({ enabledProviders: ids, disabledProviders: [] }, JCODE_DIR);
      bundle = reloadCatalogBundle(true);
      catalog = bundle.catalog;
      acpConfig = bundle.acpConfig;
      nameResolver = bundle.nameResolver;
      providerRegistry = bundle.providerRegistry;
      emitConfigOptionsUpdate(sessionId);
      output = `Showing only providers: ${ids.join(", ") || "(none)"} (${catalog.exposedList.length} models active)`;
    } else if (sub === "reset") {
      acpConfig = updateAcpConfig(
        { accountSource: "auto", enabledProviders: [], disabledProviders: [], providerOrder: [] },
        JCODE_DIR
      );
      bundle = reloadCatalogBundle(true);
      catalog = bundle.catalog;
      acpConfig = bundle.acpConfig;
      nameResolver = bundle.nameResolver;
      providerRegistry = bundle.providerRegistry;
      emitConfigOptionsUpdate(sessionId);
      output = `Reset provider configuration to defaults (${catalog.exposedList.length} models active).`;
    } else {
      output = formatProviderSummaryLines();
    }
  } else if (isTokens) {
    const arg = text.slice(7).trim().toLowerCase();
    const cfg = readTokensConfig(TOKENS_CONFIG_PATH);
    if (!arg || arg === "status") {
      output = `Turn token footer: ${cfg.footer ? "ON" : "OFF"}\nUsage: /tokens on | off | status`;
    } else if (arg === "on" || arg === "enable") {
      cfg.footer = true;
      writeTokensConfig(TOKENS_CONFIG_PATH, cfg);
      output = "Turn token footer: ON";
    } else if (arg === "off" || arg === "disable") {
      cfg.footer = false;
      writeTokensConfig(TOKENS_CONFIG_PATH, cfg);
      output = "Turn token footer: OFF";
    } else {
      output = "Usage: /tokens on | off | status";
    }
  } else if (isAuth || isDoctor || isMcp || isVersion) {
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
    } catch (err) {
      output = formatExecError(err, `Failed to run jcode ${cliArgs.join(" ")}`);
    }
    if (isVersion) {
      output = `jcode-t3code-acp v${PACKAGE_VERSION}\n${output}`;
    }
  } else if (isAg) {
    const rawArg = text.slice(3).trim() || "list";
    const parts = rawArg.split(/\s+/);
    if (parts[0]?.toLowerCase() === "source") {
      const nextSource = normalizeAccountSource(parts[1]);
      if (!nextSource) {
        output = `Current Account Source: ${acpConfig.accountSource}\nUsage: /ag source <auto|t3|jcode>`;
      } else {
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
        } catch {}
        if (
          hasAgAccountIdentity(before) &&
          hasAgAccountIdentity(after) &&
          !isSameAgAccountState(before, after)
        ) {
          resetAntigravityRuntimeForSwitch(sessionId);
        }
        emitConfigOptionsUpdate(sessionId);
        output = `Account Source set to: ${nextSource} (active: ${after.alias}${after.email ? ` / ${after.email}` : ""})`;
      }
    } else {
      const before = readActiveAgAccount();
      const acpEnv = { ...process.env, JCODE_AG_STATE_PATH: AG_INSTANCE_STATE_PATH };
      try {
        output = execFileSync(process.execPath, [SWITCH_SCRIPT, ...parts], {
          encoding: "utf8",
          timeout: 15000,
          stdio: ["ignore", "pipe", "pipe"],
          env: acpEnv,
        }).trim();
      } catch (err) {
        output = formatExecError(err, "Failed to run /ag");
      }
      const globalAfter =
        readAccountStateFile(AG_ACTIVE_PATH) ||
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
          if (ISOLATED_SOCKET_ENABLED) writeAccountStateFile(AG_INSTANCE_STATE_PATH, globalAfter);
        } catch {}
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
  } else if (isUsage) {
    const usageArg = text.slice(6).trim().toLowerCase();
    const isAll = usageArg === "all" || usageArg === "--all";
    const useCache = usageArg === "cache" || usageArg === "--cache";
    const targetProvider = isAll
      ? "all"
      : resolveUsageTargetProvider(
          useCache ? "" : usageArg,
          getCurrentProviderPrefix(),
          providerRegistry
        );

    const parts: string[] = [];
    if (targetProvider === "all" || targetProvider === "antigravity") {
      try {
        const switchArgs = useCache ? ["limits", "--cache"] : ["limits"];
        const agLimits = execFileSync(process.execPath, [SWITCH_SCRIPT, ...switchArgs], {
          encoding: "utf8",
          timeout: 20000,
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (agLimits) parts.push(agLimits);
      } catch (err) {
        parts.push(formatExecError(err, "Failed to read Antigravity limits"));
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
          .replace(/([█░]+)(\s+)(\d+)%/g, (_m, bar: string, sp: string, pctStr: string) => {
            const leftPct = Math.max(0, Math.min(100, 100 - Number(pctStr)));
            const w = bar.length;
            const filled = Math.round((leftPct / 100) * w);
            return `${"■".repeat(filled)}${"□".repeat(w - filled)}${sp}${String(leftPct).padStart(3)}% left`;
          })
          .replace(/█/g, "□")
          .replace(/░/g, "■");
        const blocks = normalized.split(/\r?\n\r?\n/);

        const providerGroups: Array<{ title: string; blocks: string[] }> = [];
        for (const block of blocks) {
          const lines = block.trim().split(/\r?\n/);
          const isHeading = lines.length >= 2 && /^-+$/.test(lines[1].trim());
          if (isHeading) {
            providerGroups.push({ title: lines[0].trim(), blocks: [block.trim()] });
          } else if (providerGroups.length > 0) {
            providerGroups[providerGroups.length - 1].blocks.push(block.trim());
          }
        }

        if (targetProvider === "all") {
          const other = providerGroups
            .filter((g) => g.title.toLowerCase() !== "antigravity")
            .map((g) => g.blocks.join("\n\n"));
          if (other.length > 0) parts.push(other.join("\n\n"));
        } else {
          const matched = providerGroups.filter((g) =>
            matchesUsageHeading(g.title, targetProvider, providerRegistry)
          );
          if (matched.length > 0) {
            parts.push(matched.map((g) => g.blocks.join("\n\n")).join("\n\n"));
          } else {
            parts.push(
              `No usage section found for provider "${targetProvider}". Run /usage all to view every provider.`
            );
          }
        }
      } catch (err) {
        if (parts.length === 0) {
          parts.push(formatExecError(err, "Failed to run /usage"));
        }
      }
    }
    output = parts.join("\n\n");
  }

  emitChatChunk(sessionId, `${header}\`\`\`\n${output}\n\`\`\``);
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    }) + "\n"
  );
  return true;
}

const extraArgs = process.argv.slice(2);
const childEnv: NodeJS.ProcessEnv = {
  ...jcodeCliEnv,
  JCODE_T3_BRIDGE_STATE_PATH: T3_MCP_BRIDGE_STATE_PATH,
  JCODE_AG_STATE_PATH: AG_INSTANCE_STATE_PATH,
};

function resetAntigravityRuntimeForSwitch(sessionId: string): void {
  if (typeof sessionId === "string" && sessionId) {
    pendingAgRuntimeRespawnSessions.add(sessionId);
    const sessionsDir = path.join(JCODE_DIR, "antigravity-acp-sessions");
    try {
      if (fs.existsSync(sessionsDir)) {
        for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
          const filePath = path.join(sessionsDir, entry.name);
          try {
            const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
              scope?: { appSessionId?: unknown };
            };
            if (parsed?.scope?.appSessionId === sessionId) {
              fs.rmSync(filePath, { force: true });
            }
          } catch {}
        }
      }
    } catch {}
  }
  if (!daemonChild || !daemonChild.pid || daemonChild.killed) return;
  try {
    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${daemonChild.pid}" | Where-Object { $_.Name -in @('agy-shim.exe','agy.exe') } | ForEach-Object { & taskkill.exe /T /F /PID $_.ProcessId 2>$null }`,
        ],
        { stdio: "ignore", timeout: 5000 }
      );
    } else {
      execFileSync(
        "sh",
        [
          "-c",
          `for p in $(pgrep -P ${daemonChild.pid} -f agy 2>/dev/null); do pkill -TERM -P "$p" 2>/dev/null || true; kill -TERM "$p" 2>/dev/null || true; done`,
        ],
        { stdio: "ignore", timeout: 3000 }
      );
    }
  } catch {}
}

let daemonChild: ChildProcess | null = null;
if (ISOLATED_SOCKET_ENABLED && PRIVATE_SOCKET_PATH) {
  daemonChild = spawn(
    JCODE_BIN,
    ["--no-update", "--provider", "auto", "--socket", PRIVATE_SOCKET_PATH, "serve"],
    {
      stdio: ["ignore", "ignore", "ignore"],
      env: childEnv,
    }
  );
  daemonChild.on("error", () => {});
}

let cleanedUp = false;
function cleanupIsolatedResources(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  if (daemonChild && daemonChild.pid && !daemonChild.killed) {
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/T", "/F", "/PID", String(daemonChild.pid)], {
          stdio: "ignore",
          timeout: 3000,
        });
      } else {
        daemonChild.kill("SIGTERM");
      }
    } catch {
      try {
        daemonChild.kill();
      } catch {}
    }
  }
  if (ISOLATED_SOCKET_ENABLED) {
    try {
      if (fs.existsSync(T3_MCP_BRIDGE_STATE_PATH)) fs.unlinkSync(T3_MCP_BRIDGE_STATE_PATH);
    } catch {}
    try {
      if (AG_INSTANCE_STATE_PATH !== AG_ACTIVE_PATH && fs.existsSync(AG_INSTANCE_STATE_PATH)) {
        fs.unlinkSync(AG_INSTANCE_STATE_PATH);
      }
    } catch {}
    try {
      if (PRIVATE_SOCKET_PATH && fs.existsSync(PRIVATE_SOCKET_PATH)) {
        fs.unlinkSync(PRIVATE_SOCKET_PATH);
      }
    } catch {}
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

const planTracker = createPlanTracker();
const tokenTracker = createTokenTracker(TOKENS_CONFIG_PATH);

const rlIn = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rlIn.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const rawMsg = JSON.parse(line) as JsonRpcMessage;
    const parsed = rewritePromptDollarSkills(
      rawMsg,
      knownCommands,
      (sid) => (sid && sessionCwdBySessionId.get(sid)) || currentSessionCwd
    );
    if (handleLocalSlashCommand(parsed)) return;
    if (handleLocalConfigOption(parsed)) return;
    notifyIfAccountSwitchedExternally(parsed);
    const transformed = transformInbound(parsed);

    if (
      transformed &&
      transformed.method === "session/cancel" &&
      typeof transformed.params?.sessionId === "string"
    ) {
      const cancelSid = transformed.params.sessionId;
      for (const [reqId, entry] of inFlightPrompts.entries()) {
        if (entry.sessionId === cancelSid) inFlightPrompts.delete(reqId);
      }
    }

    if (
      transformed &&
      transformed.method === "session/prompt" &&
      transformed.params &&
      transformed.id !== undefined
    ) {
      const sessionId =
        typeof transformed.params.sessionId === "string" ? transformed.params.sessionId : "";
      if (pendingAgRuntimeRespawnSessions.has(sessionId)) {
        inFlightPrompts.set(transformed.id, {
          msg: transformed,
          sessionId,
          retriedAfterSwitch: false,
        });
      }
      tokenTracker.recordPromptStart(transformed.id, sessionId);
    }

    child.stdin?.write(JSON.stringify(transformed) + "\n");
  } catch {
    child.stdin?.write(line + "\n");
  }
});

rlIn.on("close", () => {
  child.stdin?.end();
  setTimeout(() => {
    if (!child.killed) child.kill();
  }, 500).unref();
});

const rlOut = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
rlOut.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const parsed = JSON.parse(line) as JsonRpcMessage;
    if (parsed && parsed.id !== undefined && suppressedInternalIds.has(parsed.id)) {
      suppressedInternalIds.delete(parsed.id);
      return;
    }
    if (parsed && parsed.id !== undefined && pendingReasoningEffortReqs.has(parsed.id)) {
      const pending = pendingReasoningEffortReqs.get(parsed.id);
      pendingReasoningEffortReqs.delete(parsed.id);
      if (parsed.error && pending) {
        if (pending.prevEffort) currentEffort = pending.prevEffort;
        if (isUnsupportedReasoningEffortError(parsed.error)) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { configOptions: buildFallbackConfigOptions() },
            }) + "\n"
          );
          return;
        }
      }
    }
    if (parsed && parsed.id !== undefined && inFlightPrompts.has(parsed.id)) {
      const entry = inFlightPrompts.get(parsed.id)!;
      if (
        parsed.error &&
        pendingAgRuntimeRespawnSessions.has(entry.sessionId) &&
        !entry.retriedAfterSwitch &&
        isAntigravityBrokenPipeError(parsed.error)
      ) {
        pendingAgRuntimeRespawnSessions.delete(entry.sessionId);
        entry.retriedAfterSwitch = true;
        child.stdin?.write(JSON.stringify(entry.msg) + "\n");
        return;
      }
      pendingAgRuntimeRespawnSessions.delete(entry.sessionId);
      inFlightPrompts.delete(parsed.id);
    }
    if (parsed && parsed.id !== undefined) {
      tokenTracker.handlePromptCompletion(parsed, emitChatChunk);
    }
    const transformed = transformOutbound(parsed);
    const { msg: outMsg, extras } = tokenTracker.applyToolInlineTokens(transformed);
    process.stdout.write(JSON.stringify(outMsg) + "\n");
    if (Array.isArray(extras)) {
      for (const extraMsg of extras) process.stdout.write(JSON.stringify(extraMsg) + "\n");
    }
    planTracker.maybeEmitPlanUpdate(transformed, (payload) => {
      process.stdout.write(JSON.stringify(payload) + "\n");
    });
  } catch {
    process.stdout.write(line + "\n");
  }
});

child.on("error", (err) => {
  process.stderr.write(`[jcode-t3code-acp] spawn error: ${err.message}\n`);
  cleanupIsolatedResources();
  process.exit(1);
});

child.on("exit", (code, signal) => {
  cleanupIsolatedResources();
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
    cleanupIsolatedResources();
  });
}

process.on("exit", () => {
  cleanupIsolatedResources();
});
