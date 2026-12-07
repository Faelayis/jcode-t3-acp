import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getT3AcpModelOptionsCachePath } from "../accounts/index.js";
import { normalizeAccountSource, readAcpConfig, updateAcpConfig } from "../core/config.js";
import { getModelsDevCachePath, refreshModelsDevCache } from "../core/model-names.js";
import { AGY_SHIM_PATH, JCODE_DIR, T3_DIR, resolvePreferredRuntime } from "../core/paths.js";

function distScript(relPath: string): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", relPath);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

export function clearModelCaches(): string[] {
  const targets = [
    path.join(JCODE_DIR, "acp-model-catalog-cache.json"),
    path.join(T3_DIR, "caches", "jcode.json"),
    getT3AcpModelOptionsCachePath(T3_DIR, "jcode"),
    getModelsDevCachePath(JCODE_DIR),
  ];
  const cleared: string[] = [];
  for (const target of targets) {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
      cleared.push(target);
    }
  }
  return cleared;
}

export function runClear(): void {
  const cleared = clearModelCaches();
  if (cleared.length === 0) {
    console.log("No J-Code / T3 model caches found to clear.");
  } else {
    console.log("Cleared model caches:");
    for (const filePath of cleared) {
      console.log(`  - ${filePath}`);
    }
  }
  console.log(
    "Refresh the J-Code provider in T3 Settings (or open a new thread) to reload models."
  );
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function runSetup(args: string[] = []): Promise<void> {
  const runtimeBin = resolvePreferredRuntime();
  const acpEntry = distScript("cli.js");
  const bridgeEntry = distScript(path.join("bridge", "mcp-bridge.js"));

  let requestedSource: ReturnType<typeof normalizeAccountSource> = null;
  let modelsDevFlag: boolean | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--source=")) {
      const val = normalizeAccountSource(arg.slice("--source=".length));
      if (!val) {
        console.error(
          `Invalid --source value "${arg.slice("--source=".length)}". Expected: auto | t3 | jcode`
        );
        process.exit(1);
      }
      requestedSource = val;
    } else if (arg === "--source" && args[i + 1]) {
      const val = normalizeAccountSource(args[i + 1]);
      if (!val) {
        console.error(`Invalid --source value "${args[i + 1]}". Expected: auto | t3 | jcode`);
        process.exit(1);
      }
      requestedSource = val;
      i++;
    } else if (arg === "--no-models-dev") {
      modelsDevFlag = false;
    } else if (arg === "--models-dev") {
      modelsDevFlag = true;
    }
  }

  if (requestedSource !== null || modelsDevFlag !== undefined) {
    updateAcpConfig(
      {
        ...(requestedSource !== null ? { accountSource: requestedSource } : {}),
        ...(modelsDevFlag !== undefined ? { modelsDevSync: modelsDevFlag } : {}),
      },
      JCODE_DIR
    );
  }
  const acpConfig = readAcpConfig(JCODE_DIR, process.env);

  // 1. Wire T3 Code providerInstances.jcode
  const t3SettingsPath = path.join(T3_DIR, "userdata", "settings.json");
  const t3Settings: Record<string, unknown> = fs.existsSync(t3SettingsPath)
    ? (JSON.parse(fs.readFileSync(t3SettingsPath, "utf8")) as Record<string, unknown>)
    : {};
  const providers = (
    typeof t3Settings.providerInstances === "object" && t3Settings.providerInstances
      ? { ...(t3Settings.providerInstances as Record<string, unknown>) }
      : {}
  ) as Record<string, unknown>;
  providers.jcode = {
    driver: "acpRegistry",
    displayName: "J-Code",
    enabled: true,
    config: {
      commandPath: runtimeBin,
      commandArgs: [acpEntry],
      source: "local",
    },
  };
  t3Settings.providerInstances = providers;
  writeJsonAtomic(t3SettingsPath, t3Settings);

  // 2. Wire ~/.jcode/mcp.json t3-code bridge
  const mcpPath = path.join(JCODE_DIR, "mcp.json");
  const mcpConfig: Record<string, unknown> = fs.existsSync(mcpPath)
    ? (JSON.parse(fs.readFileSync(mcpPath, "utf8")) as Record<string, unknown>)
    : { servers: {} };
  const servers = (
    typeof mcpConfig.servers === "object" && mcpConfig.servers
      ? { ...(mcpConfig.servers as Record<string, unknown>) }
      : {}
  ) as Record<string, unknown>;
  servers["t3-code"] = {
    command: runtimeBin,
    args: [bridgeEntry],
    env: {},
    shared: true,
  };
  mcpConfig.servers = servers;
  writeJsonAtomic(mcpPath, mcpConfig);

  // 3. Install JCODE_ANTIGRAVITY_CLI shim for jcode >= 1.4.0 multi-account & MCP proxy support
  const shimEntry = distScript(path.join("bridge", "agy-shim.js"));
  let shimStatus = "skipped";
  if (fs.existsSync(shimEntry)) {
    const shimDir = path.dirname(AGY_SHIM_PATH);
    const shimBase = path.basename(AGY_SHIM_PATH);
    fs.mkdirSync(shimDir, { recursive: true });
    if (process.platform === "win32") {
      if (path.basename(runtimeBin).toLowerCase().startsWith("bun")) {
        try {
          for (const name of fs.readdirSync(shimDir)) {
            if (name.startsWith(`${shimBase}.old`)) {
              try {
                fs.rmSync(path.join(shimDir, name), { force: true });
              } catch {}
            }
          }
        } catch {}

        const tmpShim = `${AGY_SHIM_PATH}.tmp.${process.pid}.exe`;
        const oldShim = `${AGY_SHIM_PATH}.old.${process.pid}`;
        try {
          execFileSync(runtimeBin, ["build", "--compile", shimEntry, "--outfile", tmpShim], {
            stdio: "pipe",
          });
          try {
            fs.renameSync(tmpShim, AGY_SHIM_PATH);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (
              (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
              fs.existsSync(AGY_SHIM_PATH)
            ) {
              fs.renameSync(AGY_SHIM_PATH, oldShim);
              fs.renameSync(tmpShim, AGY_SHIM_PATH);
              try {
                fs.rmSync(oldShim, { force: true });
              } catch {}
            } else {
              throw err;
            }
          }
          shimStatus = AGY_SHIM_PATH;
        } finally {
          try {
            if (fs.existsSync(tmpShim)) fs.rmSync(tmpShim, { force: true });
          } catch {}
        }
      } else {
        shimStatus = "skipped (bun required to compile agy-shim.exe on Windows)";
      }
    } else {
      const wrapper = [
        "#!/bin/sh",
        `exec ${shQuote(runtimeBin)} ${shQuote(shimEntry)} "$@"`,
        "",
      ].join("\n");
      const tmp = `${AGY_SHIM_PATH}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, wrapper, { encoding: "utf8", mode: 0o755 });
      fs.renameSync(tmp, AGY_SHIM_PATH);
      shimStatus = AGY_SHIM_PATH;
    }
  }

  // 4. Clear T3 & wrapper model caches so T3 re-probes cleanly
  clearModelCaches();

  // 5. Prime compact models.dev name cache (best effort, 5s timeout)
  let modelsDevStatus = "disabled";
  if (acpConfig.modelsDevSync) {
    const primed = await refreshModelsDevCache({
      jcodeDir: JCODE_DIR,
      timeoutMs: 5000,
      env: process.env,
    });
    modelsDevStatus = primed
      ? `primed (${Object.keys(primed.names).length} entries)`
      : "deferred (offline or unreachable)";
  }

  console.log("Configured J-Code ACP for T3 Code:");
  console.log(`  Runtime:        ${runtimeBin}`);
  console.log(`  Account Source: ${acpConfig.accountSource}`);
  console.log(`  models.dev:     ${modelsDevStatus}`);
  console.log(`  T3 settings:    ${t3SettingsPath}`);
  console.log(`  J-Code MCP:     ${mcpPath}`);
  console.log(`  AGY Shim:       ${shimStatus}`);
  console.log("Refresh the J-Code provider in T3 Settings (or open a new thread).");
}
