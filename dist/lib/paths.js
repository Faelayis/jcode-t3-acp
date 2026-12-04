import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
