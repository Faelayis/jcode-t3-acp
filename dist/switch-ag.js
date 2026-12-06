#!/usr/bin/env node
// shortcut: @ts-nocheck on ported legacy script; migrate to strict types when refactoring internals
// @ts-nocheck
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const HOME_DIR = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME_DIR, "AppData", "Local");
const T3_DIR = process.env.T3_HOME || path.join(HOME_DIR, ".t3");
const T3_AG_DIR = path.join(T3_DIR, "userdata", "providers", "antigravity");
const T3_CACHES_DIR = path.join(T3_DIR, "caches");
const JCODE_DIR = process.env.JCODE_HOME || path.join(HOME_DIR, ".jcode");
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
const JCODE_OAUTH_BAK = path.join(JCODE_DIR, "antigravity_oauth.bak");
const JCODE_OAUTH_LOCK = path.join(JCODE_DIR, "antigravity_oauth.switch.lock");
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
const AGY_SHIM_PATH = path.join(JCODE_DIR, "bin", process.platform === "win32" ? "agy-shim.exe" : "agy-shim");
function getJcodeCliEnv() {
    return {
        ...process.env,
        ...(!process.env.JCODE_ANTIGRAVITY_CLI && fs.existsSync(AGY_SHIM_PATH)
            ? { JCODE_ANTIGRAVITY_CLI: AGY_SHIM_PATH }
            : {}),
    };
}
function resolveDefaultBin(winPath, unixCandidates) {
    if (process.platform === "win32")
        return winPath;
    for (const candidate of unixCandidates) {
        if (candidate.includes("/") && fs.existsSync(candidate))
            return candidate;
    }
    return unixCandidates[unixCandidates.length - 1];
}
const JCODE_BIN = process.env.JCODE_BIN ||
    resolveDefaultBin(path.join(LOCAL_APPDATA, "jcode", "bin", "jcode.exe"), [
        path.join(HOME_DIR, ".local", "bin", "jcode"),
        "/usr/local/bin/jcode",
        "jcode",
    ]);
const AGY_BIN = process.env.AGY_BIN ||
    resolveDefaultBin(path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe"), [
        path.join(HOME_DIR, ".local", "bin", "agy"),
        "/usr/local/bin/agy",
        "agy",
    ]);
function sha256Hex(str) {
    return crypto.createHash("sha256").update(str).digest("hex");
}
function loadT3CacheByHash() {
    const byHash = new Map();
    if (!fs.existsSync(T3_CACHES_DIR))
        return byHash;
    for (const name of fs.readdirSync(T3_CACHES_DIR)) {
        if (!name.startsWith("antigravity") || !name.endsWith(".json"))
            continue;
        try {
            const data = JSON.parse(fs.readFileSync(path.join(T3_CACHES_DIR, name), "utf8"));
            if (data.driver !== "antigravity")
                continue;
            const instanceId = data.instanceId || data.providerInstanceId || name.replace(/\.json$/, "");
            const hash = sha256Hex(instanceId);
            byHash.set(hash, {
                instanceId,
                displayName: data.displayName || instanceId,
                usageLimits: data.usageLimits?.windows ? data.usageLimits : null,
            });
        }
        catch { }
    }
    return byHash;
}
function deriveAlias(displayName, email) {
    if (typeof displayName === "string") {
        const paren = displayName.match(/\(([^)]+)\)/);
        if (paren && paren[1].trim()) {
            return paren[1].trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
        }
    }
    return (email.split("@")[0] || "account").toLowerCase();
}
function discoverAccounts() {
    if (!fs.existsSync(T3_AG_DIR))
        return [];
    const cacheByHash = loadT3CacheByHash();
    const accounts = [];
    for (const entry of fs.readdirSync(T3_AG_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        const tokenPath = path.join(T3_AG_DIR, entry.name, "antigravity-acp", "antigravity-oauth-token");
        if (!fs.existsSync(tokenPath))
            continue;
        try {
            const raw = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
            const email = raw.id_token_email || "";
            const tok = raw.token || {};
            if (!email || !tok.access_token || !tok.refresh_token)
                continue;
            let projectId = "aicode-consumers";
            const acpTokenPath = path.join(T3_AG_DIR, entry.name, "antigravity-acp", "acp_token.json");
            if (fs.existsSync(acpTokenPath)) {
                try {
                    const acp = JSON.parse(fs.readFileSync(acpTokenPath, "utf8"));
                    if (acp.project_id)
                        projectId = acp.project_id;
                }
                catch { }
            }
            const expiresAt = typeof tok.expiry === "string"
                ? Date.parse(tok.expiry)
                : typeof tok.expiry === "number"
                    ? tok.expiry
                    : Date.now() + (tok.expires_in || 3600) * 1000;
            const cacheMeta = cacheByHash.get(entry.name);
            const label = cacheMeta?.displayName || email;
            const alias = deriveAlias(cacheMeta?.displayName, email);
            accounts.push({
                alias,
                label,
                instanceId: cacheMeta?.instanceId || entry.name,
                email,
                hash: entry.name,
                tokenPath,
                expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 3600 * 1000,
                projectId,
                accessToken: tok.access_token,
                refreshToken: tok.refresh_token,
            });
        }
        catch { }
    }
    accounts.sort((a, b) => a.instanceId.localeCompare(b.instanceId, undefined, { numeric: true }));
    return accounts;
}
function getCurrentJcodeAccount() {
    if (fs.existsSync(AG_ACTIVE_PATH)) {
        try {
            const active = JSON.parse(fs.readFileSync(AG_ACTIVE_PATH, "utf8"));
            const email = (active.email || "").trim();
            const hash = (active.hash || "").trim();
            const alias = (active.alias || "").trim();
            if (email || hash) {
                return {
                    email,
                    hash,
                    alias,
                    expiresAt: 0,
                    projectId: "aicode-consumers",
                };
            }
        }
        catch { }
    }
    if (!fs.existsSync(JCODE_OAUTH_PATH))
        return null;
    try {
        const cur = JSON.parse(fs.readFileSync(JCODE_OAUTH_PATH, "utf8"));
        return {
            email: cur.email || "",
            hash: "",
            alias: "",
            expiresAt: cur.expires_at || 0,
            projectId: cur.project_id || "aicode-consumers",
        };
    }
    catch {
        return null;
    }
}
function isSameAccount(current, acc) {
    if (!current || !acc)
        return false;
    if (current.hash && acc.hash && current.hash === acc.hash)
        return true;
    if (current.email && acc.email && current.email.toLowerCase() === acc.email.toLowerCase())
        return true;
    return false;
}
function formatExpiry(ms) {
    if (!ms)
        return "unknown";
    const diffMin = Math.round((ms - Date.now()) / 60000);
    if (diffMin > 0)
        return `valid (${diffMin}m left)`;
    return `expired (${Math.abs(diffMin)}m ago, auto-refresh)`;
}
function loadT3UsageLimits() {
    const byHash = new Map();
    for (const [hash, meta] of loadT3CacheByHash().entries()) {
        if (meta.usageLimits)
            byHash.set(hash, meta.usageLimits);
    }
    return byHash;
}
function formatDurationShort(ms) {
    const mins = Math.max(0, Math.round(ms / 60000));
    if (mins < 60)
        return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 48)
        return `${hours}h${mins % 60 > 0 ? `${mins % 60}m` : ""}`;
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return `${days}d${remH > 0 ? `${remH}h` : ""}`;
}
function formatAge(iso) {
    if (!iso)
        return "";
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0)
        return "";
    return `${formatDurationShort(ms)} ago`;
}
function makeBar(leftPercent, width = 15) {
    const clamped = Math.max(0, Math.min(100, Number(leftPercent) || 0));
    const filled = Math.round((clamped / 100) * width);
    return "■".repeat(filled) + "□".repeat(width - filled);
}
const WINDOW_LABELS = {
    "gemini-5h": "Gemini 5h",
    "gemini-weekly": "Gemini Weekly",
    "3p-5h": "Claude/GPT 5h",
    "3p-weekly": "Claude/GPT Wk",
};
const WINDOW_ORDER = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
function formatAccountBars(limits) {
    if (!limits || !Array.isArray(limits.windows))
        return ["  (no T3 limit cache)"];
    const byId = new Map(limits.windows.map((w) => [w.id, w]));
    const lines = [];
    for (const id of WINDOW_ORDER) {
        const w = byId.get(id);
        if (!w)
            continue;
        const label = (WINDOW_LABELS[id] || w.label || id).padEnd(14);
        const leftPercent = Math.max(0, Math.min(100, 100 - (Number(w.usedPercent) || 0)));
        const bar = makeBar(leftPercent, 15);
        const pct = `${Math.round(leftPercent)}%`.padStart(4);
        const reset = w.resetsAt && w.usedPercent > 0
            ? ` (resets in ${formatDurationShort(Date.parse(w.resetsAt) - Date.now())})`
            : "";
        lines.push(`  ${label}: ${bar} ${pct} left${reset}`);
    }
    return lines.length > 0 ? lines : ["  (no windows)"];
}
function parseAgyUsageJson(stdout) {
    const parsed = JSON.parse(stdout.trim());
    if (!parsed || parsed.status !== "SUCCESS")
        return null;
    const groups = parsed.command?.data?.groups;
    if (!Array.isArray(groups))
        return null;
    const windows = [];
    for (const group of groups) {
        for (const bucket of group.buckets || []) {
            const frac = bucket.remaining_fraction;
            if (typeof frac !== "number" || !Number.isFinite(frac))
                continue;
            const usedPercent = Math.max(0, Math.min(100, (1 - frac) * 100));
            const resetMs = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
            const resetsAt = Number.isFinite(resetMs) && resetMs > 0 ? bucket.reset_time : undefined;
            windows.push({
                id: bucket.id,
                label: bucket.name || bucket.id,
                usedPercent,
                ...(resetsAt ? { resetsAt } : {}),
            });
        }
    }
    return windows.length > 0 ? { checkedAt: new Date().toISOString(), live: true, windows } : null;
}
function probeLiveAccountLimits(account) {
    return new Promise((resolve) => {
        if (!fs.existsSync(AGY_BIN) || !fs.existsSync(account.tokenPath)) {
            return resolve(null);
        }
        const usageHome = path.join(T3_AG_DIR, account.hash, "usage-home");
        const usageTokenPath = path.join(usageHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
        try {
            fs.mkdirSync(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
            fs.copyFileSync(account.tokenPath, usageTokenPath);
            fs.chmodSync(usageTokenPath, 0o600);
        }
        catch {
            return resolve(null);
        }
        execFile(AGY_BIN, ["usage", "--json"], {
            cwd: usageHome,
            timeout: 15000,
            maxBuffer: 512 * 1024,
            env: {
                ...process.env,
                HOME: usageHome,
                USERPROFILE: usageHome,
                SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
                AGY_ACP_FORCE_FILE_STORAGE: "1",
                AGY_CLI_DISABLE_AUTO_UPDATE: "true",
            },
        }, (err, stdout) => {
            if (err || !stdout)
                return resolve(null);
            try {
                resolve(parseAgyUsageJson(stdout));
            }
            catch {
                resolve(null);
            }
        });
    });
}
async function loadLimitsMap(accounts, { live = false } = {}) {
    const byHash = loadT3UsageLimits();
    if (!live)
        return { byHash, liveCount: 0 };
    const results = await Promise.all(accounts.map((acc) => probeLiveAccountLimits(acc)));
    let liveCount = 0;
    results.forEach((res, i) => {
        if (res) {
            byHash.set(accounts[i].hash, res);
            liveCount++;
        }
    });
    return { byHash, liveCount };
}
async function printAccountsWithBars(accounts, current, { showHeader, showUsageHint, live = false }) {
    const { byHash: limitsMap, liveCount } = await loadLimitsMap(accounts, { live });
    let sourceNote;
    if (live && liveCount === accounts.length) {
        sourceNote = "live via agy usage";
    }
    else if (live && liveCount > 0) {
        sourceNote = `live ${liveCount}/${accounts.length}, rest from T3 cache`;
    }
    else {
        let newestChecked = null;
        for (const l of limitsMap.values()) {
            if (l.checkedAt && (!newestChecked || l.checkedAt > newestChecked))
                newestChecked = l.checkedAt;
        }
        sourceNote = newestChecked ? `T3 cache, checked ${formatAge(newestChecked)}` : "no cache";
    }
    if (showHeader) {
        console.log(`Antigravity Limits (${sourceNote})`);
        console.log("------------------------------------------------------------");
    }
    else {
        console.log(`Google Antigravity accounts (${sourceNote}):`);
    }
    accounts.forEach((acc, i) => {
        const active = isSameAccount(current, acc);
        const mark = active ? "*" : " ";
        console.log(`${mark} [${i + 1}] ${acc.alias.padEnd(5)} — ${acc.label} (${acc.email})`);
        for (const line of formatAccountBars(limitsMap.get(acc.hash))) {
            console.log(line);
        }
        if (i < accounts.length - 1)
            console.log("");
    });
    if (showUsageHint) {
        console.log("\nUsage: jcode-ag <alias|email|number|sync|list|limits> [--live] [--restart]");
    }
}
async function printList(accounts, current, opts = {}) {
    await printAccountsWithBars(accounts, current, { showHeader: false, showUsageHint: true, live: !!opts.live });
}
async function printLimitsOnly(accounts, current, opts = {}) {
    await printAccountsWithBars(accounts, current, {
        showHeader: true,
        showUsageHint: false,
        live: opts.live !== false,
    });
}
function getGroupUsage(limits, group) {
    if (!limits || !Array.isArray(limits.windows))
        return { usedPercent: 50, hasData: false };
    const byId = new Map(limits.windows.map((w) => [w.id, w]));
    if (group === "3p") {
        const w5 = byId.get("3p-5h");
        const ww = byId.get("3p-weekly");
        if (!w5 && !ww)
            return { usedPercent: 100, hasData: true }; // e.g. Gemini Plus has no 3P quota
        const vals = [w5?.usedPercent, ww?.usedPercent].filter((v) => typeof v === "number" && Number.isFinite(v));
        return { usedPercent: vals.length ? Math.max(...vals) : 100, hasData: true };
    }
    const w5 = byId.get("gemini-5h");
    const ww = byId.get("gemini-weekly");
    if (!w5 && !ww)
        return { usedPercent: 100, hasData: true };
    const vals = [w5?.usedPercent, ww?.usedPercent].filter((v) => typeof v === "number" && Number.isFinite(v));
    return { usedPercent: vals.length ? Math.max(...vals) : 100, hasData: true };
}
function pickBestAccount(accounts, current, { group = "gemini", exclude = new Set(), onlyIfCurrentFull = false } = {}) {
    const limitsMap = loadT3UsageLimits();
    const currentAcc = current
        ? accounts.find((a) => isSameAccount(current, a)) || null
        : null;
    const currentUsage = currentAcc ? getGroupUsage(limitsMap.get(currentAcc.hash), group) : null;
    if (onlyIfCurrentFull && currentAcc && currentUsage && currentUsage.usedPercent < 99.5) {
        return {
            switched: false,
            reason: "current_has_quota",
            current: currentAcc.alias,
            usedPercent: currentUsage.usedPercent,
        };
    }
    const candidates = accounts
        .filter((a) => !exclude.has(a.alias.toLowerCase()))
        .map((a) => {
        const u = getGroupUsage(limitsMap.get(a.hash), group);
        return { account: a, usedPercent: u.usedPercent, hasData: u.hasData };
    })
        .filter((c) => c.usedPercent < 99.5)
        .sort((a, b) => a.usedPercent - b.usedPercent);
    if (candidates.length === 0) {
        return { switched: false, reason: "all_exhausted", current: currentAcc?.alias || "" };
    }
    return {
        switched: true,
        from: currentAcc?.alias || "",
        fromEmail: currentAcc?.email || "",
        account: candidates[0].account,
        usedPercent: candidates[0].usedPercent,
    };
}
async function withSwitchLock(fn, { timeoutMs = 4000, staleMs = 6000 } = {}) {
    fs.mkdirSync(JCODE_DIR, { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let locked = false;
    while (Date.now() < deadline) {
        try {
            const fd = fs.openSync(JCODE_OAUTH_LOCK, "wx", 0o600);
            try {
                fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
            }
            finally {
                fs.closeSync(fd);
            }
            locked = true;
            break;
        }
        catch (err) {
            if (err && err.code === "EEXIST") {
                try {
                    const st = fs.statSync(JCODE_OAUTH_LOCK);
                    if (Date.now() - st.mtimeMs > staleMs) {
                        fs.unlinkSync(JCODE_OAUTH_LOCK);
                        continue;
                    }
                }
                catch { }
                await new Promise((r) => setTimeout(r, 25));
                continue;
            }
            break;
        }
    }
    try {
        return await fn();
    }
    finally {
        if (locked) {
            try {
                fs.unlinkSync(JCODE_OAUTH_LOCK);
            }
            catch { }
        }
    }
}
function switchTo(account, { restartDaemon = false, quiet = false } = {}) {
    fs.mkdirSync(JCODE_DIR, { recursive: true });
    const payload = {
        access_token: account.accessToken,
        refresh_token: account.refreshToken,
        expires_at: account.expiresAt,
        email: account.email,
        project_id: account.projectId,
    };
    if (fs.existsSync(JCODE_OAUTH_PATH)) {
        fs.copyFileSync(JCODE_OAUTH_PATH, JCODE_OAUTH_BAK);
    }
    const tmpPath = `${JCODE_OAUTH_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, JCODE_OAUTH_PATH);
    const activePayload = {
        hash: account.hash,
        alias: account.alias,
        email: account.email,
        updatedAt: Date.now(),
    };
    const tmpActive = `${AG_ACTIVE_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmpActive, JSON.stringify(activePayload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpActive, AG_ACTIVE_PATH);
    const cliEnv = getJcodeCliEnv();
    if (restartDaemon) {
        try {
            execFileSync(JCODE_BIN, ["server", "stop", "--no-update"], {
                encoding: "utf8",
                timeout: 8000,
                stdio: ["ignore", "pipe", "ignore"],
                env: cliEnv,
            });
        }
        catch { }
    }
    if (!quiet) {
        let authSummary = "";
        try {
            const out = execFileSync(JCODE_BIN, ["auth", "status", "--no-update"], {
                encoding: "utf8",
                timeout: 8000,
                stdio: ["ignore", "pipe", "ignore"],
                env: cliEnv,
            });
            const agLine = out.split("\n").find((l) => l.startsWith("antigravity\t"));
            if (agLine)
                authSummary = agLine.trim();
        }
        catch { }
        console.log(`Switched jcode Antigravity -> ${account.alias} (${account.email} | ${account.label})`);
        if (restartDaemon)
            console.log("jcode daemon stopped (will auto-start with new account on next request).");
        if (authSummary)
            console.log(`jcode auth: ${authSummary}`);
    }
}
const rawArgs = process.argv.slice(2);
const restartDaemon = rawArgs.includes("--restart") || rawArgs.includes("-r");
const forceLive = rawArgs.includes("--live") || rawArgs.includes("-f");
const forceCache = rawArgs.includes("--cache");
const jsonOutput = rawArgs.includes("--json");
const doSwitch = rawArgs.includes("--switch");
const onlyIfFull = rawArgs.includes("--if-full");
const groupArg = (rawArgs.find((a) => a.startsWith("--group=")) || "").slice(8).toLowerCase() || "gemini";
const excludeRaw = (rawArgs.find((a) => a.startsWith("--exclude=")) || "").slice(10);
const excludeSet = new Set(excludeRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean));
const args = rawArgs.filter((a) => !["--restart", "-r", "--live", "-f", "--cache", "--json", "--switch", "--if-full"].includes(a) &&
    !a.startsWith("--group=") &&
    !a.startsWith("--exclude="));
const cmd = (args[0] || "list").trim().toLowerCase();
const accounts = discoverAccounts();
const current = getCurrentJcodeAccount();
if (accounts.length === 0) {
    console.error(`No T3 Code Antigravity accounts found in ${T3_AG_DIR}`);
    process.exit(1);
}
if (cmd === "best") {
    const group = groupArg === "3p" ? "3p" : "gemini";
    const runPick = () => {
        const freshCurrent = getCurrentJcodeAccount();
        const prevAcc = current ? accounts.find((a) => isSameAccount(current, a)) || null : null;
        const freshAcc = freshCurrent ? accounts.find((a) => isSameAccount(freshCurrent, a)) || null : null;
        // Double-check: if another concurrent thread already switched away from our pre-lock account, reuse it
        if (doSwitch &&
            prevAcc &&
            freshAcc &&
            freshAcc.hash !== prevAcc.hash) {
            if (!excludeSet.has(freshAcc.alias.toLowerCase())) {
                const limitsMap = loadT3UsageLimits();
                const u = getGroupUsage(limitsMap.get(freshAcc.hash), group);
                if (u.usedPercent < 99.5) {
                    return {
                        switched: true,
                        reusedConcurrentSwitch: true,
                        from: prevAcc.alias,
                        fromEmail: prevAcc.email,
                        account: freshAcc,
                        usedPercent: u.usedPercent,
                    };
                }
            }
        }
        const picked = pickBestAccount(accounts, freshCurrent, {
            group,
            exclude: excludeSet,
            onlyIfCurrentFull: onlyIfFull,
        });
        if (picked.switched && doSwitch) {
            switchTo(picked.account, { restartDaemon, quiet: jsonOutput });
        }
        return picked;
    };
    const picked = doSwitch ? await withSwitchLock(runPick) : runPick();
    if (jsonOutput) {
        console.log(JSON.stringify(picked.switched
            ? {
                switched: true,
                ...(picked.reusedConcurrentSwitch ? { reusedConcurrentSwitch: true } : {}),
                from: picked.from,
                fromEmail: picked.fromEmail,
                to: picked.account.alias,
                toEmail: picked.account.email,
                label: picked.account.label,
                usedPercent: Math.round(picked.usedPercent),
            }
            : picked));
    }
    else if (!doSwitch) {
        if (picked.switched) {
            console.log(`Best (${groupArg}): ${picked.account.alias} (${Math.round(picked.usedPercent)}% used)`);
        }
        else {
            console.log(`No switch needed/available (${picked.reason})`);
        }
    }
    process.exit(0);
}
if (cmd === "list" || cmd === "status" || cmd === "-l" || cmd === "--list") {
    await printList(accounts, current, { live: forceLive && !forceCache });
    process.exit(0);
}
if (cmd === "limits" || cmd === "usage") {
    await printLimitsOnly(accounts, current, { live: !forceCache });
    process.exit(0);
}
if (cmd === "sync") {
    if (!current || (!current.email && !current.hash)) {
        console.error("No active jcode Antigravity account to sync. Run: jcode-ag <alias>");
        process.exit(1);
    }
    const match = accounts.find((a) => isSameAccount(current, a));
    if (!match) {
        console.error(`Active jcode account (${current.email || current.hash}) not found in T3 Code profiles.`);
        process.exit(1);
    }
    await withSwitchLock(() => switchTo(match, { restartDaemon }));
    process.exit(0);
}
const num = Number.parseInt(cmd, 10);
const target = (Number.isInteger(num) && num >= 1 && num <= accounts.length ? accounts[num - 1] : null) ||
    accounts.find((a) => a.alias.toLowerCase() === cmd ||
        a.email.toLowerCase() === cmd ||
        a.email.toLowerCase().startsWith(cmd) ||
        a.hash.toLowerCase().startsWith(cmd));
if (!target) {
    console.error(`Account "${args[0]}" not found.\n`);
    await printList(accounts, current);
    process.exit(1);
}
await withSwitchLock(() => switchTo(target, { restartDaemon }));
