#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { discoverNativeJcodeAntigravityAccount, discoverT3AntigravityAccounts, loadT3AntigravityCacheMeta, resolveActiveAntigravityAccount, writeAccountStateFile, } from "./lib/accounts.js";
import { readAcpConfig } from "./lib/acp-config.js";
import { AGY_BIN, AGY_SHIM_PATH, HOME_DIR, JCODE_BIN, JCODE_DIR, T3_DIR } from "./lib/paths.js";
const T3_AG_DIR = path.join(T3_DIR, "userdata", "providers", "antigravity");
const JCODE_OAUTH_PATH = path.join(JCODE_DIR, "antigravity_oauth.json");
const JCODE_OAUTH_BAK = path.join(JCODE_DIR, "antigravity_oauth.bak");
const JCODE_OAUTH_LOCK = path.join(JCODE_DIR, "antigravity_oauth.switch.lock");
const AG_ACTIVE_PATH = path.join(JCODE_DIR, "ag-active.json");
function getJcodeCliEnv() {
    return {
        ...process.env,
        ...(!process.env.JCODE_ANTIGRAVITY_CLI && fs.existsSync(AGY_SHIM_PATH)
            ? { JCODE_ANTIGRAVITY_CLI: AGY_SHIM_PATH }
            : {}),
    };
}
function isSameAccount(current, acc) {
    if (!current || !acc)
        return false;
    if (current.mode === "jcode" || acc.mode === "jcode") {
        return current.mode === "jcode" && acc.mode === "jcode";
    }
    if (current.hash && acc.hash && current.hash === acc.hash)
        return true;
    if (current.email && acc.email && current.email.toLowerCase() === acc.email.toLowerCase())
        return true;
    return false;
}
function loadT3UsageLimits() {
    const byHash = new Map();
    for (const [hash, meta] of loadT3AntigravityCacheMeta(T3_DIR).entries()) {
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
            if (typeof frac !== "number" || !Number.isFinite(frac) || !bucket.id)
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
        if (account.mode !== "t3" || !fs.existsSync(AGY_BIN) || !fs.existsSync(account.tokenPath)) {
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
            timeout: 15_000,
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
        if (res && accounts[i]?.hash) {
            byHash.set(accounts[i].hash, res);
            liveCount++;
        }
    });
    return { byHash, liveCount };
}
async function printAccountsWithBars(accounts, nativeAccount, current, { showHeader, showUsageHint, live = false }) {
    const { byHash: limitsMap, liveCount } = await loadLimitsMap(accounts, { live });
    let sourceNote;
    if (live && accounts.length > 0 && liveCount === accounts.length) {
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
    if (nativeAccount) {
        if (accounts.length > 0)
            console.log("");
        const active = isSameAccount(current, nativeAccount);
        const mark = active ? "*" : " ";
        console.log(`${mark} [jcode] ${nativeAccount.label}${nativeAccount.email ? ` (${nativeAccount.email})` : ""}`);
    }
    if (showUsageHint) {
        console.log("\nUsage: jcode-switch-ag <alias|email|number|jcode|sync|list|limits> [--live] [--restart]");
    }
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
            const code = err?.code;
            if (code === "EEXIST") {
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
function stopJcodeDaemonIfRequested(restartDaemon, cliEnv) {
    if (!restartDaemon)
        return;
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
function switchTo(account, { restartDaemon = false, quiet = false } = {}) {
    fs.mkdirSync(JCODE_DIR, { recursive: true });
    if (account.mode === "jcode") {
        writeAccountStateFile(AG_ACTIVE_PATH, {
            mode: "jcode",
            hash: "",
            alias: "jcode",
            email: account.email || "",
            updatedAt: Date.now(),
        });
        const cliEnv = getJcodeCliEnv();
        stopJcodeDaemonIfRequested(restartDaemon, cliEnv);
        if (!quiet) {
            console.log(`Switched jcode Antigravity -> jcode (${account.email ? `${account.email} | ` : ""}${account.label})`);
            if (restartDaemon)
                console.log("jcode daemon stopped (will auto-start with native account on next request).");
        }
        return;
    }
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
    writeAccountStateFile(AG_ACTIVE_PATH, {
        mode: "t3",
        hash: account.hash,
        alias: account.alias,
        email: account.email,
        updatedAt: Date.now(),
    });
    const cliEnv = getJcodeCliEnv();
    stopJcodeDaemonIfRequested(restartDaemon, cliEnv);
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
async function main() {
    const rawArgs = process.argv.slice(2);
    const restartDaemon = rawArgs.includes("--restart") || rawArgs.includes("-r");
    const forceLive = rawArgs.includes("--live") || rawArgs.includes("-f");
    const forceCache = rawArgs.includes("--cache");
    const args = rawArgs.filter((a) => !["--restart", "-r", "--live", "-f", "--cache"].includes(a));
    const cmd = (args[0] || "list").trim().toLowerCase();
    if (cmd === "best") {
        console.error("Auto-switching (`best`) was removed for ToS compliance. Pick an account manually with: jcode-switch-ag <alias|email|number|jcode> or the T3 Code Account menu.");
        process.exit(1);
    }
    const acpConfig = readAcpConfig(JCODE_DIR, process.env);
    const t3Accounts = discoverT3AntigravityAccounts(T3_DIR);
    const nativeAccount = discoverNativeJcodeAntigravityAccount({
        homeDir: HOME_DIR,
        jcodeDir: JCODE_DIR,
        t3Accounts,
        includePlaceholder: acpConfig.accountSource === "jcode" || t3Accounts.length === 0,
    });
    const current = resolveActiveAntigravityAccount({
        source: acpConfig.accountSource,
        instanceStatePath: process.env.JCODE_AG_STATE_PATH,
        jcodeDir: JCODE_DIR,
        t3Dir: T3_DIR,
        homeDir: HOME_DIR,
        env: process.env,
    });
    if (t3Accounts.length === 0 && !nativeAccount) {
        console.error(`No Antigravity accounts found in ${T3_AG_DIR}`);
        process.exit(1);
    }
    if (cmd === "list" || cmd === "status" || cmd === "-l" || cmd === "--list") {
        await printAccountsWithBars(t3Accounts, nativeAccount, current, {
            showHeader: false,
            showUsageHint: true,
            live: forceLive && !forceCache,
        });
        process.exit(0);
    }
    if (cmd === "limits" || cmd === "usage") {
        await printAccountsWithBars(t3Accounts, nativeAccount, current, {
            showHeader: true,
            showUsageHint: false,
            live: !forceCache,
        });
        process.exit(0);
    }
    if (cmd === "jcode" || cmd === "native") {
        const targetNative = nativeAccount ||
            discoverNativeJcodeAntigravityAccount({
                homeDir: HOME_DIR,
                jcodeDir: JCODE_DIR,
                t3Accounts,
                includePlaceholder: true,
            });
        if (!targetNative) {
            console.error("Native J-Code account option is unavailable.");
            process.exit(1);
        }
        await withSwitchLock(() => switchTo(targetNative, { restartDaemon }));
        process.exit(0);
    }
    if (cmd === "sync") {
        if (!current || (!current.email && !current.hash)) {
            console.error("No active jcode Antigravity account to sync. Run: jcode-switch-ag <alias>");
            process.exit(1);
        }
        if (current.mode === "jcode" && nativeAccount) {
            await withSwitchLock(() => switchTo(nativeAccount, { restartDaemon }));
            process.exit(0);
        }
        const match = t3Accounts.find((a) => isSameAccount(current, a));
        if (!match) {
            console.error(`Active jcode account (${current.email || current.hash}) not found in T3 Code profiles.`);
            process.exit(1);
        }
        await withSwitchLock(() => switchTo(match, { restartDaemon }));
        process.exit(0);
    }
    const num = Number.parseInt(cmd, 10);
    const target = (Number.isInteger(num) && num >= 1 && num <= t3Accounts.length ? t3Accounts[num - 1] : null) ||
        t3Accounts.find((a) => a.alias.toLowerCase() === cmd ||
            a.email.toLowerCase() === cmd ||
            a.email.toLowerCase().startsWith(cmd) ||
            a.hash.toLowerCase().startsWith(cmd));
    if (!target) {
        console.error(`Account "${args[0]}" not found.\n`);
        await printAccountsWithBars(t3Accounts, nativeAccount, current, {
            showHeader: false,
            showUsageHint: true,
            live: false,
        });
        process.exit(1);
    }
    await withSwitchLock(() => switchTo(target, { restartDaemon }));
}
void main();
