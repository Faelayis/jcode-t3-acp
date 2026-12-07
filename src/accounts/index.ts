import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AccountSource } from "../core/config.js";
import { HOME_DIR, JCODE_DIR, T3_DIR } from "../core/paths.js";

export interface AntigravityUsageWindow {
  id: string;
  label?: string;
  usedPercent: number;
  resetsAt?: string;
}

export interface AntigravityUsageLimits {
  checkedAt?: string;
  live?: boolean;
  windows: AntigravityUsageWindow[];
}

export interface AntigravityAccountOption {
  value: string;
  mode: "t3" | "jcode";
  name: string;
  description: string;
  alias: string;
  label: string;
  email: string;
  hash: string;
  instanceId: string;
  tokenPath: string;
  expiresAt: number;
  projectId: string;
  accessToken: string;
  refreshToken: string;
}

export interface ActiveAccountState {
  mode: "t3" | "jcode";
  hash: string;
  alias: string;
  email: string;
  updatedAt?: number;
}

export interface T3AntigravityCacheMeta {
  instanceId: string;
  displayName: string;
  usageLimits: AntigravityUsageLimits | null;
}

export function sha256Hex(str: string): string {
  return crypto.createHash("sha256").update(str).digest("hex");
}

export function getT3AcpModelOptionsCachePath(
  t3Dir: string = T3_DIR,
  instanceId: string = "jcode"
): string {
  const hash = sha256Hex(JSON.stringify(instanceId));
  return path.join(t3Dir, "caches", `acp-model-options-${hash}.json`);
}

export function loadT3AntigravityCacheMeta(
  t3Dir: string = T3_DIR
): Map<string, T3AntigravityCacheMeta> {
  const byHash = new Map<string, T3AntigravityCacheMeta>();

  const settingsPath = path.join(t3Dir, "userdata", "settings.json");
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        providerInstances?: Record<string, { driver?: unknown; displayName?: unknown }>;
      };
      const instances = parsed?.providerInstances;
      if (instances && typeof instances === "object") {
        for (const [instanceId, cfg] of Object.entries(instances)) {
          if (!cfg || cfg.driver !== "antigravity") continue;
          const hash = sha256Hex(instanceId);
          const displayName =
            typeof cfg.displayName === "string" && cfg.displayName.trim()
              ? cfg.displayName.trim()
              : instanceId;
          byHash.set(hash, {
            instanceId,
            displayName,
            usageLimits: null,
          });
        }
      }
    }
  } catch {
    // Ignore settings parse errors
  }

  const cachesDir = path.join(t3Dir, "caches");
  try {
    if (fs.existsSync(cachesDir)) {
      for (const name of fs.readdirSync(cachesDir)) {
        if (!name.startsWith("antigravity") || !name.endsWith(".json")) continue;
        try {
          const data = JSON.parse(fs.readFileSync(path.join(cachesDir, name), "utf8")) as {
            driver?: unknown;
            instanceId?: unknown;
            providerInstanceId?: unknown;
            displayName?: unknown;
            usageLimits?: AntigravityUsageLimits;
          };
          if (data.driver !== "antigravity") continue;
          const instanceId =
            (typeof data.instanceId === "string" && data.instanceId) ||
            (typeof data.providerInstanceId === "string" && data.providerInstanceId) ||
            name.replace(/\.json$/, "");
          const hash = sha256Hex(instanceId);
          const prev = byHash.get(hash);
          const displayName =
            typeof data.displayName === "string" && data.displayName.trim()
              ? data.displayName.trim()
              : prev?.displayName || instanceId;
          const usageLimits =
            data.usageLimits && Array.isArray(data.usageLimits.windows)
              ? data.usageLimits
              : (prev?.usageLimits ?? null);
          byHash.set(hash, {
            instanceId,
            displayName,
            usageLimits,
          });
        } catch {
          // Ignore invalid cache file
        }
      }
    }
  } catch {
    // Ignore unreadable cache dir
  }

  return byHash;
}

export function deriveAlias(displayName: string | undefined, email: string): string {
  if (typeof displayName === "string" && displayName.trim()) {
    const paren = displayName.match(/\(([^)]+)\)/);
    if (paren && paren[1].trim()) {
      return paren[1]
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-");
    }
  }
  const local = (email || "").split("@")[0]?.trim().toLowerCase();
  return local || "account";
}

function parseExpiryMs(tok: { expiry?: unknown; expires_in?: unknown }): number {
  if (typeof tok.expiry === "string") {
    const parsed = Date.parse(tok.expiry);
    if (Number.isFinite(parsed)) return parsed;
  } else if (typeof tok.expiry === "number" && Number.isFinite(tok.expiry)) {
    return tok.expiry;
  }
  const expiresIn =
    typeof tok.expires_in === "number" && Number.isFinite(tok.expires_in) ? tok.expires_in : 3600;
  return Date.now() + expiresIn * 1000;
}

export function discoverT3AntigravityAccounts(t3Dir: string = T3_DIR): AntigravityAccountOption[] {
  const agDir = path.join(t3Dir, "userdata", "providers", "antigravity");
  if (!fs.existsSync(agDir)) return [];

  const cacheByHash = loadT3AntigravityCacheMeta(t3Dir);
  const accounts: AntigravityAccountOption[] = [];

  for (const entry of fs.readdirSync(agDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tokenPath = path.join(agDir, entry.name, "antigravity-acp", "antigravity-oauth-token");
    if (!fs.existsSync(tokenPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as {
        id_token_email?: unknown;
        token?: {
          access_token?: unknown;
          refresh_token?: unknown;
          expiry?: unknown;
          expires_in?: unknown;
        };
      };
      const email = typeof raw.id_token_email === "string" ? raw.id_token_email.trim() : "";
      const tok = raw.token;
      const accessToken = typeof tok?.access_token === "string" ? tok.access_token : "";
      const refreshToken = typeof tok?.refresh_token === "string" ? tok.refresh_token : "";
      if (!email) continue;

      let projectId = "aicode-consumers";
      const acpTokenPath = path.join(agDir, entry.name, "antigravity-acp", "acp_token.json");
      if (fs.existsSync(acpTokenPath)) {
        try {
          const acp = JSON.parse(fs.readFileSync(acpTokenPath, "utf8")) as { project_id?: unknown };
          if (typeof acp.project_id === "string" && acp.project_id.trim()) {
            projectId = acp.project_id.trim();
          }
        } catch {
          // Ignore malformed acp_token.json
        }
      }

      const expiresAt = parseExpiryMs(tok || {});
      const cacheMeta = cacheByHash.get(entry.name);
      const label = cacheMeta?.displayName || email;
      const alias = deriveAlias(cacheMeta?.displayName, email);

      accounts.push({
        value: `t3:${entry.name}`,
        mode: "t3",
        name: label,
        description: `${email} · T3 Code`,
        alias,
        label,
        email,
        hash: entry.name,
        instanceId: cacheMeta?.instanceId || entry.name,
        tokenPath,
        expiresAt,
        projectId,
        accessToken,
        refreshToken,
      });
    } catch {
      // Ignore malformed token file
    }
  }

  accounts.sort((a, b) => a.instanceId.localeCompare(b.instanceId, undefined, { numeric: true }));
  return accounts;
}

interface NativeTokenInfo {
  email: string;
  tokenPath: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  projectId: string;
  fromStandaloneAgy: boolean;
}

function readNativeAntigravityTokenInfo(
  homeDir: string = HOME_DIR,
  jcodeDir: string = JCODE_DIR
): NativeTokenInfo | null {
  const standalonePath = path.join(
    homeDir,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token"
  );
  if (fs.existsSync(standalonePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(standalonePath, "utf8")) as {
        id_token_email?: unknown;
        token?: {
          access_token?: unknown;
          refresh_token?: unknown;
          expiry?: unknown;
          expires_in?: unknown;
        };
      };
      const email = typeof raw.id_token_email === "string" ? raw.id_token_email.trim() : "";
      if (email) {
        return {
          email,
          tokenPath: standalonePath,
          accessToken: typeof raw.token?.access_token === "string" ? raw.token.access_token : "",
          refreshToken: typeof raw.token?.refresh_token === "string" ? raw.token.refresh_token : "",
          expiresAt: parseExpiryMs(raw.token || {}),
          projectId: "aicode-consumers",
          fromStandaloneAgy: true,
        };
      }
    } catch {
      // Fall through to jcode oauth
    }
  }

  const jcodeOauthPath = path.join(jcodeDir, "antigravity_oauth.json");
  if (fs.existsSync(jcodeOauthPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(jcodeOauthPath, "utf8")) as {
        email?: unknown;
        access_token?: unknown;
        refresh_token?: unknown;
        expires_at?: unknown;
        project_id?: unknown;
      };
      const email = typeof raw.email === "string" ? raw.email.trim() : "";
      if (email) {
        return {
          email,
          tokenPath: jcodeOauthPath,
          accessToken: typeof raw.access_token === "string" ? raw.access_token : "",
          refreshToken: typeof raw.refresh_token === "string" ? raw.refresh_token : "",
          expiresAt:
            typeof raw.expires_at === "number" && Number.isFinite(raw.expires_at)
              ? raw.expires_at
              : Date.now() + 3600 * 1000,
          projectId:
            typeof raw.project_id === "string" && raw.project_id.trim()
              ? raw.project_id.trim()
              : "aicode-consumers",
          fromStandaloneAgy: false,
        };
      }
    } catch {
      // Ignore malformed oauth file
    }
  }

  return null;
}

export function discoverNativeJcodeAntigravityAccount(
  options: {
    homeDir?: string;
    jcodeDir?: string;
    t3Accounts?: AntigravityAccountOption[];
    includePlaceholder?: boolean;
  } = {}
): AntigravityAccountOption | null {
  const homeDir = options.homeDir ?? HOME_DIR;
  const jcodeDir = options.jcodeDir ?? JCODE_DIR;
  const t3Accounts = options.t3Accounts ?? [];
  const info = readNativeAntigravityTokenInfo(homeDir, jcodeDir);

  if (info) {
    // When antigravity_oauth.json holds a token previously synced from T3 Code, avoid listing a duplicate entry in auto mode
    const matchesT3Email = t3Accounts.some(
      (acc) => acc.email && acc.email.toLowerCase() === info.email.toLowerCase()
    );
    if (!options.includePlaceholder && !info.fromStandaloneAgy && matchesT3Email) {
      return null;
    }

    const shortEmail = info.email.split("@")[0] || info.email;
    const label = `J-Code Native (${shortEmail})`;
    return {
      value: "jcode",
      mode: "jcode",
      name: label,
      description: `${info.email} · J-Code / agy`,
      alias: "jcode",
      label,
      email: info.email,
      hash: "",
      instanceId: "jcode-native",
      tokenPath: info.tokenPath,
      expiresAt: info.expiresAt,
      projectId: info.projectId,
      accessToken: info.accessToken,
      refreshToken: info.refreshToken,
    };
  }

  if (!options.includePlaceholder) return null;

  return {
    value: "jcode",
    mode: "jcode",
    name: "J-Code Native",
    description: "Use J-Code / standalone agy login",
    alias: "jcode",
    label: "J-Code Native",
    email: "",
    hash: "",
    instanceId: "jcode-native",
    tokenPath: path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    expiresAt: 0,
    projectId: "aicode-consumers",
    accessToken: "",
    refreshToken: "",
  };
}

export function listSelectableAntigravityAccounts(
  source: AccountSource,
  opts: { t3Dir?: string; jcodeDir?: string; homeDir?: string } = {}
): AntigravityAccountOption[] {
  const t3Dir = opts.t3Dir ?? T3_DIR;
  const jcodeDir = opts.jcodeDir ?? JCODE_DIR;
  const homeDir = opts.homeDir ?? HOME_DIR;

  if (source === "jcode") {
    const native = discoverNativeJcodeAntigravityAccount({
      homeDir,
      jcodeDir,
      includePlaceholder: true,
    });
    return native ? [native] : [];
  }

  const t3Accounts = discoverT3AntigravityAccounts(t3Dir);
  if (source === "t3") {
    return t3Accounts;
  }

  // source === "auto"
  const native = discoverNativeJcodeAntigravityAccount({
    homeDir,
    jcodeDir,
    t3Accounts,
    includePlaceholder: t3Accounts.length === 0,
  });
  return native ? [...t3Accounts, native] : t3Accounts;
}

export function readAccountStateFile(filePath: string): ActiveAccountState | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      mode?: unknown;
      hash?: unknown;
      alias?: unknown;
      email?: unknown;
      updatedAt?: unknown;
    };
    const mode = raw.mode === "jcode" ? "jcode" : "t3";
    const hash = typeof raw.hash === "string" ? raw.hash.trim() : "";
    const email = typeof raw.email === "string" ? raw.email.trim() : "";
    const alias =
      typeof raw.alias === "string" ? raw.alias.trim() : mode === "jcode" ? "jcode" : "";
    if (mode === "t3" && !hash && !email) return null;
    return {
      mode,
      hash,
      alias: alias || (email ? email.split("@")[0] || "unknown" : mode),
      email,
      ...(typeof raw.updatedAt === "number" ? { updatedAt: raw.updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function writeAccountStateFile(filePath: string, state: ActiveAccountState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: ActiveAccountState = {
    mode: state.mode,
    hash: state.hash || "",
    alias: state.alias || (state.mode === "jcode" ? "jcode" : "unknown"),
    email: state.email || "",
    updatedAt: state.updatedAt ?? Date.now(),
  };
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, filePath);
}

export function findT3ProfileDirByHash(hash: string, t3Dir: string = T3_DIR): string | null {
  const trimmed = hash.trim();
  if (!trimmed) return null;
  const dir = path.join(t3Dir, "userdata", "providers", "antigravity", trimmed);
  const tokPath = path.join(dir, "antigravity-acp", "antigravity-oauth-token");
  return fs.existsSync(tokPath) ? dir : null;
}

export function findT3HashByEmail(email: string, t3Dir: string = T3_DIR): string | null {
  const target = email.trim().toLowerCase();
  if (!target) return null;
  const agDir = path.join(t3Dir, "userdata", "providers", "antigravity");
  if (!fs.existsSync(agDir)) return null;
  for (const entry of fs.readdirSync(agDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tokPath = path.join(agDir, entry.name, "antigravity-acp", "antigravity-oauth-token");
    if (!fs.existsSync(tokPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(tokPath, "utf8")) as { id_token_email?: unknown };
      if (
        typeof raw.id_token_email === "string" &&
        raw.id_token_email.trim().toLowerCase() === target
      ) {
        return entry.name;
      }
    } catch {
      // Ignore malformed token file
    }
  }
  return null;
}

export function resolveActiveAntigravityAccount(params: {
  source: AccountSource;
  instanceStatePath?: string;
  jcodeDir?: string;
  t3Dir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): ActiveAccountState {
  const jcodeDir = params.jcodeDir ?? JCODE_DIR;
  const t3Dir = params.t3Dir ?? T3_DIR;
  const homeDir = params.homeDir ?? HOME_DIR;
  const env = params.env ?? process.env;
  const options = listSelectableAntigravityAccounts(params.source, { t3Dir, jcodeDir, homeDir });

  // 1. Explicit env override
  const envHash = (env.JCODE_AG_PROFILE_HASH || "").trim();
  if (envHash && params.source !== "jcode") {
    const matched = options.find((o) => o.mode === "t3" && o.hash === envHash);
    if (matched) {
      return { mode: "t3", hash: matched.hash, alias: matched.alias, email: matched.email };
    }
    if (findT3ProfileDirByHash(envHash, t3Dir)) {
      return { mode: "t3", hash: envHash, alias: envHash.slice(0, 8), email: "" };
    }
  }

  // 2. Per-thread state file
  if (params.instanceStatePath) {
    const inst = readAccountStateFile(params.instanceStatePath);
    if (inst) {
      if (inst.mode === "jcode" && params.source !== "t3") return inst;
      if (inst.mode === "t3" && params.source !== "jcode") return inst;
    }
  }

  // 3. Forced jcode mode
  if (params.source === "jcode") {
    const native = options.find((o) => o.mode === "jcode");
    return {
      mode: "jcode",
      hash: "",
      alias: native?.alias || "jcode",
      email: native?.email || "",
    };
  }

  // 4. Global ag-active.json
  const activeGlobal = readAccountStateFile(path.join(jcodeDir, "ag-active.json"));
  if (activeGlobal) {
    if (activeGlobal.mode === "jcode" && params.source !== "t3") {
      return activeGlobal;
    }
    if (activeGlobal.mode === "t3") {
      const matched = options.find(
        (o) =>
          o.mode === "t3" &&
          ((activeGlobal.hash && o.hash === activeGlobal.hash) ||
            (activeGlobal.email && o.email.toLowerCase() === activeGlobal.email.toLowerCase()))
      );
      if (matched) {
        return { mode: "t3", hash: matched.hash, alias: matched.alias, email: matched.email };
      }
      return activeGlobal;
    }
  }

  // 5. Fallback to ~/.jcode/antigravity_oauth.json matching T3 account
  const oauthPath = path.join(jcodeDir, "antigravity_oauth.json");
  if (fs.existsSync(oauthPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(oauthPath, "utf8")) as { email?: unknown };
      const email = typeof parsed.email === "string" ? parsed.email.trim() : "";
      if (email) {
        const matched = options.find(
          (o) => o.email && o.email.toLowerCase() === email.toLowerCase()
        );
        if (matched) {
          return {
            mode: matched.mode,
            hash: matched.hash,
            alias: matched.alias,
            email: matched.email,
          };
        }
      }
    } catch {
      // Ignore invalid oauth json
    }
  }

  // 6. First available option
  if (options.length > 0) {
    const first = options[0];
    return {
      mode: first.mode,
      hash: first.hash,
      alias: first.alias,
      email: first.email,
    };
  }

  return { mode: "t3", hash: "", alias: "none", email: "" };
}

export function findAccountChoiceValue(
  active: ActiveAccountState | null | undefined,
  options: AntigravityAccountOption[]
): string {
  if (options.length === 0) return "";
  if (active) {
    if (active.mode === "jcode") {
      const match = options.find((o) => o.mode === "jcode");
      if (match) return match.value;
    }
    if (active.hash) {
      const byHash = options.find((o) => o.mode === "t3" && o.hash === active.hash);
      if (byHash) return byHash.value;
    }
    if (active.email) {
      const lower = active.email.toLowerCase();
      const byEmail = options.find((o) => o.email && o.email.toLowerCase() === lower);
      if (byEmail) return byEmail.value;
    }
  }
  return options[0].value;
}
