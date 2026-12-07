import { execFileSync } from "node:child_process";
import type { AcpConfig } from "./config.js";

export interface JcodeProviderInfo {
  id: string;
  displayName: string;
  authKind: string;
  aliases: string[];
}

export interface ProviderRegistry {
  providers: JcodeProviderInfo[];
  byId: Map<string, JcodeProviderInfo>;
  byDisplayNameLower: Map<string, JcodeProviderInfo>;
  byNormalizedKey: Map<string, JcodeProviderInfo>;
}

export const PROVIDER_SHORT_LABELS: Record<string, string> = {
  antigravity: "AG",
  openai: "OAI",
  "openai-api": "OAI API",
  copilot: "Copilot",
  "opencode-go": "OC Go",
  opencode: "OC Zen",
  claude: "Claude",
  "anthropic-api": "Anthropic",
  gemini: "Gemini",
  "gemini-api": "Gemini API",
  openrouter: "OR",
  zai: "Z.AI",
  kimi: "Kimi",
  deepseek: "DeepSeek",
  xai: "xAI",
  "grok-build": "Grok",
  mistral: "Mistral",
  groq: "Groq",
  minimax: "MiniMax",
  "xiaomi-mimo": "MiMo",
  "meta-muse": "Muse",
  "muse-subscription": "Muse",
  "alibaba-coding-plan": "Alibaba",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  jcode: "J-Code",
  "openai-compatible": "Custom",
  azure: "Azure",
  bedrock: "Bedrock",
  cursor: "Cursor",
  fireworks: "Fireworks",
  togetherai: "Together",
  deepinfra: "DeepInfra",
  perplexity: "Perplexity",
  cerebras: "Cerebras",
  chutes: "Chutes",
  huggingface: "HF",
  moonshotai: "Moonshot",
  "nvidia-nim": "NIM",
  novita: "Novita",
  nebius: "Nebius",
  venice: "Venice",
  conifer: "Conifer",
  baseten: "Baseten",
  scaleway: "Scaleway",
};

export const DEFAULT_PROVIDER_ORDER = [
  "antigravity",
  "openai",
  "copilot",
  "opencode-go",
  "claude",
  "gemini",
  "openrouter",
  "zai",
  "kimi",
  "deepseek",
  "xai",
  "opencode",
  "jcode",
];

// Built-in fallback metadata for providers that `jcode provider list --json` may omit (e.g. local/secondary APIs)
const SEED_PROVIDERS: JcodeProviderInfo[] = [
  {
    id: "antigravity",
    displayName: "Antigravity",
    authKind: "OAuth",
    aliases: ["google (antigravity)", "ag"],
  },
  {
    id: "claude",
    displayName: "Anthropic",
    authKind: "OAuth",
    aliases: ["anthropic/claude", "anthropic"],
  },
  { id: "openai", displayName: "OpenAI", authKind: "OAuth", aliases: ["chatgpt", "gpt"] },
  { id: "openai-api", displayName: "OpenAI API", authKind: "API key", aliases: [] },
  { id: "anthropic-api", displayName: "Anthropic API", authKind: "API key", aliases: [] },
  {
    id: "copilot",
    displayName: "Copilot",
    authKind: "device code",
    aliases: ["github copilot", "github"],
  },
  {
    id: "opencode-go",
    displayName: "OpenCode Go",
    authKind: "API key",
    aliases: ["opencodego", "oc-go"],
  },
  {
    id: "opencode",
    displayName: "OpenCode Zen",
    authKind: "API key",
    aliases: ["opencode-zen", "zen"],
  },
  {
    id: "gemini",
    displayName: "Gemini",
    authKind: "OAuth",
    aliases: ["gemini code assist (cloud)", "google gemini"],
  },
  { id: "gemini-api", displayName: "Gemini API", authKind: "API key", aliases: [] },
  { id: "openrouter", displayName: "OpenRouter", authKind: "API key", aliases: ["or"] },
  {
    id: "zai",
    displayName: "Z.AI",
    authKind: "API key",
    aliases: ["z.ai", "z-ai", "zai-coding", "zhipu"],
  },
  {
    id: "kimi",
    displayName: "Kimi Code",
    authKind: "API key",
    aliases: ["kimi-code", "kimi-coding", "moonshot"],
  },
  { id: "deepseek", displayName: "DeepSeek", authKind: "API key", aliases: [] },
  { id: "xai", displayName: "xAI", authKind: "API key", aliases: ["x.ai", "x-ai", "grok"] },
  { id: "grok-build", displayName: "Grok Build", authKind: "CLI", aliases: [] },
  { id: "mistral", displayName: "Mistral", authKind: "API key", aliases: ["mistralai"] },
  { id: "groq", displayName: "Groq", authKind: "API key", aliases: [] },
  { id: "minimax", displayName: "MiniMax", authKind: "API key", aliases: [] },
  { id: "xiaomi-mimo", displayName: "Xiaomi MiMo", authKind: "API key", aliases: ["mimo"] },
  { id: "meta-muse", displayName: "Meta Muse", authKind: "API key", aliases: ["muse"] },
  {
    id: "muse-subscription",
    displayName: "Muse Subscription",
    authKind: "device code",
    aliases: [],
  },
  {
    id: "alibaba-coding-plan",
    displayName: "Alibaba Cloud Coding Plan",
    authKind: "API key",
    aliases: ["alibaba", "bailian"],
  },
  { id: "ollama", displayName: "Ollama", authKind: "local endpoint", aliases: [] },
  { id: "lmstudio", displayName: "LM Studio", authKind: "local endpoint", aliases: ["lm-studio"] },
  {
    id: "jcode",
    displayName: "Jcode Subscription",
    authKind: "API key",
    aliases: ["subscription", "jcode-subscription"],
  },
  {
    id: "openai-compatible",
    displayName: "OpenAI-compatible",
    authKind: "API key",
    aliases: ["custom", "compat"],
  },
  {
    id: "azure",
    displayName: "Azure OpenAI",
    authKind: "API key / CLI",
    aliases: ["aoai", "azure-openai"],
  },
  { id: "bedrock", displayName: "Amazon Bedrock", authKind: "AWS", aliases: ["aws-bedrock"] },
  { id: "cursor", displayName: "Cursor", authKind: "CLI", aliases: [] },
  { id: "fireworks", displayName: "Fireworks AI", authKind: "API key", aliases: ["fireworks-ai"] },
  {
    id: "togetherai",
    displayName: "Together AI",
    authKind: "API key",
    aliases: ["together", "together-ai"],
  },
  { id: "deepinfra", displayName: "Deep Infra", authKind: "API key", aliases: ["deep-infra"] },
  { id: "perplexity", displayName: "Perplexity", authKind: "API key", aliases: ["pplx"] },
  { id: "cerebras", displayName: "Cerebras", authKind: "API key", aliases: [] },
  { id: "chutes", displayName: "Chutes", authKind: "API key", aliases: [] },
  {
    id: "huggingface",
    displayName: "Hugging Face",
    authKind: "API key",
    aliases: ["hugging-face", "hf"],
  },
  { id: "moonshotai", displayName: "Moonshot AI", authKind: "API key", aliases: ["moonshot-ai"] },
  { id: "nvidia-nim", displayName: "NVIDIA NIM", authKind: "API key", aliases: ["nim"] },
  { id: "novita", displayName: "Novita AI", authKind: "API key", aliases: ["novita-ai"] },
  { id: "nebius", displayName: "Nebius", authKind: "API key", aliases: [] },
  { id: "venice", displayName: "Venice", authKind: "API key", aliases: [] },
  { id: "conifer", displayName: "Conifer", authKind: "API key", aliases: ["conifer-api"] },
];

function normalizeProviderKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function loadJcodeProviders(
  jcodeBin: string,
  env: NodeJS.ProcessEnv = process.env
): JcodeProviderInfo[] {
  try {
    const out = execFileSync(jcodeBin, ["provider", "list", "--json", "--no-update"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    const parsed = JSON.parse(out) as {
      providers?: Array<{
        id?: unknown;
        display_name?: unknown;
        auth_kind?: unknown;
        aliases?: unknown;
      }>;
    };
    if (!Array.isArray(parsed?.providers)) return [];
    const list: JcodeProviderInfo[] = [];
    for (const p of parsed.providers) {
      if (!p || typeof p.id !== "string" || !p.id.trim()) continue;
      const id = p.id.trim().toLowerCase();
      if (id === "auto") continue;
      list.push({
        id,
        displayName:
          typeof p.display_name === "string" && p.display_name.trim() ? p.display_name.trim() : id,
        authKind: typeof p.auth_kind === "string" ? p.auth_kind.trim() : "",
        aliases: Array.isArray(p.aliases)
          ? p.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          : [],
      });
    }
    return list;
  } catch {
    return [];
  }
}

export function buildProviderRegistry(liveProviders: JcodeProviderInfo[] = []): ProviderRegistry {
  const merged = new Map<string, JcodeProviderInfo>();

  for (const seed of SEED_PROVIDERS) {
    merged.set(seed.id, {
      id: seed.id,
      displayName: seed.displayName,
      authKind: seed.authKind,
      aliases: [...seed.aliases],
    });
  }

  for (const live of liveProviders) {
    const id = live.id.trim().toLowerCase();
    if (!id || id === "auto") continue;
    const prev = merged.get(id);
    const aliasSet = new Set<string>([
      ...(prev?.aliases || []),
      ...live.aliases.map((a) => a.toLowerCase()),
      ...(prev?.displayName ? [prev.displayName.toLowerCase()] : []),
    ]);
    merged.set(id, {
      id,
      displayName: live.displayName || prev?.displayName || id,
      authKind: live.authKind || prev?.authKind || "",
      aliases: [...aliasSet],
    });
  }

  const byId = new Map<string, JcodeProviderInfo>();
  const byDisplayNameLower = new Map<string, JcodeProviderInfo>();
  const byNormalizedKey = new Map<string, JcodeProviderInfo>();

  for (const info of merged.values()) {
    byId.set(info.id, info);
    byDisplayNameLower.set(info.displayName.toLowerCase(), info);
    byNormalizedKey.set(normalizeProviderKey(info.id), info);
    byNormalizedKey.set(normalizeProviderKey(info.displayName), info);
    for (const alias of info.aliases) {
      const lower = alias.toLowerCase();
      if (!byDisplayNameLower.has(lower)) byDisplayNameLower.set(lower, info);
      const norm = normalizeProviderKey(alias);
      if (norm && !byNormalizedKey.has(norm)) byNormalizedKey.set(norm, info);
    }
  }

  return {
    providers: [...merged.values()],
    byId,
    byDisplayNameLower,
    byNormalizedKey,
  };
}

export function resolveProviderId(providerName: string, registry: ProviderRegistry): string {
  const trimmed = String(providerName || "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();

  const byId = registry.byId.get(lower);
  if (byId) return byId.id;

  const byDisplay = registry.byDisplayNameLower.get(lower);
  if (byDisplay) return byDisplay.id;

  const norm = normalizeProviderKey(trimmed);
  const byNorm = norm ? registry.byNormalizedKey.get(norm) : undefined;
  if (byNorm) return byNorm.id;

  return lower.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function getProviderShortLabel(providerId: string, fallbackDisplayName?: string): string {
  const id = providerId.trim().toLowerCase();
  if (PROVIDER_SHORT_LABELS[id]) return PROVIDER_SHORT_LABELS[id];
  if (fallbackDisplayName && fallbackDisplayName.trim()) {
    return fallbackDisplayName.trim();
  }
  return providerId;
}

export const PROVIDER_MENU_LABELS: Record<string, string> = {
  antigravity: "Antigravity",
  openai: "OpenAI",
  "openai-api": "OpenAI API",
  copilot: "GitHub Copilot",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode Zen",
  claude: "Anthropic",
  "anthropic-api": "Anthropic API",
  gemini: "Gemini",
  "gemini-api": "Gemini API",
  openrouter: "OpenRouter",
  zai: "Z.AI",
  kimi: "Kimi Code",
  deepseek: "DeepSeek",
  xai: "xAI",
  "grok-build": "Grok Build",
  mistral: "Mistral",
  groq: "Groq",
  minimax: "MiniMax",
  "xiaomi-mimo": "Xiaomi MiMo",
  "meta-muse": "Meta Muse",
  "muse-subscription": "Muse",
  "alibaba-coding-plan": "Alibaba Coding Plan",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  jcode: "J-Code",
  "openai-compatible": "OpenAI-Compatible",
  azure: "Azure OpenAI",
  bedrock: "Amazon Bedrock",
  cursor: "Cursor",
  fireworks: "Fireworks AI",
  togetherai: "Together AI",
  deepinfra: "Deep Infra",
  perplexity: "Perplexity",
  cerebras: "Cerebras",
  chutes: "Chutes",
  huggingface: "Hugging Face",
  moonshotai: "Moonshot AI",
  "nvidia-nim": "NVIDIA NIM",
  novita: "Novita AI",
  nebius: "Nebius",
  venice: "Venice",
  conifer: "Conifer",
};

export function getProviderMenuLabel(
  providerId: string,
  registry?: ProviderRegistry,
  fallbackDisplayName?: string
): string {
  const id = providerId.trim().toLowerCase();
  if (PROVIDER_MENU_LABELS[id]) return PROVIDER_MENU_LABELS[id];
  const regName = registry?.byId.get(id)?.displayName;
  if (regName && regName.trim()) return regName.trim();
  if (fallbackDisplayName && fallbackDisplayName.trim()) return fallbackDisplayName.trim();
  return providerId;
}

export function filterAndOrderProviders(providerIds: string[], config: AcpConfig): string[] {
  const unique = Array.from(
    new Set(providerIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
  );
  const enabledSet = new Set(config.enabledProviders.map((id) => id.toLowerCase()));
  const disabledSet = new Set(config.disabledProviders.map((id) => id.toLowerCase()));

  const filtered = unique.filter((id) => {
    if (enabledSet.size > 0 && !enabledSet.has(id)) return false;
    if (disabledSet.has(id)) return false;
    return true;
  });

  const order = [...config.providerOrder, ...DEFAULT_PROVIDER_ORDER];
  const orderRank = new Map<string, number>();
  order.forEach((id, idx) => {
    const key = id.toLowerCase();
    if (!orderRank.has(key)) orderRank.set(key, idx);
  });

  return filtered.sort((a, b) => {
    const ra = orderRank.get(a) ?? Number.MAX_SAFE_INTEGER;
    const rb = orderRank.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

export function resolveUsageTargetProvider(
  arg: string,
  currentProviderId: string,
  registry: ProviderRegistry
): string {
  const trimmed = String(arg || "")
    .trim()
    .toLowerCase();
  if (!trimmed) return currentProviderId;
  if (trimmed === "all" || trimmed === "--all") return "all";
  if (trimmed === "oc") return "opencode-go";
  return resolveProviderId(trimmed, registry) || currentProviderId;
}

export function matchesUsageHeading(
  headingTitle: string,
  targetProviderId: string,
  registry: ProviderRegistry
): boolean {
  const titleLower = String(headingTitle || "")
    .trim()
    .toLowerCase();
  const targetLower = String(targetProviderId || "")
    .trim()
    .toLowerCase();
  if (!titleLower || !targetLower) return false;

  if (titleLower === targetLower) return true;
  const info = registry.byId.get(targetLower);
  const candidates = new Set<string>([
    targetLower,
    targetLower.replace(/-/g, " "),
    ...(info ? [info.displayName.toLowerCase(), ...info.aliases.map((a) => a.toLowerCase())] : []),
  ]);

  for (const cand of candidates) {
    if (!cand) continue;
    if (titleLower === cand) return true;
    if (cand.length >= 3 && titleLower.includes(cand)) return true;
  }

  const titleNorm = normalizeProviderKey(titleLower);
  const targetNorm = normalizeProviderKey(targetLower);
  if (titleNorm && targetNorm && (titleNorm === targetNorm || titleNorm.includes(targetNorm))) {
    return true;
  }

  return false;
}
