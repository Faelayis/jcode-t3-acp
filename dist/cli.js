#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPackageVersion } from "./lib/paths.js";
import { runClear, runConfig, runDoctor, runSetup } from "./lib/setup.js";
import { runUpdate } from "./lib/update.js";
const __dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cmd = args[0];
function printHelp() {
    console.log(`jcode-t3-acp — J-Code ACP wrapper & T3 Code bridge (Node & Bun)

Usage:
  jcode-t3-acp              Run ACP wrapper over stdio (used by T3 Code)
  jcode-t3-acp setup        Configure T3 Code settings.json & ~/.jcode/mcp.json
                            [--source=auto|t3|jcode] [--no-models-dev]
  jcode-t3-acp config       Manage account source, provider filters, & models.dev sync
  jcode-t3-acp update       Update global install from GitHub main (bypasses Bun cache) & re-run setup
  jcode-t3-acp clear        Clear J-Code & T3 Code model/account caches
  jcode-t3-acp doctor       Check runtime, binaries, accounts, and config paths
  jcode-t3-acp mcp-bridge   Run T3 Code HTTP->stdio MCP bridge
  jcode-t3-acp switch-ag    Run Antigravity account switcher (pass args through)
  jcode-t3-acp agy-shim     Run T3-isolated agy CLI shim (used via JCODE_ANTIGRAVITY_CLI)
  jcode-t3-acp --version    Print package version
  jcode-t3-acp --help       Show this help`);
}
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    process.exit(0);
}
if (cmd === "--version" || cmd === "-v") {
    console.log(getPackageVersion());
    process.exit(0);
}
if (cmd === "setup") {
    await runSetup(args.slice(1));
    process.exit(0);
}
if (cmd === "config") {
    const code = await runConfig(args.slice(1));
    process.exit(code);
}
if (cmd === "update" || cmd === "upgrade") {
    const code = await runUpdate(args.slice(1));
    process.exit(code);
}
if (cmd === "clear" || cmd === "clear-cache") {
    runClear();
    process.exit(0);
}
if (cmd === "doctor") {
    runDoctor();
    process.exit(0);
}
if (cmd === "mcp-bridge") {
    await import("./mcp-bridge.js");
}
else if (cmd === "agy-shim") {
    process.argv.splice(2, 1);
    await import("./agy-shim.js");
}
else if (cmd === "switch-ag") {
    const res = spawnSync(process.execPath, [path.join(__dir, "switch-ag.js"), ...args.slice(1)], {
        stdio: "inherit",
    });
    process.exit(res.status ?? 0);
}
else {
    await import("./acp.js");
}
