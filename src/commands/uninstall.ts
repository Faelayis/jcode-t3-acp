import fs from "node:fs";
import path from "node:path";
import { getAcpConfigPath } from "../core/config.js";
import { AGY_SHIM_PATH, JCODE_DIR, T3_DIR } from "../core/paths.js";
import { clearModelCaches } from "./setup.js";

export interface UninstallResult {
  dryRun: boolean;
  purge: boolean;
  removedT3Provider: boolean;
  removedMcpServer: boolean;
  removedFiles: string[];
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function printUninstallHelp(): void {
  console.log(`jcode-t3code-acp uninstall — Remove J-Code ACP & MCP bridge wiring

Usage:
  jcode-t3code-acp uninstall [options]

Options:
  --purge       Also remove wrapper config & state files (acp-config.json, tokens-config.json, ag-active.json, t3-mcp-bridge.json)
  --dry-run     Show what would be removed without modifying files
  --quiet, -q   Suppress output
  --help, -h    Show this help`);
}

/**
 * Cleanly remove `providerInstances.jcode` from T3 settings, `t3-code` from J-Code `mcp.json`,
 * `agy-shim` binaries, and cached model catalogs. Never removes OAuth tokens or unrelated config.
 */
export function runUninstall(args: string[] = []): UninstallResult {
  let purge = false;
  let dryRun = false;
  let quiet = false;

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      printUninstallHelp();
      return {
        dryRun: true,
        purge: false,
        removedT3Provider: false,
        removedMcpServer: false,
        removedFiles: [],
      };
    }
    if (arg === "--purge") purge = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--quiet" || arg === "-q") quiet = true;
  }

  let removedT3Provider = false;
  const t3SettingsPath = path.join(T3_DIR, "userdata", "settings.json");
  if (fs.existsSync(t3SettingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(t3SettingsPath, "utf8")) as Record<string, unknown>;
      const instances =
        typeof parsed.providerInstances === "object" && parsed.providerInstances
          ? ({ ...(parsed.providerInstances as Record<string, unknown>) } as Record<
              string,
              unknown
            >)
          : null;
      if (instances && "jcode" in instances) {
        removedT3Provider = true;
        if (!dryRun) {
          delete instances.jcode;
          parsed.providerInstances = instances;
          writeJsonAtomic(t3SettingsPath, parsed);
        }
      }
    } catch {
      // Leave unreadable settings file untouched
    }
  }

  let removedMcpServer = false;
  const mcpPath = path.join(JCODE_DIR, "mcp.json");
  if (fs.existsSync(mcpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as Record<string, unknown>;
      const servers =
        typeof parsed.servers === "object" && parsed.servers
          ? ({ ...(parsed.servers as Record<string, unknown>) } as Record<string, unknown>)
          : null;
      if (servers && "t3-code" in servers) {
        removedMcpServer = true;
        if (!dryRun) {
          delete servers["t3-code"];
          parsed.servers = servers;
          writeJsonAtomic(mcpPath, parsed);
        }
      }
    } catch {
      // Leave unreadable mcp.json untouched
    }
  }

  const removedFiles: string[] = [];
  const shimDir = path.dirname(AGY_SHIM_PATH);
  const shimCandidates = [
    AGY_SHIM_PATH,
    path.join(shimDir, "agy-shim"),
    path.join(shimDir, "agy-shim.exe"),
  ];
  try {
    if (fs.existsSync(shimDir)) {
      for (const entry of fs.readdirSync(shimDir)) {
        if (entry.startsWith("agy-shim.old.") || entry.startsWith("agy-shim.exe.old.")) {
          shimCandidates.push(path.join(shimDir, entry));
        }
      }
    }
  } catch {}

  for (const target of new Set(shimCandidates)) {
    if (fs.existsSync(target)) {
      if (!dryRun) {
        try {
          fs.rmSync(target, { force: true });
        } catch {}
      }
      removedFiles.push(target);
    }
  }

  if (dryRun) {
    const cacheTargets = [
      path.join(JCODE_DIR, "acp-model-catalog-cache.json"),
      path.join(T3_DIR, "caches", "jcode.json"),
      path.join(JCODE_DIR, "models-dev-names-cache.json"),
    ];
    for (const target of cacheTargets) {
      if (fs.existsSync(target)) removedFiles.push(target);
    }
  } else {
    removedFiles.push(...clearModelCaches());
  }

  if (purge) {
    const purgeTargets = [
      getAcpConfigPath(JCODE_DIR),
      path.join(JCODE_DIR, "tokens-config.json"),
      path.join(JCODE_DIR, "ag-active.json"),
      path.join(JCODE_DIR, "t3-mcp-bridge.json"),
    ];
    for (const target of purgeTargets) {
      if (fs.existsSync(target)) {
        if (!dryRun) {
          try {
            fs.rmSync(target, { force: true });
          } catch {}
        }
        removedFiles.push(target);
      }
    }
  }

  if (!quiet) {
    const prefix = dryRun ? "[dry-run] Would remove" : "Removed";
    console.log(`Uninstalled J-Code ACP integration (${dryRun ? "dry run" : "complete"}):`);
    console.log(
      `  T3 settings:  ${removedT3Provider ? `${prefix} providerInstances.jcode (${t3SettingsPath})` : "not present"}`
    );
    console.log(
      `  J-Code MCP:   ${removedMcpServer ? `${prefix} servers["t3-code"] (${mcpPath})` : "not present"}`
    );
    console.log(
      `  Files:        ${removedFiles.length > 0 ? `${removedFiles.length} item(s)` : "none"}`
    );
    for (const filePath of removedFiles) {
      console.log(`    - ${filePath}`);
    }
    console.log(
      "To remove the CLI package itself, run: bun remove -g @faelayis/jcode-t3code-acp (or npm uninstall -g @faelayis/jcode-t3code-acp)"
    );
  }

  return {
    dryRun,
    purge,
    removedT3Provider,
    removedMcpServer,
    removedFiles,
  };
}
