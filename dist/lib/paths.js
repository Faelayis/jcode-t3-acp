import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const HOME_DIR = os.homedir();
export const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME_DIR, "AppData", "Local");
export const APPDATA = process.env.APPDATA || path.join(HOME_DIR, "AppData", "Roaming");
export const T3_DIR = process.env.T3_HOME || path.join(HOME_DIR, ".t3");
export const JCODE_DIR = process.env.JCODE_HOME || path.join(HOME_DIR, ".jcode");
export function resolveDefaultBin(winPath, unixCandidates) {
    if (process.platform === "win32")
        return fs.existsSync(winPath) ? winPath : path.basename(winPath, ".exe");
    for (const candidate of unixCandidates) {
        if (candidate.includes("/") && fs.existsSync(candidate))
            return candidate;
    }
    return unixCandidates[unixCandidates.length - 1];
}
export const JCODE_BIN = process.env.JCODE_BIN ||
    resolveDefaultBin(path.join(LOCAL_APPDATA, "jcode", "bin", "jcode.exe"), [
        path.join(HOME_DIR, ".local", "bin", "jcode"),
        "/usr/local/bin/jcode",
        "jcode",
    ]);
export const AGY_BIN = process.env.AGY_BIN ||
    resolveDefaultBin(path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe"), [
        path.join(HOME_DIR, ".local", "bin", "agy"),
        "/usr/local/bin/agy",
        "agy",
    ]);
export const AGY_SHIM_PATH = path.join(JCODE_DIR, "bin", process.platform === "win32" ? "agy-shim.exe" : "agy-shim");
/** Resolve the Bun executable path if installed, or null when unavailable. */
export function resolveBunBin() {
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
        if (candidate && fs.existsSync(candidate))
            return candidate;
    }
    return null;
}
export function resolvePreferredRuntime() {
    return resolveBunBin() || process.execPath;
}
let cachedPackageVersion;
/** Read and cache the package version from package.json. */
export function getPackageVersion() {
    if (cachedPackageVersion !== undefined)
        return cachedPackageVersion;
    try {
        const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (typeof pkg.version === "string" && pkg.version.trim() !== "") {
            cachedPackageVersion = pkg.version.trim();
            return cachedPackageVersion;
        }
    }
    catch {
        // Fall back to default version when package.json is unreadable
    }
    cachedPackageVersion = "0.0.0";
    return cachedPackageVersion;
}
