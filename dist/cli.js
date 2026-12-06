#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runClear, runDoctor, runSetup } from "./lib/setup.js";
const __dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cmd = args[0];
function printHelp() {
    console.log(`jcode-t3-acp — J-Code ACP wrapper & T3 Code bridge (Node & Bun)

Usage:
  jcode-t3-acp              Run ACP wrapper over stdio (used by T3 Code)
  jcode-t3-acp setup        Configure T3 Code settings.json & ~/.jcode/mcp.json
  jcode-t3-acp clear        Clear J-Code & T3 Code model caches
  jcode-t3-acp doctor       Check runtime, binaries, and config paths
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
    const pkgPath = path.resolve(__dir, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    console.log(pkg.version || "0.0.0");
    process.exit(0);
}
if (cmd === "setup") {
    runSetup();
    process.exit(0);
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
