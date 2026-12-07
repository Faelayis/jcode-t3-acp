import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOME_DIR = os.homedir();
export const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME_DIR, "AppData", "Local");
export const APPDATA = process.env.APPDATA || path.join(HOME_DIR, "AppData", "Roaming");
export const T3_DIR = process.env.T3_HOME || path.join(HOME_DIR, ".t3");
export const JCODE_DIR = process.env.JCODE_HOME || path.join(HOME_DIR, ".jcode");

export function resolveDefaultBin(winPath: string, unixCandidates: string[]): string {
  if (process.platform === "win32") {
    return fs.existsSync(winPath) ? winPath : path.basename(winPath, ".exe");
  }
  for (const candidate of unixCandidates) {
    if (candidate.includes("/") && fs.existsSync(candidate)) return candidate;
  }
  return unixCandidates[unixCandidates.length - 1] ?? "";
}

export const JCODE_BIN =
  process.env.JCODE_BIN ||
  resolveDefaultBin(path.join(LOCAL_APPDATA, "jcode", "bin", "jcode.exe"), [
    path.join(HOME_DIR, ".local", "bin", "jcode"),
    "/usr/local/bin/jcode",
    "jcode",
  ]);

export const AGY_BIN =
  process.env.AGY_BIN ||
  resolveDefaultBin(path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe"), [
    path.join(HOME_DIR, ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "agy",
  ]);

export const AGY_SHIM_PATH = path.join(
  JCODE_DIR,
  "bin",
  process.platform === "win32" ? "agy-shim.exe" : "agy-shim"
);

/** Return true if a resolved Windows executable is a `.cmd` or `.bat` batch shim (rejected by T3 Code). */
export function isWindowsBatchShim(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === "win32" && /\.(?:cmd|bat)$/i.test(filePath.trim());
}

function readPathEnvValue(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "PATH" && typeof value === "string") {
      return value;
    }
  }
  return "";
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI command on PATH (plus well-known global package manager bin directories).
 * Within each directory on Windows, checks `.exe` before `.cmd`/`.bat` so native shims win.
 */
export function resolveCommandOnPath(
  commandName: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const trimmed = commandName.trim();
  if (!trimmed) return null;

  const isWin = platform === "win32";
  const pathDirs = readPathEnvValue(env)
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);

  const homeEnv = env.USERPROFILE?.trim() || env.HOME?.trim() || "";
  const bunInstallEnv = env.BUN_INSTALL?.trim() || "";
  const appDataEnv = env.APPDATA?.trim() || "";
  const localAppDataEnv = env.LOCALAPPDATA?.trim() || "";

  const extraDirs: string[] = [];
  if (bunInstallEnv) extraDirs.push(path.join(bunInstallEnv, "bin"));
  if (homeEnv) {
    extraDirs.push(path.join(homeEnv, ".bun", "bin"));
    extraDirs.push(path.join(homeEnv, ".local", "bin"));
    if (isWin) extraDirs.push(path.join(homeEnv, "scoop", "shims"));
  }
  if (isWin) {
    if (appDataEnv) extraDirs.push(path.join(appDataEnv, "npm"));
    if (localAppDataEnv) {
      extraDirs.push(path.join(localAppDataEnv, "pnpm"));
      extraDirs.push(path.join(localAppDataEnv, "Volta", "bin"));
      extraDirs.push(path.join(localAppDataEnv, "Programs", "nodejs"));
    }
  } else {
    extraDirs.push("/usr/local/bin", "/opt/homebrew/bin");
  }

  const seenDirs = new Set<string>();
  const orderedDirs: string[] = [];
  for (const dir of [...pathDirs, ...extraDirs]) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    orderedDirs.push(dir);
  }

  const hasExt = /\.[a-z0-9]+$/i.test(trimmed);
  const exts = isWin ? (hasExt ? [""] : [".exe", "", ".cmd", ".bat"]) : [""];

  for (const dir of orderedDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

/** Resolve the Bun executable path if installed, or null when unavailable. */
export function resolveBunBin(): string | null {
  const isWin = process.platform === "win32";
  const exe = isWin ? "bun.exe" : "bun";
  const bunInstallDir = process.env.BUN_INSTALL?.trim() || path.join(HOME_DIR, ".bun");
  const candidates = [
    process.env.BUN_BIN,
    path.join(bunInstallDir, "bin", exe),
    path.join(HOME_DIR, ".bun", "bin", exe),
    ...(isWin ? [] : ["/usr/local/bin/bun", "/usr/bin/bun"]),
    ...(process.env.PATH || "")
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, exe)),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolvePreferredRuntime(): string {
  return resolveBunBin() || process.execPath;
}

let cachedPackageVersion: string | undefined;

/** Read and cache the package version from package.json. */
export function getPackageVersion(): string {
  if (cachedPackageVersion !== undefined) return cachedPackageVersion;
  try {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "package.json"
    );
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim() !== "") {
      cachedPackageVersion = pkg.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Fall back to default version when package.json is unreadable
  }
  cachedPackageVersion = "0.0.0";
  return cachedPackageVersion;
}
