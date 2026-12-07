import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOME_DIR,
  getPackageVersion,
  resolveBunBin,
  resolvePreferredRuntime,
} from "../core/paths.js";

const REPO_SLUG = "Faelayis/jcode-t3-acp";
const REPO_GIT_URL = "https://github.com/Faelayis/jcode-t3-acp.git";
const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
const PACKAGE_NAME = "@faelayis/jcode-t3code-acp";
const LEGACY_PACKAGE_NAME = "jcode-t3-acp";
const CLI_NAME = "jcode-t3code-acp";
const WINDOWS_SHIM_BINS = [
  "jcode-t3code-acp.exe",
  "jcode-t3code-mcp-bridge.exe",
  "jcode-switch-ag.exe",
  "jcode-t3-acp.exe",
  "jcode-t3-mcp-bridge.exe",
] as const;

export type PackageManager = "bun" | "npm";

export interface UpdateOptions {
  check: boolean;
  force: boolean;
  noSetup: boolean;
  manager: PackageManager | null;
  github: boolean;
  ref: string;
  tag: string;
  help: boolean;
}

export interface ParseUpdateArgsResult {
  options: UpdateOptions;
  error?: string;
}

export interface RemoteHeadResult {
  sha: string;
  source: "github-api" | "git-ls-remote" | "explicit-sha";
}

export interface NpmLatestResult {
  version: string;
  tag: string;
  source: string;
}

interface WindowsShimGuard {
  cleanup(): void;
  rollback(): void;
}

function printUpdateHelp(): void {
  console.log(`${CLI_NAME} update — Update global install from npm (or GitHub with --github/--ref)

Usage:
  ${CLI_NAME} update [options]

Options:
  --check, --dry-run   Check installed version vs registry/GitHub without installing
  --force, -f          Reinstall even when already up to date
  --no-setup           Skip re-running \`${CLI_NAME} install\` after update
  --bun                Force Bun global update
  --npm                Force npm global update
  --tag=<distTag>      npm dist-tag to query when updating from npm (default: latest)
  --github             Update from GitHub repository instead of npm registry
  --ref=<ref>          Git branch, tag, or commit SHA to install (implies --github; default: main)
  --help, -h           Show this help`);
}

/** Parse CLI flags passed to `jcode-t3code-acp update`. */
export function parseUpdateArgs(args: string[]): ParseUpdateArgsResult {
  const options: UpdateOptions = {
    check: false,
    force: false,
    noSetup: false,
    manager: null,
    github: false,
    ref: "main",
    tag: "latest",
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--check" || arg === "--dry-run") {
      options.check = true;
    } else if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--no-setup") {
      options.noSetup = true;
    } else if (arg === "--bun") {
      options.manager = "bun";
    } else if (arg === "--npm") {
      options.manager = "npm";
    } else if (arg === "--github") {
      options.github = true;
    } else if (arg === "--ref") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return { options, error: "Missing value for --ref" };
      }
      const trimmed = next.trim();
      if (!trimmed) {
        return { options, error: "Missing value for --ref" };
      }
      options.github = true;
      options.ref = trimmed;
      i++;
    } else if (arg.startsWith("--ref=")) {
      const trimmed = arg.slice("--ref=".length).trim();
      if (!trimmed) {
        return { options, error: "Missing value for --ref" };
      }
      options.github = true;
      options.ref = trimmed;
    } else if (arg === "--tag") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return { options, error: "Missing value for --tag" };
      }
      const trimmed = next.trim();
      if (!trimmed) {
        return { options, error: "Missing value for --tag" };
      }
      options.tag = trimmed;
      i++;
    } else if (arg.startsWith("--tag=")) {
      const trimmed = arg.slice("--tag=".length).trim();
      if (!trimmed) {
        return { options, error: "Missing value for --tag" };
      }
      options.tag = trimmed;
    } else {
      return { options, error: `Unknown option: ${arg}` };
    }
  }

  return { options };
}

/** Compare two semver strings (`-1` if a < b, `0` if equal, `1` if a > b). */
export function compareSemver(a: string, b: string): number {
  const parse = (ver: string) => {
    const clean = ver.trim().replace(/^v/i, "");
    const [core, pre = ""] = clean.split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] || 0, minor: nums[1] || 0, patch: nums[2] || 0, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

/** Return the active Bun install root directory. */
export function getBunInstallDir(): string {
  return process.env.BUN_INSTALL?.trim() || path.join(HOME_DIR, ".bun");
}

/** Infer whether this CLI was installed globally via Bun or npm. */
export function detectPackageManager(
  explicit: PackageManager | null,
  scriptPath = fileURLToPath(import.meta.url)
): PackageManager {
  if (explicit) return explicit;
  const normalized = scriptPath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/.bun/")) return "bun";
  if (normalized.includes("/npm/node_modules/") || normalized.includes("/lib/node_modules/")) {
    return "npm";
  }
  return resolveBunBin() ? "bun" : "npm";
}

/** Resolve Bun's package cache directory. */
export function resolveBunCacheDir(bunBin: string | null): string {
  const envCache = process.env.BUN_INSTALL_CACHE_DIR?.trim();
  if (envCache) return envCache;
  if (bunBin) {
    try {
      const out = execFileSync(bunBin, ["pm", "cache"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out) return out;
    } catch {
      // Fall back to default cache path under BUN_INSTALL
    }
  }
  return path.join(getBunInstallDir(), "install", "cache");
}

/** Remove only `jcode-t3code-acp` / legacy `jcode-t3-acp` entries from Bun's install cache. */
export function clearBunPackageCache(cacheDir: string): string[] {
  if (!cacheDir || !fs.existsSync(cacheDir)) return [];
  const removed: string[] = [];
  for (const entry of fs.readdirSync(cacheDir)) {
    const lower = entry.toLowerCase();
    if (
      !lower.includes("faelayis-jcode-t3-acp") &&
      !lower.includes("jcode-t3code-acp") &&
      !lower.startsWith("jcode-t3-acp")
    ) {
      continue;
    }
    try {
      fs.rmSync(path.join(cacheDir, entry), { recursive: true, force: true });
      removed.push(entry);
    } catch {
      // Ignore entries locked by another process
    }
  }
  return removed;
}

/** Read the pinned commit SHA for `@faelayis/jcode-t3code-acp` or `jcode-t3-acp` from Bun's global lockfile. */
export function getInstalledBunCommitSha(bunInstallDir = getBunInstallDir()): string | null {
  const lockPath = path.join(bunInstallDir, "install", "global", "bun.lock");
  if (!fs.existsSync(lockPath)) return null;
  try {
    const content = fs.readFileSync(lockPath, "utf8");
    const match = content.match(
      /(?:@faelayis\/jcode-t3code-acp|jcode-t3code-acp|jcode-t3-acp)@github:Faelayis\/jcode-t3-acp#([0-9a-f]{7,40})/i
    );
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

function readPackageJsonVersion(pkgJsonPath: string): string | null {
  if (!fs.existsSync(pkgJsonPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim() !== "" ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function resolveNpmGlobalRoot(): string | null {
  const res = spawnSync("npm", ["root", "-g"], {
    encoding: "utf8",
    timeout: 5000,
    shell: process.platform === "win32",
  });
  if (res.status !== 0) return null;
  const root = (res.stdout || "").trim();
  return root || null;
}

/** Read the installed package version from the target package manager's global root. */
export function getInstalledPackageVersion(
  manager: PackageManager,
  bunInstallDir = getBunInstallDir()
): string | null {
  const roots: string[] = [];
  if (manager === "bun") {
    roots.push(path.join(bunInstallDir, "install", "global", "node_modules"));
  } else {
    const npmRoot = resolveNpmGlobalRoot();
    if (npmRoot) roots.push(npmRoot);
  }
  for (const root of roots) {
    const scoped = readPackageJsonVersion(
      path.join(root, "@faelayis", "jcode-t3code-acp", "package.json")
    );
    if (scoped) return scoped;
    const legacy = readPackageJsonVersion(path.join(root, LEGACY_PACKAGE_NAME, "package.json"));
    if (legacy) return legacy;
  }
  return null;
}

/** Query npm registry for the latest published version of `@faelayis/jcode-t3code-acp`. */
export async function resolveNpmLatestVersion(tag = "latest"): Promise<NpmLatestResult> {
  const baseUrl = (process.env.JCODE_UPDATE_REGISTRY_URL || DEFAULT_REGISTRY_URL).replace(
    /\/+$/,
    ""
  );
  const url = `${baseUrl}/${encodeURIComponent(PACKAGE_NAME)}/${encodeURIComponent(tag)}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": `${CLI_NAME}/${getPackageVersion()}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`npm registry returned HTTP ${res.status} for ${PACKAGE_NAME}@${tag}`);
  }
  const parsed = (await res.json()) as { version?: unknown };
  if (typeof parsed.version !== "string" || !parsed.version.trim()) {
    throw new Error(`npm registry response for ${PACKAGE_NAME}@${tag} did not include a version`);
  }
  return {
    version: parsed.version.trim(),
    tag,
    source: baseUrl,
  };
}

/** Resolve the latest commit SHA for a ref via GitHub API, `git ls-remote`, or an explicit SHA. */
export async function resolveRemoteHeadSha(ref = "main"): Promise<RemoteHeadResult> {
  const apiBase = (
    process.env.JCODE_UPDATE_API_URL || `https://api.github.com/repos/${REPO_SLUG}/commits`
  ).replace(/\/+$/, "");

  const headers: Record<string, string> = {
    Accept: "application/vnd.github.sha",
    "User-Agent": `${CLI_NAME}/${getPackageVersion()}`,
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let apiError = "";
  try {
    const res = await fetch(`${apiBase}/${encodeURIComponent(ref)}`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const body = (await res.text()).trim();
      if (/^[0-9a-f]{40}$/i.test(body)) {
        return { sha: body.toLowerCase(), source: "github-api" };
      }
      try {
        const parsed = JSON.parse(body) as { sha?: unknown };
        if (typeof parsed.sha === "string" && /^[0-9a-f]{40}$/i.test(parsed.sha)) {
          return { sha: parsed.sha.toLowerCase(), source: "github-api" };
        }
      } catch {
        // Fall through to git ls-remote
      }
      apiError = "GitHub API returned an unexpected SHA format";
    } else {
      apiError = `GitHub API HTTP ${res.status}`;
    }
  } catch (err) {
    apiError = err instanceof Error ? err.message : String(err);
  }

  let gitError = "";
  if (process.env.JCODE_UPDATE_NO_GIT !== "1") {
    try {
      const out = execFileSync(
        "git",
        ["ls-remote", REPO_GIT_URL, `refs/heads/${ref}`, `refs/tags/${ref}`, ref],
        {
          encoding: "utf8",
          timeout: 10_000,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      const match = out.match(/^([0-9a-f]{40})\s+/m);
      if (match) {
        return { sha: match[1].toLowerCase(), source: "git-ls-remote" };
      }
      gitError = `ref "${ref}" not found in ${REPO_GIT_URL}`;
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  } else {
    gitError = "git fallback disabled by JCODE_UPDATE_NO_GIT=1";
  }

  if (/^[0-9a-f]{7,40}$/i.test(ref)) {
    return { sha: ref.toLowerCase(), source: "explicit-sha" };
  }

  throw new Error(
    `Failed to resolve commit for "${ref}" (${apiError || "GitHub API failed"}; ${gitError || "git ls-remote failed"})`
  );
}

// Windows locks running .exe shims in place, but allows renaming them so bun can write fresh shims.
function prepareWindowsBunShims(bunInstallDir: string): WindowsShimGuard {
  if (process.platform !== "win32") {
    return { cleanup() {}, rollback() {} };
  }

  const binDir = path.join(bunInstallDir, "bin");
  if (!fs.existsSync(binDir)) {
    return { cleanup() {}, rollback() {} };
  }

  try {
    for (const entry of fs.readdirSync(binDir)) {
      if (WINDOWS_SHIM_BINS.some((bin) => entry.startsWith(`${bin}.old.`))) {
        try {
          fs.rmSync(path.join(binDir, entry), { force: true });
        } catch {
          // Ignore old shim still held by an active process
        }
      }
    }
  } catch {
    // Best-effort cleanup
  }

  const renamed: Array<{ origPath: string; backupPath: string }> = [];
  for (const bin of WINDOWS_SHIM_BINS) {
    const origPath = path.join(binDir, bin);
    if (!fs.existsSync(origPath)) continue;
    const backupPath = `${origPath}.old.${process.pid}`;
    try {
      fs.renameSync(origPath, backupPath);
      renamed.push({ origPath, backupPath });
    } catch {
      // Proceed even if a shim cannot be renamed
    }
  }

  return {
    cleanup() {
      for (const { backupPath } of renamed) {
        try {
          fs.rmSync(backupPath, { force: true });
        } catch {
          // Currently running shim stays until next run cleans `.old.*`
        }
      }
    },
    rollback() {
      for (const { origPath, backupPath } of renamed) {
        try {
          if (!fs.existsSync(origPath) && fs.existsSync(backupPath)) {
            fs.renameSync(backupPath, origPath);
          }
        } catch {
          // Best-effort restore
        }
      }
    },
  };
}

function resolveInstalledCliPath(manager: PackageManager, bunInstallDir: string): string {
  const candidates: string[] = [];
  if (manager === "bun") {
    candidates.push(
      path.join(
        bunInstallDir,
        "install",
        "global",
        "node_modules",
        "@faelayis",
        "jcode-t3code-acp",
        "dist",
        "cli.js"
      ),
      path.join(
        bunInstallDir,
        "install",
        "global",
        "node_modules",
        LEGACY_PACKAGE_NAME,
        "dist",
        "cli.js"
      )
    );
  } else {
    const npmRoot = resolveNpmGlobalRoot();
    if (npmRoot) {
      candidates.push(
        path.join(npmRoot, "@faelayis", "jcode-t3code-acp", "dist", "cli.js"),
        path.join(npmRoot, LEGACY_PACKAGE_NAME, "dist", "cli.js")
      );
    }
  }
  candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js"));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}

function installGlobalSpec(
  manager: PackageManager,
  spec: string,
  bunBin: string | null,
  bunInstallDir: string
): number {
  if (manager === "bun" && bunBin) {
    const removedCache = clearBunPackageCache(resolveBunCacheDir(bunBin));
    if (removedCache.length > 0) {
      console.log(`Cleared ${removedCache.length} cached ${PACKAGE_NAME} entry(s) from Bun cache.`);
    }
    const shims = prepareWindowsBunShims(bunInstallDir);
    const res = spawnSync(bunBin, ["add", "-g", "--no-cache", "--force", spec], {
      stdio: "inherit",
    });
    if (res.error || res.status !== 0) {
      shims.rollback();
      if (res.error) {
        console.error(`Failed to run bun add: ${res.error.message}`);
      }
      return res.status || 1;
    }
    shims.cleanup();
    return 0;
  }

  const res = spawnSync("npm", ["install", "-g", "--force", spec], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.error || res.status !== 0) {
    if (res.error) {
      console.error(`Failed to run npm install: ${res.error.message}`);
    }
    return res.status || 1;
  }
  return 0;
}

/** Execute `jcode-t3code-acp update` and return the process exit code. */
export async function runUpdate(args: string[]): Promise<number> {
  const { options, error } = parseUpdateArgs(args);
  if (options.help) {
    printUpdateHelp();
    return 0;
  }
  if (error) {
    console.error(error);
    return 1;
  }

  const manager = detectPackageManager(options.manager);
  const bunInstallDir = getBunInstallDir();
  const bunBin = manager === "bun" ? resolveBunBin() : null;
  if (manager === "bun" && !bunBin) {
    console.error("Bun binary not found. Install Bun or re-run with --npm.");
    return 1;
  }

  const installedVersion =
    getInstalledPackageVersion(manager, bunInstallDir) || getPackageVersion();

  let spec: string;
  let remoteLabel: string;
  let upToDate = false;

  if (options.github) {
    let remote: RemoteHeadResult;
    try {
      remote = await resolveRemoteHeadSha(options.ref);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(message);
      return 1;
    }
    const installedSha = manager === "bun" ? getInstalledBunCommitSha(bunInstallDir) : null;
    const shortRemote = remote.sha.slice(0, 7);
    spec = `github:${REPO_SLUG}#${remote.sha}`;
    remoteLabel = shortRemote;
    upToDate = Boolean(
      installedSha && (remote.sha.startsWith(installedSha) || installedSha.startsWith(remote.sha))
    );

    if (options.check) {
      const installedLine = installedSha
        ? `v${installedVersion} (${installedSha})`
        : `v${installedVersion}`;
      console.log(`Source:       github (${options.ref})`);
      console.log(`Manager:      ${manager}`);
      console.log(`Installed:    ${installedLine}`);
      console.log(`Remote:       ${shortRemote} (via ${remote.source})`);
      console.log(`Status:       ${upToDate ? "Up to date" : "Update available"}`);
      console.log(`Install spec: ${spec}`);
      return 0;
    }
  } else {
    let latest: NpmLatestResult;
    try {
      latest = await resolveNpmLatestVersion(options.tag);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`${message}. Pass --github to update directly from GitHub.`);
      return 1;
    }
    spec = `${PACKAGE_NAME}@${latest.version}`;
    remoteLabel = `v${latest.version}`;
    upToDate = compareSemver(installedVersion, latest.version) >= 0;

    if (options.check) {
      console.log(`Source:       npm (${latest.tag})`);
      console.log(`Manager:      ${manager}`);
      console.log(`Installed:    v${installedVersion}`);
      console.log(`Latest:       v${latest.version}`);
      console.log(`Status:       ${upToDate ? "Up to date" : "Update available"}`);
      console.log(`Install spec: ${spec}`);
      return 0;
    }
  }

  if (upToDate && !options.force) {
    console.log(
      `${CLI_NAME} is already up to date (v${installedVersion} @ ${remoteLabel}). Use --force to reinstall.`
    );
    return 0;
  }

  const installStatus = installGlobalSpec(manager, spec, bunBin, bunInstallDir);
  if (installStatus !== 0) return installStatus;

  if (!options.noSetup) {
    const freshCliPath = resolveInstalledCliPath(manager, bunInstallDir);
    const setupRes = spawnSync(resolvePreferredRuntime(), [freshCliPath, "install"], {
      stdio: "inherit",
    });
    if (setupRes.error || setupRes.status !== 0) {
      if (setupRes.error) {
        console.error(`Failed to run install: ${setupRes.error.message}`);
      }
      return setupRes.status || 1;
    }
  }

  const newVersion = getInstalledPackageVersion(manager, bunInstallDir) || installedVersion;
  console.log(`Updated ${PACKAGE_NAME} -> v${newVersion} (${remoteLabel}) via ${manager}.`);
  return 0;
}
