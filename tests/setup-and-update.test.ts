import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(rootDir, "dist", "cli.js");

function makeDummyExecutable(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, process.platform === "win32" ? "MZ" : "#!/bin/sh\nexit 0\n", {
    encoding: "utf8",
    mode: 0o755,
  });
}

describe("jcode-t3code-acp install, uninstall, postinstall, and npm update", () => {
  it("install/setup wires bare CLI commandPath when global bins exist on PATH and falls back cleanly otherwise", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3code-setup-"));
    try {
      const { resolveSetupCommands } = await import("../dist/commands/setup.js");
      const fakeBinDir = path.join(tmpRoot, "bin");
      const ext = process.platform === "win32" ? ".exe" : "";
      makeDummyExecutable(path.join(fakeBinDir, `jcode-t3code-acp${ext}`));
      makeDummyExecutable(path.join(fakeBinDir, `jcode-t3code-mcp-bridge${ext}`));

      const bare = resolveSetupCommands({
        env: { PATH: fakeBinDir },
        runtimeBin: "/usr/bin/bun",
        acpEntry: "/pkg/dist/cli.js",
        bridgeEntry: "/pkg/dist/bridge/mcp-bridge.js",
      });
      assert.equal(bare.mode, "bare-bin");
      assert.equal(bare.acpCommandPath, "jcode-t3code-acp");
      assert.deepEqual(bare.acpCommandArgs, []);
      assert.equal(bare.mcpCommand, "jcode-t3code-mcp-bridge");
      assert.deepEqual(bare.mcpArgs, []);

      // Explicit opt-out via --use-runtime-path
      const explicit = resolveSetupCommands({
        useRuntimePath: true,
        env: { PATH: fakeBinDir },
        runtimeBin: "/usr/bin/bun",
        acpEntry: "/pkg/dist/cli.js",
        bridgeEntry: "/pkg/dist/bridge/mcp-bridge.js",
      });
      assert.equal(explicit.mode, "runtime-explicit");
      assert.equal(explicit.acpCommandPath, "/usr/bin/bun");
      assert.deepEqual(explicit.acpCommandArgs, ["/pkg/dist/cli.js"]);

      // Windows .cmd batch shim must fall back to runtime path because T3 rejects .cmd/.bat
      const winCmdDir = path.join(tmpRoot, "win-npm");
      fs.mkdirSync(winCmdDir, { recursive: true });
      fs.writeFileSync(path.join(winCmdDir, "jcode-t3code-acp.cmd"), "@echo off\r\n", "utf8");
      const winFallback = resolveSetupCommands({
        env: { PATH: winCmdDir },
        runtimeBin: "C:\\bun\\bun.exe",
        acpEntry: "C:\\pkg\\dist\\cli.js",
        bridgeEntry: "C:\\pkg\\dist\\bridge\\mcp-bridge.js",
        platform: "win32",
      });
      assert.equal(winFallback.mode, "runtime-fallback-cmd");
      assert.equal(winFallback.acpCommandPath, "C:\\bun\\bun.exe");
      assert.deepEqual(winFallback.acpCommandArgs, ["C:\\pkg\\dist\\cli.js"]);
      assert.match(winFallback.warning || "", /Windows batch shim/i);

      // End-to-end CLI `install` writes bare binary config to T3 settings.json & ~/.jcode/mcp.json
      const t3Home = path.join(tmpRoot, "t3");
      const jcodeHome = path.join(tmpRoot, "jcode");
      const out = execFileSync(process.execPath, [cliPath, "install", "--no-models-dev"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ""}`,
          T3_HOME: t3Home,
          JCODE_HOME: jcodeHome,
        },
      });
      assert.match(out, /jcode-t3code-acp \(bare-bin\)/);

      const settings = JSON.parse(
        fs.readFileSync(path.join(t3Home, "userdata", "settings.json"), "utf8")
      ) as {
        providerInstances: {
          jcode: { config: { commandPath: string; commandArgs: string[]; source: string } };
        };
      };
      assert.equal(settings.providerInstances.jcode.config.commandPath, "jcode-t3code-acp");
      assert.deepEqual(settings.providerInstances.jcode.config.commandArgs, []);
      assert.equal(settings.providerInstances.jcode.config.source, "local");

      const mcp = JSON.parse(fs.readFileSync(path.join(jcodeHome, "mcp.json"), "utf8")) as {
        servers: Record<string, { command: string; args: string[] }>;
      };
      assert.equal(mcp.servers["t3-code"].command, "jcode-t3code-mcp-bridge");
      assert.deepEqual(mcp.servers["t3-code"].args, []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("uninstall cleanly removes jcode wiring while preserving other providers, MCP servers, and OAuth tokens", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3code-uninstall-"));
    try {
      const t3Home = path.join(tmpRoot, "t3");
      const jcodeHome = path.join(tmpRoot, "jcode");
      const settingsPath = path.join(t3Home, "userdata", "settings.json");
      const mcpPath = path.join(jcodeHome, "mcp.json");
      const oauthPath = path.join(jcodeHome, "antigravity_oauth.json");
      const acpCfgPath = path.join(jcodeHome, "acp-config.json");
      const shimPath = path.join(
        jcodeHome,
        "bin",
        process.platform === "win32" ? "agy-shim.exe" : "agy-shim"
      );

      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.mkdirSync(path.dirname(shimPath), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          providerInstances: {
            jcode: { driver: "acpRegistry", config: { commandPath: "jcode-t3code-acp" } },
            antigravity: { driver: "antigravity", enabled: true },
          },
        }),
        "utf8"
      );
      fs.writeFileSync(
        mcpPath,
        JSON.stringify({
          servers: {
            "t3-code": { command: "jcode-t3code-mcp-bridge", args: [] },
            "chrome-use": { command: "chrome-use", args: ["mcp"] },
          },
        }),
        "utf8"
      );
      fs.writeFileSync(oauthPath, JSON.stringify({ email: "keep@example.com" }), "utf8");
      fs.writeFileSync(acpCfgPath, JSON.stringify({ accountSource: "t3" }), "utf8");
      fs.writeFileSync(shimPath, "shim", "utf8");

      // 1. --dry-run modifies nothing
      const dryOut = execFileSync(process.execPath, [cliPath, "uninstall", "--dry-run"], {
        encoding: "utf8",
        env: { ...process.env, T3_HOME: t3Home, JCODE_HOME: jcodeHome },
      });
      assert.match(dryOut, /\[dry-run\] Would remove/);
      assert.equal(fs.existsSync(shimPath), true);

      // 2. Default uninstall removes wiring + shim, keeps acp-config.json, unrelated providers, and OAuth
      execFileSync(process.execPath, [cliPath, "uninstall"], {
        encoding: "utf8",
        env: { ...process.env, T3_HOME: t3Home, JCODE_HOME: jcodeHome },
      });
      const settingsAfter = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        providerInstances: Record<string, unknown>;
      };
      assert.equal("jcode" in settingsAfter.providerInstances, false);
      assert.equal("antigravity" in settingsAfter.providerInstances, true);

      const mcpAfter = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
        servers: Record<string, unknown>;
      };
      assert.equal("t3-code" in mcpAfter.servers, false);
      assert.equal("chrome-use" in mcpAfter.servers, true);
      assert.equal(fs.existsSync(shimPath), false);
      assert.equal(fs.existsSync(acpCfgPath), true);
      assert.equal(fs.existsSync(oauthPath), true);

      // 3. --purge removes acp-config.json too, still preserves OAuth tokens
      execFileSync(process.execPath, [cliPath, "uninstall", "--purge"], {
        encoding: "utf8",
        env: { ...process.env, T3_HOME: t3Home, JCODE_HOME: jcodeHome },
      });
      assert.equal(fs.existsSync(acpCfgPath), false);
      assert.equal(fs.existsSync(oauthPath), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("postinstall guards prevent running in CI, local source repos, or non-global installs", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3code-postinstall-"));
    try {
      const { shouldRunPostinstall } = await import("../dist/commands/postinstall.js");

      // Local source checkout (has src/) must always skip
      const localRepo = path.join(tmpRoot, "repo");
      fs.mkdirSync(path.join(localRepo, "src"), { recursive: true });
      assert.equal(
        shouldRunPostinstall({ env: { npm_config_global: "true" }, packageRoot: localRepo }).run,
        false
      );

      // Installed package without src/
      const bunGlobalPkg = path.join(
        tmpRoot,
        ".bun",
        "install",
        "global",
        "node_modules",
        "@faelayis",
        "jcode-t3code-acp"
      );
      fs.mkdirSync(bunGlobalPkg, { recursive: true });

      assert.equal(
        shouldRunPostinstall({ env: { CI: "true" }, packageRoot: bunGlobalPkg }).run,
        false
      );
      assert.equal(
        shouldRunPostinstall({
          env: { JCODE_T3CODE_ACP_SKIP_POSTINSTALL: "1" },
          packageRoot: bunGlobalPkg,
        }).run,
        false
      );

      const bunGlobalRes = shouldRunPostinstall({
        env: {},
        packageRoot: bunGlobalPkg,
        platform: "win32",
      });
      assert.equal(bunGlobalRes.run, true);
      assert.equal(bunGlobalRes.assumeGlobalBin, true);

      const projectDepPkg = path.join(
        tmpRoot,
        "my-app",
        "node_modules",
        "@faelayis",
        "jcode-t3code-acp"
      );
      fs.mkdirSync(projectDepPkg, { recursive: true });
      assert.equal(shouldRunPostinstall({ env: {}, packageRoot: projectDepPkg }).run, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("update checks npm registry version by default and honors scoped Bun cache cleanup", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3code-npm-upd-"));
    const remoteVersion = "9.9.9";
    const server = http.createServer((req, res) => {
      if (req.url === "/%40faelayis%2Fjcode-t3code-acp/latest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "@faelayis/jcode-t3code-acp", version: remoteVersion }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      const registryUrl = `http://127.0.0.1:${addr.port}`;

      const tmpBun = path.join(tmpRoot, "bun");
      const tmpPkgDir = path.join(
        tmpBun,
        "install",
        "global",
        "node_modules",
        "@faelayis",
        "jcode-t3code-acp"
      );
      const tmpCache = path.join(tmpBun, "install", "cache");
      const scopedCacheEntry = path.join(tmpCache, "@faelayis+jcode-t3code-acp@0.4.1@@@1");
      fs.mkdirSync(tmpPkgDir, { recursive: true });
      fs.mkdirSync(scopedCacheEntry, { recursive: true });
      fs.writeFileSync(
        path.join(tmpPkgDir, "package.json"),
        JSON.stringify({ name: "@faelayis/jcode-t3code-acp", version: "0.4.1" }),
        "utf8"
      );

      const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [cliPath, "update", "--check", "--bun"], {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              BUN_INSTALL: tmpBun,
              JCODE_UPDATE_REGISTRY_URL: registryUrl,
            },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on("error", reject);
          child.on("close", (status) => {
            resolve({ status, stdout, stderr });
          });
        }
      );
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Source:\s+npm \(latest\)/);
      assert.match(res.stdout, /Latest:\s+v9\.9\.9/);
      assert.match(res.stdout, /Status:\s+Update available/);

      const { clearBunPackageCache, compareSemver } = await import("../dist/commands/update.js");
      assert.equal(compareSemver("0.4.1", "9.9.9"), -1);
      assert.equal(compareSemver("9.9.9", "9.9.9"), 0);
      assert.deepEqual(clearBunPackageCache(tmpCache), ["@faelayis+jcode-t3code-acp@0.4.1@@@1"]);
      assert.equal(fs.existsSync(scopedCacheEntry), false);
    } finally {
      server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
