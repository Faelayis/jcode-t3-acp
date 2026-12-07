import fs from "node:fs";
import path from "node:path";
import {
  listSelectableAntigravityAccounts,
  resolveActiveAntigravityAccount,
} from "../accounts/index.js";
import { readAcpConfig } from "../core/config.js";
import { loadModelsDevCache } from "../core/model-names.js";
import {
  AGY_BIN,
  AGY_SHIM_PATH,
  HOME_DIR,
  JCODE_BIN,
  JCODE_DIR,
  T3_DIR,
  getPackageVersion,
  isWindowsBatchShim,
  resolveCommandOnPath,
  resolvePreferredRuntime,
} from "../core/paths.js";

function readT3ConfiguredCommand(t3SettingsPath: string): string {
  try {
    if (!fs.existsSync(t3SettingsPath)) return "(settings.json missing)";
    const parsed = JSON.parse(fs.readFileSync(t3SettingsPath, "utf8")) as {
      providerInstances?: {
        jcode?: {
          config?: {
            commandPath?: unknown;
            commandArgs?: unknown;
          };
        };
      };
    };
    const cfg = parsed?.providerInstances?.jcode?.config;
    if (!cfg || typeof cfg.commandPath !== "string" || !cfg.commandPath.trim()) {
      return "(not configured — run jcode-t3code-acp install)";
    }
    const args = Array.isArray(cfg.commandArgs)
      ? cfg.commandArgs.filter((a): a is string => typeof a === "string")
      : [];
    return args.length > 0 ? `${cfg.commandPath} ${args.join(" ")}` : cfg.commandPath;
  } catch {
    return "(unreadable settings.json)";
  }
}

export function runDoctor(): void {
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
  const filterText =
    acpConfig.enabledProviders.length > 0
      ? `only [${acpConfig.enabledProviders.join(", ")}]`
      : acpConfig.disabledProviders.length > 0
        ? `exclude [${acpConfig.disabledProviders.join(", ")}]`
        : "all authenticated";

  const cliBin = resolveCommandOnPath("jcode-t3code-acp", process.env);
  const cliBinStatus = !cliBin
    ? "(not on PATH — using explicit runtime path)"
    : isWindowsBatchShim(cliBin)
      ? `${cliBin} (Windows .cmd shim — Bun recommended for bare CLI)`
      : cliBin;
  const bridgeBin = resolveCommandOnPath("jcode-t3code-mcp-bridge", process.env);
  const bridgeBinStatus = !bridgeBin
    ? "(not on PATH)"
    : isWindowsBatchShim(bridgeBin)
      ? `${bridgeBin} (Windows .cmd shim)`
      : bridgeBin;

  const checks: Array<[string, string]> = [
    ["Package", `@faelayis/jcode-t3code-acp v${getPackageVersion()}`],
    [
      "Runtime",
      `${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`} (${process.execPath})`,
    ],
    ["Preferred Runtime", resolvePreferredRuntime()],
    ["jcode-t3code-acp", cliBinStatus],
    ["jcode-t3code-mcp", bridgeBinStatus],
    ["T3 ACP Command", readT3ConfiguredCommand(t3SettingsPath)],
    ["JCODE_BIN", `${JCODE_BIN} (${fs.existsSync(JCODE_BIN) ? "found" : "on PATH / check"})`],
    ["AGY_BIN", `${AGY_BIN} (${fs.existsSync(AGY_BIN) ? "found" : "on PATH / check"})`],
    [
      "AGY_SHIM",
      `${AGY_SHIM_PATH} (${fs.existsSync(AGY_SHIM_PATH) ? "installed" : "missing — run install"})`,
    ],
    [
      "Account Source",
      `${acpConfig.accountSource} (${accounts.length} selectable, active: ${activeAcc.alias})`,
    ],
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
