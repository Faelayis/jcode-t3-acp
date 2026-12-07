import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "./setup.js";

export interface PostinstallDecision {
  run: boolean;
  reason: string;
  assumeGlobalBin: boolean;
}

export interface ShouldRunPostinstallParams {
  env?: NodeJS.ProcessEnv;
  packageRoot?: string;
  platform?: NodeJS.Platform;
}

const GLOBAL_PATH_PATTERNS = [
  "/.bun/install/global/",
  "/npm/node_modules/",
  "/lib/node_modules/",
  "/pnpm/global/",
  "/volta/",
  "/nvm/",
];

/**
 * Determine whether automatic setup should run during npm/Bun `postinstall`.
 * Never runs in CI, local source repository checkouts, or local project dependency installs.
 */
export function shouldRunPostinstall(params: ShouldRunPostinstallParams = {}): PostinstallDecision {
  const env = params.env ?? process.env;
  const platform = params.platform ?? process.platform;
  const packageRoot =
    params.packageRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

  const skipFlag = (env.JCODE_T3CODE_ACP_SKIP_POSTINSTALL || "").trim().toLowerCase();
  if (skipFlag === "1" || skipFlag === "true") {
    return {
      run: false,
      reason: "skipped via JCODE_T3CODE_ACP_SKIP_POSTINSTALL",
      assumeGlobalBin: false,
    };
  }

  const ciFlag = (env.CI || "").trim().toLowerCase();
  const ghaFlag = (env.GITHUB_ACTIONS || "").trim().toLowerCase();
  if (ciFlag === "1" || ciFlag === "true" || ghaFlag === "true") {
    return { run: false, reason: "skipped in CI environment", assumeGlobalBin: false };
  }

  if (fs.existsSync(path.join(packageRoot, "src"))) {
    return { run: false, reason: "skipped in local source checkout", assumeGlobalBin: false };
  }

  const normalizedRoot = packageRoot.replace(/\\/g, "/").toLowerCase();
  const isBunGlobal = normalizedRoot.includes("/.bun/install/global/");
  const assumeGlobalBin = platform !== "win32" || isBunGlobal;

  const forceFlag = (env.JCODE_T3CODE_ACP_FORCE_POSTINSTALL || "").trim().toLowerCase();
  if (forceFlag === "1" || forceFlag === "true") {
    return { run: true, reason: "forced via JCODE_T3CODE_ACP_FORCE_POSTINSTALL", assumeGlobalBin };
  }

  const npmGlobal = (env.npm_config_global || "").trim().toLowerCase();
  const isGlobalPath = GLOBAL_PATH_PATTERNS.some((pattern) => normalizedRoot.includes(pattern));
  if (npmGlobal === "true" || isGlobalPath) {
    return { run: true, reason: "global package install detected", assumeGlobalBin };
  }

  return { run: false, reason: "skipped for non-global install", assumeGlobalBin: false };
}

/**
 * Best-effort postinstall hook: auto-runs `install` on global installs and never fails package installation.
 */
export async function runPostinstall(params: ShouldRunPostinstallParams = {}): Promise<void> {
  const decision = shouldRunPostinstall(params);
  if (!decision.run) return;

  try {
    await runSetup(["--quiet"], {
      assumeGlobalBin: decision.assumeGlobalBin,
      modelsDevTimeoutMs: 2500,
      quiet: true,
    });
    console.log(
      "jcode-t3code-acp: auto-configured T3 Code settings, ~/.jcode/mcp.json, and agy-shim (run `jcode-t3code-acp doctor` to verify)."
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `jcode-t3code-acp: auto-install skipped (${message}). Run \`jcode-t3code-acp install\` manually.`
    );
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  void runPostinstall();
}
