#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runConfig } from "./commands/config.js";
import { runDoctor } from "./commands/doctor.js";
import { runClear, runInstall, runSetup } from "./commands/setup.js";
import { runUninstall } from "./commands/uninstall.js";
import { runUpdate } from "./commands/update.js";
import { getPackageVersion } from "./core/paths.js";

const __dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cmd = args[0];

function printHelp(): void {
  console.log(`jcode-t3code-acp — J-Code ACP wrapper & T3 Code bridge (Node & Bun)

Usage:
  jcode-t3code-acp              Run ACP wrapper over stdio (used by T3 Code)
  jcode-t3code-acp install      Configure T3 Code settings.json, ~/.jcode/mcp.json, & agy-shim
                                [--source=auto|t3|jcode] [--no-models-dev] [--use-runtime-path]
  jcode-t3code-acp setup        Alias for install
  jcode-t3code-acp uninstall    Remove T3 Code & MCP wiring [--purge] [--dry-run]
  jcode-t3code-acp config       Manage account source, provider filters, & models.dev sync
  jcode-t3code-acp update       Update global install from npm (or --github) & re-run install
  jcode-t3code-acp clear        Clear J-Code & T3 Code model/account caches
  jcode-t3code-acp doctor       Check runtime, binaries, accounts, and config paths
  jcode-t3code-acp mcp-bridge   Run T3 Code HTTP->stdio MCP bridge
  jcode-t3code-acp switch-ag    Run Antigravity account switcher (pass args through)
  jcode-t3code-acp agy-shim     Run T3-isolated agy CLI shim (used via JCODE_ANTIGRAVITY_CLI)
  jcode-t3code-acp --version    Print package version
  jcode-t3code-acp --help       Show this help`);
}

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  printHelp();
  process.exit(0);
}

if (cmd === "--version" || cmd === "-v") {
  console.log(getPackageVersion());
  process.exit(0);
}

if (cmd === "install") {
  await runInstall(args.slice(1));
  process.exit(0);
}

if (cmd === "setup") {
  await runSetup(args.slice(1));
  process.exit(0);
}

if (cmd === "uninstall" || cmd === "remove") {
  runUninstall(args.slice(1));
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
  await import("./bridge/mcp-bridge.js");
} else if (cmd === "agy-shim") {
  process.argv.splice(2, 1);
  await import("./bridge/agy-shim.js");
} else if (cmd === "switch-ag") {
  const res = spawnSync(
    process.execPath,
    [path.join(__dir, "accounts", "switch-ag.js"), ...args.slice(1)],
    {
      stdio: "inherit",
    }
  );
  process.exit(res.status ?? 0);
} else {
  await import("./acp/index.js");
}
