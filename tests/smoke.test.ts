import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expectedVersion = (
  JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as { version: string }
).version;
const cliPath = path.join(rootDir, "dist", "cli.js");
const bridgePath = path.join(rootDir, "dist", "bridge", "mcp-bridge.js");
const switchAgPath = path.join(rootDir, "dist", "accounts", "switch-ag.js");

function hasExecutable(envVar: string, winSubpath: string[], unixNames: string[]): boolean {
  const candidates = [
    process.env[envVar],
    ...(process.platform === "win32"
      ? [
          path.join(
            process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
            ...winSubpath
          ),
        ]
      : unixNames.map((n) => (n.startsWith("~/") ? path.join(os.homedir(), n.slice(2)) : n))),
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    try {
      const res = spawnSync(bin, ["--version"], { stdio: "ignore", timeout: 3000 });
      if (res.status === 0) return true;
    } catch {}
  }
  return false;
}

const hasJcode = hasExecutable(
  "JCODE_BIN",
  ["jcode", "bin", "jcode.exe"],
  ["~/.local/bin/jcode", "/usr/local/bin/jcode", "jcode"]
);
const hasAgy = hasExecutable(
  "AGY_BIN",
  ["agy", "bin", "agy.exe"],
  ["~/.local/bin/agy", "/usr/local/bin/agy", "agy"]
);

describe("jcode-t3code-acp CLI", () => {
  it("prints help and version", () => {
    const help = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    assert.match(help, /jcode-t3code-acp/);
    assert.match(help, /\bupdate\b/);
    const ver = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" }).trim();
    assert.match(ver, /^\d+\.\d+\.\d+/);
    assert.equal(ver, expectedVersion);
  });

  it("runs doctor cleanly", () => {
    const out = execFileSync(process.execPath, [cliPath, "doctor"], { encoding: "utf8" });
    assert.match(out, /Runtime/);
    assert.match(out, /JCODE_BIN/);
  });

  it("clears J-Code and T3 model caches via clear subcommand", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-clear-test-"));
    try {
      const jcodeHome = path.join(tmpRoot, "jcode");
      const t3Home = path.join(tmpRoot, "t3");
      const jcodeCache = path.join(jcodeHome, "acp-model-catalog-cache.json");
      const mdevCache = path.join(jcodeHome, "models-dev-names-cache.json");
      const t3Cache = path.join(t3Home, "caches", "jcode.json");
      const t3OptsCache = path.join(
        t3Home,
        "caches",
        "acp-model-options-cba41e718b9d5ccf730046fde38974406c54e3b735bc99c9fc9244e515b71dd4.json"
      );
      fs.mkdirSync(path.dirname(jcodeCache), { recursive: true });
      fs.mkdirSync(path.dirname(t3Cache), { recursive: true });
      fs.writeFileSync(jcodeCache, "{}\n", "utf8");
      fs.writeFileSync(mdevCache, "{}\n", "utf8");
      fs.writeFileSync(t3Cache, "{}\n", "utf8");
      fs.writeFileSync(t3OptsCache, "{}\n", "utf8");

      const out = execFileSync(process.execPath, [cliPath, "clear"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.match(out, /Cleared model caches/);
      assert.equal(fs.existsSync(jcodeCache), false);
      assert.equal(fs.existsSync(mdevCache), false);
      assert.equal(fs.existsSync(t3Cache), false);
      assert.equal(fs.existsSync(t3OptsCache), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("mcp-bridge responds to initialize and ping over stdio", async () => {
    const child = spawn(process.execPath, [bridgePath], { stdio: ["pipe", "pipe", "pipe"] });
    const responses: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("mcp-bridge timed out"));
      }, 5000);

      let buf = "";
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          responses.push(JSON.parse(line) as Record<string, unknown>);
          if (responses.length >= 2) {
            clearTimeout(timer);
            child.stdin.end();
            child.kill();
            resolve();
          }
        }
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {} },
        }) + "\n"
      );
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
    });

    const initResp = responses.find((r) => r.id === 1);
    const pingResp = responses.find((r) => r.id === 2);
    assert.ok(initResp);
    const serverInfo = (initResp.result as { serverInfo?: { name?: string; version?: string } })
      ?.serverInfo;
    assert.equal(serverInfo?.name, "t3-code");
    assert.equal(serverInfo?.version, expectedVersion);
    assert.ok(pingResp);
  });

  (hasJcode ? it : it.skip)(
    "acp wrapper formats effort options in Title Case, discovers project skills/commands, and handles /status & /reload",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-acp-test-"));
      try {
        const writeSkill = (rel: string, content: string) => {
          const full = path.join(tmpDir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, "utf8");
        };
        writeSkill(
          ".agents/skills/demo-agent/SKILL.md",
          "---\nname: demo-agent\ndescription: Demo agent skill\n---\nbody\n"
        );
        writeSkill(
          ".claude/commands/demo-cmd.md",
          "---\ndescription: Demo claude command\n---\nbody\n"
        );
        writeSkill(
          ".cursor/skills/demo-cursor/SKILL.md",
          "---\nname: demo-cursor\ndescription: Demo cursor skill\n---\nbody\n"
        );
        writeSkill(
          ".opencode/skills/demo-opencode/SKILL.md",
          "---\nname: demo-opencode\ndescription: Demo opencode skill\n---\nbody\n"
        );

        const child = spawn(process.execPath, [cliPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, JCODE_SHARED_DAEMON: "1" },
        });

        let sessionResp: Record<string, unknown> | undefined;
        let sessionId: string | undefined;
        let commandsUpdate: Array<{ name: string; description?: string }> | undefined;
        let statusText = "";
        let statusDone = false;
        let versionText = "";
        let versionDone = false;

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill();
            reject(new Error("ACP wrapper test timed out"));
          }, 20000);

          let buf = "";
          child.stdout.on("data", (chunk: Buffer) => {
            buf += chunk.toString();
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg.id === 1) {
                child.stdin.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "session/new",
                    params: { cwd: tmpDir, mcpServers: [] },
                  }) + "\n"
                );
              } else if (msg.id === 2) {
                sessionResp = msg;
                const sid = (msg.result as { sessionId?: string })?.sessionId;
                sessionId = sid;
                if (sid) {
                  child.stdin.write(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 3,
                      method: "session/prompt",
                      params: { sessionId: sid, prompt: [{ type: "text", text: "/status" }] },
                    }) + "\n"
                  );
                }
              } else if (msg.id === 3) {
                statusDone = true;
                if (sessionId) {
                  child.stdin.write(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 4,
                      method: "session/prompt",
                      params: { sessionId, prompt: [{ type: "text", text: "/version" }] },
                    }) + "\n"
                  );
                }
              } else if (msg.id === 4) {
                versionDone = true;
              } else if (msg.method === "session/update") {
                const upd = (msg.params as { update?: Record<string, unknown> })?.update;
                if (upd?.sessionUpdate === "available_commands_update") {
                  commandsUpdate = upd.availableCommands as Array<{
                    name: string;
                    description?: string;
                  }>;
                } else if (upd?.sessionUpdate === "agent_message_chunk") {
                  const text = (upd.content as { text?: string })?.text;
                  if (typeof text === "string") {
                    if (!statusDone) statusText += text;
                    else versionText += text;
                  }
                }
              }
              if (sessionResp && commandsUpdate && statusDone && versionDone) {
                clearTimeout(timer);
                child.stdin.end();
                child.kill();
                resolve();
              }
            }
          });

          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: 1, clientCapabilities: {} },
            }) + "\n"
          );
        });

        assert.ok(sessionResp, "expected session/new response");
        const modelsBlock = (
          sessionResp.result as {
            models?: { availableModels?: Array<{ modelId: string; name: string }> };
          }
        )?.models;
        const availableModels = modelsBlock?.availableModels || [];
        assert.ok(availableModels.length > 0, "expected availableModels");
        const modelIds = availableModels.map((m) => m.modelId);
        assert.equal(
          new Set(modelIds).size,
          modelIds.length,
          "expected deduplicated unified model IDs"
        );
        const firstIndex = (id: string) => modelIds.indexOf(id);
        const g4Idx = firstIndex("gemini-4-hydrogen");
        const oaiIdx = firstIndex("gpt-6-luna");
        const cpIdx = firstIndex("claude-sonnet-4.6");
        if (g4Idx >= 0 && oaiIdx >= 0)
          assert.ok(g4Idx < oaiIdx, "expected antigravity primary before openai primary");
        if (oaiIdx >= 0 && cpIdx >= 0)
          assert.ok(oaiIdx < cpIdx, "expected openai primary before copilot primary");
        const g3Idx = firstIndex("gemini-3-flash");
        const g25Idx = firstIndex("gemini-2.5-flash");
        if (g4Idx >= 0 && g3Idx >= 0) assert.ok(g4Idx < g3Idx, "expected gemini-4 before gemini-3");
        if (g3Idx >= 0 && g25Idx >= 0)
          assert.ok(g3Idx < g25Idx, "expected gemini-3 before gemini-2.5");
        const g4Model = availableModels.find((m) => m.modelId === "gemini-4-hydrogen");
        if (g4Model) {
          assert.equal(g4Model.name, "Gemini 4 Hydrogen");
        }
        const glm54 = availableModels.find((m) => m.modelId === "glm-5.4");
        if (glm54) {
          assert.equal(glm54.name, "GLM-5.4");
        }
        const gpt6Luna = availableModels.find((m) => m.modelId === "gpt-6-luna");
        if (gpt6Luna) {
          assert.equal(gpt6Luna.name, "GPT-6 Luna");
        }
        for (const m of availableModels) {
          assert.match(
            m.name,
            /^(?:[A-Z0-9]|o\d)/,
            `expected capitalized model display name, got "${m.name}"`
          );
          assert.ok(
            !m.name.includes("_"),
            `unexpected raw underscore in model display name "${m.name}"`
          );
          assert.doesNotMatch(
            m.name,
            /\((?:AG|OAI|OAI API|Copilot|OC Go|OC Zen|OR|Z\.AI)\)$/,
            `unexpected provider suffix on model display name "${m.name}"`
          );
        }
        const configOptions =
          (sessionResp.result as { configOptions?: Array<Record<string, unknown>> })
            ?.configOptions || [];
        const providerOpt = configOptions.find((o) => o.id === "provider");
        assert.ok(providerOpt, "expected provider configOption");
        assert.equal(providerOpt.name, "Provider");
        assert.equal(providerOpt.category, "model_config");
        const effortOpt = configOptions.find((o) => o.id === "reasoning_effort");
        assert.ok(effortOpt, "expected reasoning_effort configOption");
        assert.equal(effortOpt.name, "Reasoning Effort");
        const effortOptions = (effortOpt.options as Array<{ value: string; name: string }>) || [];
        assert.ok(effortOptions.length > 0, "expected at least one effort option");
        for (const opt of effortOptions) {
          assert.match(opt.name, /^[A-Z]/, `expected Title Case effort label, got "${opt.name}"`);
          assert.notEqual(
            opt.name,
            opt.name.toLowerCase(),
            `expected non-lowercase label for "${opt.value}"`
          );
          if (opt.value === "xhigh") assert.equal(opt.name, "Extra High");
          if (opt.value === "xlow") assert.equal(opt.name, "Extra Low");
        }

        assert.ok(commandsUpdate, "expected available_commands_update");
        const names = new Set(commandsUpdate.map((c) => c.name));
        for (const cmd of [
          "status",
          "help",
          "reload",
          "clear",
          "skills",
          "provider",
          "ag",
          "usage",
        ]) {
          assert.ok(names.has(cmd), `expected /${cmd} in availableCommands`);
        }
        assert.equal(names.has("fallback"), false, "expected /fallback to be removed");
        for (const skill of ["$demo-agent", "$demo-cmd", "$demo-cursor", "$demo-opencode"]) {
          assert.ok(names.has(skill), `expected ${skill} in availableCommands`);
        }
        // Ensure skills from other unrelated T3 projects are not leaked into this workspace
        for (const cmd of commandsUpdate) {
          if (!cmd.name.startsWith("$") || !cmd.description) continue;
          assert.ok(
            !cmd.description.includes("Kalae-Cat") && !cmd.description.includes("intern-cyberpay"),
            `unexpected cross-project skill leaked: ${cmd.name} (${cmd.description})`
          );
        }
        assert.match(statusText, /Provider:/);
        assert.match(statusText, /Effort:\s+Medium/);
        assert.match(statusText, /4 project/);
        assert.match(statusText, /Account Source:/);
        assert.doesNotMatch(statusText, /Fallback:/);
        assert.ok(
          versionText.includes(`jcode-t3code-acp v${expectedVersion}`),
          `expected wrapper version in /version output, got: ${versionText}`
        );
        assert.match(versionText, /jcode v\d+\.\d+\.\d+/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it("agy-shim subcommand resolves T3 profile and strips agy-shim argv", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-shim-test-"));
    try {
      const jcodeHome = path.join(tmpRoot, "jcode");
      const t3Home = path.join(tmpRoot, "t3");
      const hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const profileTok = path.join(
        t3Home,
        "userdata",
        "providers",
        "antigravity",
        hash,
        "antigravity-acp",
        "antigravity-oauth-token"
      );
      fs.mkdirSync(path.dirname(profileTok), { recursive: true });
      fs.mkdirSync(jcodeHome, { recursive: true });
      fs.writeFileSync(profileTok, JSON.stringify({ id_token_email: "demo@example.com" }), "utf8");
      fs.writeFileSync(
        path.join(jcodeHome, "ag-active.json"),
        JSON.stringify({ hash, alias: "demo", email: "demo@example.com" }),
        "utf8"
      );

      const resolved = execFileSync(process.execPath, [cliPath, "agy-shim", "--resolve-profile"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      }).trim();
      assert.equal(resolved, path.join(t3Home, "userdata", "providers", "antigravity", hash));

      if (hasAgy) {
        const acpHelpRes = spawnSync(process.execPath, [cliPath, "agy-shim", "acp", "--help"], {
          encoding: "utf8",
          env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
        });
        assert.equal(acpHelpRes.status, 0);
        const acpHelpOut = `${acpHelpRes.stdout || ""}\n${acpHelpRes.stderr || ""}`;
        assert.match(acpHelpOut, /Usage:/);
        assert.doesNotMatch(acpHelpOut, /unexpected argument "agy-shim"/);
      } else {
        const mockAgy = path.join(tmpRoot, "acp");
        fs.writeFileSync(
          mockAgy,
          `console.log("Usage: agy acp " + JSON.stringify(process.argv.slice(2)));\n`,
          "utf8"
        );
        const acpHelpRes = spawnSync(process.execPath, [cliPath, "agy-shim", "acp", "--help"], {
          cwd: tmpRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            AGY_BIN: process.execPath,
            JCODE_HOME: jcodeHome,
            T3_HOME: t3Home,
          },
        });
        assert.equal(acpHelpRes.status, 0);
        assert.doesNotMatch(acpHelpRes.stdout || "", /agy-shim/);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("switch-ag list reads active account from ag-active.json without antigravity_oauth.json", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-switch-test-"));
    try {
      const jcodeHome = path.join(tmpRoot, "jcode");
      const t3Home = path.join(tmpRoot, "t3");
      const hashA = "1111111111111111111111111111111111111111111111111111111111111111";
      const hashB = "2222222222222222222222222222222222222222222222222222222222222222";
      const writeAccount = (hash: string, email: string) => {
        const tokPath = path.join(
          t3Home,
          "userdata",
          "providers",
          "antigravity",
          hash,
          "antigravity-acp",
          "antigravity-oauth-token"
        );
        fs.mkdirSync(path.dirname(tokPath), { recursive: true });
        fs.writeFileSync(
          tokPath,
          JSON.stringify({
            id_token_email: email,
            token: { access_token: "at", refresh_token: "rt", expires_in: 3600 },
          }),
          "utf8"
        );
      };
      writeAccount(hashA, "alpha@example.com");
      writeAccount(hashB, "beta@example.com");
      fs.mkdirSync(jcodeHome, { recursive: true });
      fs.writeFileSync(
        path.join(jcodeHome, "ag-active.json"),
        JSON.stringify({ hash: hashB, alias: "beta", email: "beta@example.com" }),
        "utf8"
      );

      const out = execFileSync(process.execPath, [switchAgPath, "list"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.match(out, /\* \[2\] beta/);
      assert.match(out, /  \[1\] alpha/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("mcp-bridge returns -32001 when inactive, forwards headers/SSE/timeout, and multiplexes HTTP+SSE+stdio servers", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-bridge-test-"));
    const primarySeen: Array<{
      method: string;
      auth?: string;
      exposure?: string;
      custom?: string;
    }> = [];
    const primaryNotificationStreams: http.ServerResponse[] = [];
    const sseNotificationStreams: http.ServerResponse[] = [];
    let slowMode = false;

    const primarySrv = http.createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        primaryNotificationStreams.push(res);
        res.write(": connected\n\n");
        return;
      }
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString();
      });
      req.on("end", () => {
        const msg = JSON.parse(body) as {
          id?: unknown;
          method?: string;
          params?: Record<string, unknown>;
        };
        primarySeen.push({
          method: msg.method || "",
          auth:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          exposure:
            typeof req.headers["t3-tool-exposure"] === "string"
              ? req.headers["t3-tool-exposure"]
              : undefined,
          custom:
            typeof req.headers["x-custom-t3"] === "string" ? req.headers["x-custom-t3"] : undefined,
        });
        if (msg.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "prim-sid-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {
                  tools: { listChanged: true },
                  resources: { subscribe: true },
                  prompts: { listChanged: true },
                },
                serverInfo: { name: "mock-t3", version: "1.0" },
              },
            })
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  { name: "t3_ping", description: "Primary ping", inputSchema: { type: "object" } },
                ],
              },
            })}\n\n`
          );
          res.end();
          return;
        }
        if (msg.method === "tools/call") {
          const delay = slowMode ? 400 : 10;
          setTimeout(() => {
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progress: 1 },
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: "primary-ok" }] },
              })}\n\n`
            );
            res.end();
          }, delay);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: {} }));
      });
    });

    const extraHttpSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString();
      });
      req.on("end", () => {
        const msg = JSON.parse(body) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (msg.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "extra-http-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            })
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  { name: "echo_http", description: "HTTP tool", inputSchema: { type: "object" } },
                ],
              },
            })
          );
          return;
        }
        if (msg.method === "tools/call") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: `http:${msg.params?.name}:${req.headers["x-extra-hdr"] || ""}:${JSON.stringify(msg.params?.arguments || {})}`,
                  },
                ],
              },
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: {} }));
      });
    });

    const extraSseSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sseNotificationStreams.push(res);
        res.write("event: endpoint\ndata: /messages\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/messages") {
        let body = "";
        req.on("data", (c: Buffer) => {
          body += c.toString();
        });
        req.on("end", () => {
          const msg = JSON.parse(body) as {
            id?: unknown;
            method?: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          res.writeHead(202);
          res.end();
          const stream = sseNotificationStreams[0];
          if (!stream || msg.id === undefined) return;
          if (msg.method === "initialize") {
            stream.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } })}\n\n`
            );
          } else if (msg.method === "tools/list") {
            stream.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_sse", description: "SSE tool", inputSchema: { type: "object" } }] } })}\n\n`
            );
          } else if (msg.method === "tools/call") {
            stream.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `sse:${msg.params?.name}:${JSON.stringify(msg.params?.arguments || {})}` }] } })}\n\n`
            );
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await Promise.all([
        new Promise<void>((r) => primarySrv.listen(0, "127.0.0.1", r)),
        new Promise<void>((r) => extraHttpSrv.listen(0, "127.0.0.1", r)),
        new Promise<void>((r) => extraSseSrv.listen(0, "127.0.0.1", r)),
      ]);
      const pPort = (primarySrv.address() as { port: number }).port;
      const hPort = (extraHttpSrv.address() as { port: number }).port;
      const sPort = (extraSseSrv.address() as { port: number }).port;

      const stdioServerScript = path.join(tmpRoot, "extra-stdio-mcp.js");
      fs.writeFileSync(
        stdioServerScript,
        `const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_stdio", description: "Stdio tool", inputSchema: { type: "object" } }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio:" + msg.params?.name + ":" + (process.env.STDIO_EXTRA_ENV || "") }] } }) + "\\n");
  }
});
`,
        "utf8"
      );

      const bridgeStatePath = path.join(tmpRoot, "bridge-state.json");
      const bridgeEnv = {
        ...process.env,
        JCODE_T3_BRIDGE_STATE_PATH: bridgeStatePath,
        MCP_BRIDGE_CALL_TIMEOUT_MS: "150",
        T3_ACP_MCP_ENDPOINT: "",
        T3_ACP_MCP_AUTHORIZATION: "",
        T3_ACP_MCP_TOOL_EXPOSURE: "",
      };

      // 1. Inactive bridge must return -32001 on tools/list (never empty { tools: [] })
      const inactiveChild = spawn(process.execPath, [bridgePath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: bridgeEnv,
      });
      const inactiveResp = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => {
          inactiveChild.kill();
          reject(new Error("inactive mcp-bridge timed out"));
        }, 5000);
        let buf = "";
        inactiveChild.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          for (const line of buf.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.id === 10) {
              clearTimeout(t);
              inactiveChild.stdin.end();
              inactiveChild.kill();
              resolve(parsed);
            }
          }
        });
        inactiveChild.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }) + "\n"
        );
      });
      assert.equal((inactiveResp.error as { code?: number })?.code, -32001);

      // 2. Active bridge with primary + HTTP + SSE + stdio extra servers
      fs.writeFileSync(
        bridgeStatePath,
        JSON.stringify({
          endpoint: `http://127.0.0.1:${pPort}/mcp`,
          authorization: "Bearer t3-tok",
          toolExposure: "deferred",
          headers: {
            Authorization: "Bearer t3-tok",
            "t3-tool-exposure": "deferred",
            "x-custom-t3": "yes",
          },
          jcodeExtraMcpServers: [
            {
              type: "http",
              name: "my-http",
              url: `http://127.0.0.1:${hPort}/mcp`,
              headers: { "x-extra-hdr": "hval" },
            },
            {
              type: "sse",
              name: "my-sse",
              url: `http://127.0.0.1:${sPort}/sse`,
            },
            {
              type: "stdio",
              name: "my-stdio",
              command: process.execPath,
              args: [stdioServerScript],
              env: { STDIO_EXTRA_ENV: "sval" },
            },
          ],
        }),
        "utf8"
      );

      const bridge = spawn(process.execPath, [bridgePath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: bridgeEnv,
      });
      const inbox: Array<Record<string, unknown>> = [];
      let waitResolve: (() => void) | null = null;
      let outBuf = "";
      bridge.stdout.on("data", (d: Buffer) => {
        outBuf += d.toString();
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          inbox.push(JSON.parse(line) as Record<string, unknown>);
          if (waitResolve) waitResolve();
        }
      });

      const waitForMsg = (pred: (m: Record<string, unknown>) => boolean, label: string) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const hit = inbox.find(pred);
          if (hit) return resolve(hit);
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 8000);
          const check = () => {
            const found = inbox.find(pred);
            if (found) {
              clearTimeout(timer);
              waitResolve = null;
              resolve(found);
            }
          };
          waitResolve = check;
        });

      const sendReq = (msg: Record<string, unknown>) =>
        bridge.stdin.write(JSON.stringify(msg) + "\n");

      sendReq({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {} },
      });
      const initMsg = await waitForMsg((m) => m.id === 1, "initialize");
      const caps = (initMsg.result as { capabilities?: Record<string, unknown> })?.capabilities;
      assert.ok(caps?.resources, "expected upstream resources capability passthrough");
      assert.ok(caps?.prompts, "expected upstream prompts capability passthrough");
      assert.equal((caps?.tools as { listChanged?: boolean })?.listChanged, true);

      sendReq({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const listMsg = await waitForMsg((m) => m.id === 2, "tools/list");
      const tools = ((listMsg.result as { tools?: Array<{ name: string }> })?.tools || []).map(
        (t) => t.name
      );
      assert.ok(tools.includes("t3_ping"));
      assert.ok(tools.includes("my-http__echo_http"));
      assert.ok(tools.includes("my-sse__echo_sse"));
      assert.ok(tools.includes("my-stdio__echo_stdio"));

      // Verify primary headers
      assert.ok(
        primarySeen.some(
          (s) =>
            s.method === "tools/list" &&
            s.auth === "Bearer t3-tok" &&
            s.exposure === "deferred" &&
            s.custom === "yes"
        )
      );

      // Call primary + HTTP + SSE + stdio tools
      sendReq({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "t3_ping", arguments: {} },
      });
      const primaryCall = await waitForMsg((m) => m.id === 3, "primary tools/call");
      assert.match(JSON.stringify(primaryCall.result), /primary-ok/);
      assert.ok(inbox.some((m) => m.method === "notifications/progress"));

      sendReq({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "my-http__echo_http", arguments: { a: 1 } },
      });
      const httpCall = await waitForMsg((m) => m.id === 4, "http tools/call");
      assert.match(JSON.stringify(httpCall.result), /http:echo_http:hval:/);

      sendReq({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "my-sse__echo_sse", arguments: { b: 2 } },
      });
      const sseCall = await waitForMsg((m) => m.id === 5, "sse tools/call");
      assert.match(JSON.stringify(sseCall.result), /sse:echo_sse:/);

      sendReq({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "my-stdio__echo_stdio", arguments: {} },
      });
      const stdioCall = await waitForMsg((m) => m.id === 6, "stdio tools/call");
      assert.match(JSON.stringify(stdioCall.result), /stdio:echo_stdio:sval/);

      // Verify GET SSE notification forwarding
      assert.ok(primaryNotificationStreams.length > 0, "expected primary GET SSE stream");
      primaryNotificationStreams[0].write(
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`
      );
      await waitForMsg(
        (m) => m.method === "notifications/tools/list_changed",
        "GET SSE notification"
      );

      // Verify custom MCP_BRIDGE_CALL_TIMEOUT_MS triggers timeout error on slow call
      slowMode = true;
      sendReq({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "t3_ping", arguments: {} },
      });
      const timeoutCall = await waitForMsg((m) => m.id === 7, "slow tools/call timeout");
      assert.ok(timeoutCall.error, "expected timeout error on slow call");

      bridge.stdin.end();
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          bridge.kill();
          resolve();
        }, 2000);
        bridge.once("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    } finally {
      for (const s of primaryNotificationStreams) {
        try {
          s.end();
        } catch {}
      }
      for (const s of sseNotificationStreams) {
        try {
          s.end();
        } catch {}
      }
      primarySrv.close();
      extraHttpSrv.close();
      extraSseSrv.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("agy-shim injects t3-code, sessionMcpServers, and jcode stdio MCPs without duplicating profile config", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-shim-mcp-"));
    try {
      const jcodeHome = path.join(tmpRoot, "jcode");
      const t3Home = path.join(tmpRoot, "t3");
      const hash = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const profileDir = path.join(t3Home, "userdata", "providers", "antigravity", hash);
      fs.mkdirSync(path.join(profileDir, "antigravity-acp"), { recursive: true });
      fs.mkdirSync(path.join(profileDir, "config"), { recursive: true });
      fs.mkdirSync(jcodeHome, { recursive: true });

      fs.writeFileSync(
        path.join(profileDir, "antigravity-acp", "antigravity-oauth-token"),
        JSON.stringify({ id_token_email: "shim@example.com" }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(profileDir, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { "chrome-use": { command: "chrome-use" } } }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(jcodeHome, "ag-active.json"),
        JSON.stringify({ hash, alias: "shim", email: "shim@example.com" }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(jcodeHome, "mcp.json"),
        JSON.stringify({
          servers: {
            "t3-code": { command: "bun", args: ["bridge.js"] },
            "chrome-use": { command: "chrome-use", args: ["mcp"] },
            "fae-bridge": { command: "bun", args: ["mcp.ts"], env: { BRIDGE_MACHINE: "win" } },
          },
        }),
        "utf8"
      );
      const bridgeStatePath = path.join(tmpRoot, "bridge-state.json");
      fs.writeFileSync(
        bridgeStatePath,
        JSON.stringify({
          endpoint: "http://127.0.0.1:43210/mcp",
          authorization: "Bearer ag-tok",
          toolExposure: "deferred",
          headers: { Authorization: "Bearer ag-tok", "t3-tool-exposure": "deferred" },
          sessionMcpServers: [
            {
              type: "http",
              name: "extra-http",
              url: "http://127.0.0.1:5000/mcp",
              headers: { "x-k": "v" },
            },
            { type: "stdio", name: "chrome-use", command: "dup-should-skip" },
          ],
        }),
        "utf8"
      );

      // Fake AGY_BIN: extensionless "acp" script in tmpRoot executed via process.execPath
      fs.writeFileSync(
        path.join(tmpRoot, "acp"),
        `const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(line + "\\n");
});
rl.on("close", () => process.exit(0));
`,
        "utf8"
      );

      const shim = spawn(process.execPath, [cliPath, "agy-shim", "acp"], {
        cwd: tmpRoot,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          AGY_BIN: process.execPath,
          JCODE_HOME: jcodeHome,
          T3_HOME: t3Home,
          JCODE_T3_BRIDGE_STATE_PATH: bridgeStatePath,
        },
      });

      const echoed: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          shim.kill();
          reject(new Error("agy-shim MCP proxy test timed out"));
        }, 8000);
        let buf = "";
        shim.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || "";
          for (const line of lines) {
            if (!line.trim()) continue;
            echoed.push(JSON.parse(line) as Record<string, unknown>);
            if (echoed.length >= 2) {
              shim.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              shim.stdin.end();
            }
          }
        });
        shim.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "session/new",
            params: { cwd: tmpRoot, mcpServers: [] },
          }) + "\n"
        );
        shim.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: "s1", cwd: tmpRoot, mcpServers: [] },
          }) + "\n"
        );
      });

      for (const reqMsg of echoed) {
        const servers =
          (reqMsg.params as { mcpServers?: Array<Record<string, unknown>> })?.mcpServers || [];
        const names = servers.map((s) => s.name);
        assert.ok(names.includes("t3-code"), "expected t3-code injected");
        assert.ok(names.includes("extra-http"), "expected extra-http injected");
        assert.ok(names.includes("fae-bridge"), "expected fae-bridge stdio injected");
        assert.equal(
          names.includes("chrome-use"),
          false,
          "expected profile chrome-use deduplicated"
        );
        const t3Srv = servers.find((s) => s.name === "t3-code");
        assert.equal(t3Srv?.type, "http");
        assert.equal(t3Srv?.url, "http://127.0.0.1:43210/mcp");
        const hdrs = (t3Srv?.headers as Array<{ name: string; value: string }>) || [];
        assert.ok(hdrs.some((h) => h.name === "t3-tool-exposure" && h.value === "deferred"));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  (hasJcode ? it : it.skip)(
    "acp wrapper advertises http/sse mcpCapabilities and preserves captured headers/servers across prompts",
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-acp-mcp-"));
      try {
        const jcodeHome = path.join(tmpRoot, "jcode");
        const workDir = path.join(tmpRoot, "workspace");
        fs.mkdirSync(jcodeHome, { recursive: true });
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(
          path.join(jcodeHome, "mcp.json"),
          JSON.stringify({ servers: { "preconfigured-srv": { command: "node", args: ["-v"] } } }),
          "utf8"
        );

        const child = spawn(process.execPath, [cliPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, JCODE_HOME: jcodeHome, JCODE_SHARED_DAEMON: "1" },
        });

        let initResp: Record<string, unknown> | undefined;
        let statusDone = false;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => {
            child.kill();
            reject(new Error("acp wrapper MCP test timed out"));
          }, 20000);
          let buf = "";
          child.stdout.on("data", (d: Buffer) => {
            buf += d.toString();
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg.id === 1) {
                initResp = msg;
                child.stdin.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "session/new",
                    params: {
                      cwd: workDir,
                      mcpServers: [
                        {
                          type: "http",
                          name: "t3-code",
                          url: "http://127.0.0.1:45678/mcp",
                          headers: [
                            { name: "Authorization", value: "Bearer wrap-tok" },
                            { name: "t3-tool-exposure", value: "deferred" },
                            { name: "x-wrap-hdr", value: "keep-me" },
                          ],
                        },
                        {
                          type: "http",
                          name: "extra-http",
                          url: "http://127.0.0.1:45679/mcp",
                          headers: [{ name: "x-ex", value: "1" }],
                        },
                        {
                          name: "preconfigured-srv",
                          command: "node",
                          args: ["-v"],
                          env: [],
                        },
                      ],
                    },
                  }) + "\n"
                );
              } else if (msg.id === 2) {
                const sid = (msg.result as { sessionId?: string })?.sessionId;
                assert.ok(sid, "expected sessionId from session/new");
                child.stdin.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 3,
                    method: "session/prompt",
                    params: { sessionId: sid, prompt: [{ type: "text", text: "/status" }] },
                  }) + "\n"
                );
              } else if (msg.id === 3) {
                statusDone = true;
                clearTimeout(t);
                child.stdin.end();
                child.kill();
                resolve();
              }
            }
          });

          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: 1, clientCapabilities: {} },
            }) + "\n"
          );
        });

        assert.ok(statusDone);
        const agentInfo = (initResp?.result as { agentInfo?: { name?: string; version?: string } })
          ?.agentInfo;
        assert.equal(agentInfo?.name, "jcode");
        assert.ok(
          agentInfo?.version?.startsWith(`${expectedVersion}+jcode.`),
          `expected combined agentInfo.version starting with ${expectedVersion}+jcode., got: ${agentInfo?.version}`
        );
        assert.match(
          agentInfo?.version || "",
          new RegExp(`^${expectedVersion.replace(/\./g, "\\.")}\\+jcode\\.\\d+\\.\\d+\\.\\d+`)
        );
        const mcpCaps = (
          initResp?.result as { agentCapabilities?: { mcpCapabilities?: Record<string, boolean> } }
        )?.agentCapabilities?.mcpCapabilities;
        assert.equal(mcpCaps?.http, true);
        assert.equal(mcpCaps?.sse, true);

        const bridgeState = JSON.parse(
          fs.readFileSync(path.join(jcodeHome, "t3-mcp-bridge.json"), "utf8")
        ) as {
          endpoint?: string;
          authorization?: string;
          toolExposure?: string;
          cwd?: string;
          headers?: Record<string, string>;
          sessionMcpServers?: Array<{ name: string }>;
          jcodeExtraMcpServers?: Array<{ name: string }>;
        };
        assert.equal(bridgeState.endpoint, "http://127.0.0.1:45678/mcp");
        assert.equal(bridgeState.authorization, "Bearer wrap-tok");
        assert.equal(bridgeState.toolExposure, "deferred");
        assert.equal(bridgeState.cwd, workDir);
        assert.equal(bridgeState.headers?.["x-wrap-hdr"], "keep-me");
        assert.deepEqual(
          (bridgeState.sessionMcpServers || []).map((s) => s.name),
          ["extra-http", "preconfigured-srv"]
        );
        assert.deepEqual(
          (bridgeState.jcodeExtraMcpServers || []).map((s) => s.name),
          ["extra-http"]
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  );

  it("update subcommand resolves remote SHA, detects lockfile status in --check, and clears only jcode-t3code-acp Bun cache", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-update-test-"));
    let remoteSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const server = http.createServer((req, res) => {
      if (req.url === "/commits/main") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`${remoteSha}\n`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const runCheckAsync = (envOverrides: NodeJS.ProcessEnv) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, "update", "--github", "--check", "--bun"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, ...envOverrides },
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
      });

    try {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const apiUrl = `http://127.0.0.1:${address.port}/commits`;

      const tmpBun = path.join(tmpRoot, "bun");
      const tmpGlobal = path.join(tmpBun, "install", "global");
      const tmpPkgDir = path.join(tmpGlobal, "node_modules", "jcode-t3-acp");
      const tmpCache = path.join(tmpBun, "install", "cache");
      const jcodeCacheEntry = path.join(tmpCache, "@GH@Faelayis-jcode-t3-acp-37e2ff6@@@1");
      const otherCacheEntry = path.join(tmpCache, "@GH@other-repo-1234567@@@1");

      fs.mkdirSync(tmpPkgDir, { recursive: true });
      fs.mkdirSync(jcodeCacheEntry, { recursive: true });
      fs.mkdirSync(otherCacheEntry, { recursive: true });
      fs.writeFileSync(path.join(jcodeCacheEntry, "index.js"), "// cached\n", "utf8");
      fs.writeFileSync(path.join(otherCacheEntry, "index.js"), "// keep\n", "utf8");
      fs.writeFileSync(
        path.join(tmpPkgDir, "package.json"),
        JSON.stringify({ name: "jcode-t3-acp", version: "0.4.0" }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpGlobal, "bun.lock"),
        `{\n  "packages": {\n    "jcode-t3-acp": ["jcode-t3-acp@github:Faelayis/jcode-t3-acp#37e2ff6", {}, "Faelayis-jcode-t3-acp-37e2ff6", "sha512-test"]\n  }\n}\n`,
        "utf8"
      );

      const envOverrides: NodeJS.ProcessEnv = {
        BUN_INSTALL: tmpBun,
        BUN_INSTALL_CACHE_DIR: tmpCache,
        JCODE_UPDATE_API_URL: apiUrl,
        JCODE_UPDATE_NO_GIT: "1",
      };

      const outOutdated = await runCheckAsync(envOverrides);
      assert.equal(outOutdated.status, 0, outOutdated.stderr);
      assert.match(outOutdated.stdout, /Update available/);
      assert.match(outOutdated.stdout, /37e2ff6/);
      assert.match(outOutdated.stdout, /aaaaaaa/);
      assert.equal(fs.existsSync(jcodeCacheEntry), true);
      assert.equal(fs.existsSync(otherCacheEntry), true);

      remoteSha = "37e2ff6a83a7af6f77ac81a7f44280b48c65e940";
      const outCurrent = await runCheckAsync(envOverrides);
      assert.equal(outCurrent.status, 0, outCurrent.stderr);
      assert.match(outCurrent.stdout, /Up to date/);

      const { clearBunPackageCache, getInstalledBunCommitSha, parseUpdateArgs } =
        await import("../dist/commands/update.js");
      assert.equal(getInstalledBunCommitSha(tmpBun), "37e2ff6");

      const removed = clearBunPackageCache(tmpCache);
      assert.deepEqual(removed, ["@GH@Faelayis-jcode-t3-acp-37e2ff6@@@1"]);
      assert.equal(fs.existsSync(jcodeCacheEntry), false);
      assert.equal(fs.existsSync(otherCacheEntry), true);

      const parsed = parseUpdateArgs(["--check", "--force", "--no-setup", "--ref=dev"]);
      assert.equal(parsed.error, undefined);
      assert.deepEqual(parsed.options, {
        check: true,
        force: true,
        noSetup: true,
        manager: null,
        github: true,
        ref: "dev",
        tag: "latest",
        help: false,
      });

      const invalid = parseUpdateArgs(["--unknown-flag"]);
      assert.match(invalid.error || "", /Unknown option: --unknown-flag/);
    } finally {
      server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  (hasJcode ? it : it.skip)(
    "acp wrapper maps variant reasoning_effort cleanly, absorbs unsupported effort errors, and remaps non-auth -32000 errors",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-effort-test-"));
      const child = spawn(process.execPath, [cliPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, JCODE_SHARED_DAEMON: "1" },
      });

      interface JsonRpcResponse {
        id?: number;
        method?: string;
        result?: Record<string, unknown>;
        error?: { code?: number; message?: string };
        params?: Record<string, unknown>;
      }

      interface ConfigOptionItem {
        id?: string;
        currentValue?: string;
      }

      const waiters = new Map<number, (msg: JsonRpcResponse) => void>();
      let nextId = 1;
      let statusText = "";
      let captureStatus = false;
      let outBuf = "";

      child.stdout.on("data", (chunk: Buffer) => {
        outBuf += chunk.toString();
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === "number" && waiters.has(msg.id)) {
            const resolve = waiters.get(msg.id);
            waiters.delete(msg.id);
            if (resolve) resolve(msg);
          } else if (msg.method === "session/update") {
            const upd = (msg.params as { update?: Record<string, unknown> } | undefined)?.update;
            if (captureStatus && upd?.sessionUpdate === "agent_message_chunk") {
              const text = (upd.content as { text?: string } | undefined)?.text;
              if (typeof text === "string") statusText += text;
            }
          }
        }
      });

      const req = (method: string, params: Record<string, unknown>) =>
        new Promise<JsonRpcResponse>((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            waiters.delete(id);
            reject(new Error(`Timed out waiting for ${method} (id=${id})`));
          }, 15000);
          waiters.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });

      try {
        const initResp = await req("initialize", { protocolVersion: 1, clientCapabilities: {} });
        assert.equal(initResp.error, undefined);

        const newResp = await req("session/new", { cwd: tmpDir, mcpServers: [] });
        assert.equal(newResp.error, undefined);
        const sessionId = (newResp.result as { sessionId?: string } | undefined)?.sessionId;
        assert.ok(sessionId, "expected sessionId from session/new");

        const availableModels =
          (
            newResp.result as
              { models?: { availableModels?: Array<{ modelId: string }> } } | undefined
          )?.models?.availableModels || [];
        const modelSet = new Set(availableModels.map((m) => m.modelId));

        if (modelSet.has("gemini-4-hydrogen")) {
          const setModelResp = await req("session/set_config_option", {
            sessionId,
            configId: "model",
            value: "gemini-4-hydrogen",
          });
          assert.equal(setModelResp.error, undefined);

          const setLowResp = await req("session/set_config_option", {
            sessionId,
            configId: "reasoning_effort",
            value: "low",
          });
          assert.equal(
            setLowResp.error,
            undefined,
            `unexpected error setting low effort: ${JSON.stringify(setLowResp.error)}`
          );
          const lowConfigs =
            (setLowResp.result?.configOptions as ConfigOptionItem[] | undefined) || [];
          assert.equal(lowConfigs.find((c) => c.id === "model")?.currentValue, "gemini-4-hydrogen");
          assert.equal(lowConfigs.find((c) => c.id === "reasoning_effort")?.currentValue, "low");

          captureStatus = true;
          const statusResp = await req("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "/status" }],
          });
          captureStatus = false;
          assert.equal(statusResp.error, undefined);
          assert.match(statusText, /Effort:\s+Low \(low\)/);

          const setHighResp = await req("session/set_config_option", {
            sessionId,
            configId: "reasoning_effort",
            value: "high",
          });
          assert.equal(setHighResp.error, undefined);
          const highConfigs =
            (setHighResp.result?.configOptions as ConfigOptionItem[] | undefined) || [];
          assert.equal(highConfigs.find((c) => c.id === "reasoning_effort")?.currentValue, "high");
        }

        const unsupportedCandidate = ["claude-sonnet-4.6", "gemini-pro-orchestrator-neon"].find(
          (id) => modelSet.has(id)
        );
        if (unsupportedCandidate) {
          const switchResp = await req("session/set_config_option", {
            sessionId,
            configId: "model",
            value: unsupportedCandidate,
          });
          assert.equal(switchResp.error, undefined);

          const effortResp = await req("session/set_config_option", {
            sessionId,
            configId: "reasoning_effort",
            value: "low",
          });
          assert.equal(
            effortResp.error,
            undefined,
            `expected unsupported reasoning_effort to succeed gracefully, got: ${JSON.stringify(effortResp.error)}`
          );
          assert.ok(
            Array.isArray(effortResp.result?.configOptions),
            "expected configOptions array on fallback"
          );
        }

        const unknownResp = await req("session/set_config_option", {
          sessionId,
          configId: "nonexistent_option",
          value: "x",
        });
        assert.ok(unknownResp.error, "expected error for unknown config option");
        assert.notEqual(unknownResp.error.code, -32000, "non-auth error must not use -32000");
        assert.ok(
          unknownResp.error.code === -32602 || unknownResp.error.code === -32603,
          `expected -32602 or -32603, got ${unknownResp.error.code}`
        );
      } finally {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill();
            resolve();
          }, 1500);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  );

  it("model-names resolves 3 layers (local caches, models.dev mock cache, dynamic token casing)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-mnames-test-"));
    const jcodeHome = path.join(tmpRoot, "jcode");
    const t3Home = path.join(tmpRoot, "t3");

    const mockModelsDev = {
      "zhipuai/glm-5.4": { id: "zhipuai/glm-5.4", name: "GLM-5.4" },
      "zhipuai/glm-5.3-flash": { id: "zhipuai/glm-5.3-flash", name: "GLM-5.3-Flash" },
      "deepseek/deepseek-v4-pro": { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      "openai/gpt-6-luna": { id: "openai/gpt-6-luna", name: "GPT-6 Luna" },
      "minimax/MiniMax-M4": { id: "minimax/MiniMax-M4", name: "MiniMax-M4" },
      "xiaomi/mimo-v2.6-pro": { id: "xiaomi/mimo-v2.6-pro", name: "MiMo-V2.6-Pro" },
      "alibaba/qwen3.8-flash": { id: "alibaba/qwen3.8-flash", name: "Qwen3.8 Flash" },
      "moonshotai/kimi-k3.1-pro": { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
      "anthropic/claude-opus-4-6": {
        id: "anthropic/claude-opus-4-6",
        name: "Anthropic: Claude Opus 4.6 (latest)",
      },
      "subquadratic/subq-savant-1.4": {
        id: "subquadratic/subq-savant-1.4",
        name: "SubQ Savant 1.4",
      },
      "meta-llama/llama-3.3-70b-instruct": {
        id: "meta-llama/llama-3.3-70b-instruct",
        name: "Llama 3.3 70B Instruct",
      },
    };

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(mockModelsDev));
    });

    try {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const mockUrl = `http://127.0.0.1:${address.port}/models.json`;

      fs.mkdirSync(path.join(t3Home, "caches"), { recursive: true });
      fs.mkdirSync(path.join(jcodeHome, "cache"), { recursive: true });
      fs.writeFileSync(
        path.join(t3Home, "caches", "antigravity.json"),
        JSON.stringify({
          driver: "antigravity",
          models: [{ slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(jcodeHome, "cache", "opencode-go_models.json"),
        JSON.stringify({
          models: [{ id: "jev-1.14", name: "Jev 1.14" }],
        }),
        "utf8"
      );

      const {
        createModelNameResolver,
        formatModelDisplayName,
        formatModelWithProviderLabel,
        getModelsDevCachePath,
        refreshModelsDevCache,
      } = await import("../dist/core/model-names.js");
      const { readAcpConfig } = await import("../dist/core/config.js");

      const offlineCfg = readAcpConfig(jcodeHome, { JCODE_MODELS_DEV_OFFLINE: "1" });
      assert.equal(offlineCfg.modelsDevSync, false);

      const cached = await refreshModelsDevCache({
        jcodeDir: jcodeHome,
        url: mockUrl,
        timeoutMs: 5000,
      });
      assert.ok(cached, "expected mock models.dev refresh to succeed");
      assert.equal(fs.existsSync(getModelsDevCachePath(jcodeHome)), true);
      assert.equal(cached.tokenCasing.glm, "GLM");
      assert.equal(cached.tokenCasing.deepseek, "DeepSeek");
      assert.equal(cached.tokenCasing.minimax, "MiniMax");

      const resolver = createModelNameResolver({ jcodeDir: jcodeHome, t3Dir: t3Home });

      assert.equal(formatModelDisplayName("glm-5.4", resolver), "GLM-5.4");
      assert.equal(formatModelDisplayName("glm-5.3-flash", resolver), "GLM-5.3-Flash");
      assert.equal(formatModelDisplayName("deepseek-v4-pro", resolver), "DeepSeek V4 Pro");
      assert.equal(formatModelDisplayName("gpt-6-luna", resolver), "GPT-6 Luna");
      assert.equal(formatModelDisplayName("minimax-m4", resolver), "MiniMax-M4");
      assert.equal(formatModelDisplayName("mimo-v2.6-pro", resolver), "MiMo-V2.6-Pro");
      assert.equal(formatModelDisplayName("qwen3.8-flash", resolver), "Qwen3.8 Flash");
      assert.equal(formatModelDisplayName("kimi-k3.1-pro", resolver), "Kimi K3.1 Pro");
      assert.equal(formatModelDisplayName("z-ai/glm-5.4", resolver), "GLM-5.4");
      assert.equal(formatModelDisplayName("claude-opus-4.6", resolver), "Claude Opus 4.6");
      assert.equal(
        formatModelDisplayName("claude-opus-4.6-fast", resolver),
        "Claude Opus 4.6 Fast"
      );
      assert.equal(
        formatModelDisplayName("subq-savant-1.4-free", resolver),
        "SubQ Savant 1.4 Free"
      );
      assert.equal(formatModelDisplayName("gpt-6-luna[web]", resolver), "GPT-6 Luna [web]");
      assert.equal(formatModelDisplayName("jev-1.14", resolver), "Jev 1.14");
      assert.equal(
        formatModelWithProviderLabel(
          formatModelDisplayName("gemini-pro-orchestrator-neon", resolver),
          "AG"
        ),
        "Orchestrator Neon (AG)"
      );
      // Dynamic Token Casing on completely unseen models
      assert.equal(formatModelDisplayName("glm-6.5-pro", resolver), "GLM 6.5 Pro");
      assert.equal(formatModelDisplayName("deepseek-v5-70b", resolver), "DeepSeek V5 70B");
      assert.equal(formatModelDisplayName("qwen3:32b", resolver), "Qwen3:32B");
    } finally {
      server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("providers resolves canonical IDs, filters/orders providers, and matches /usage headings dynamically", async () => {
    const {
      buildProviderRegistry,
      filterAndOrderProviders,
      matchesUsageHeading,
      resolveProviderId,
      resolveUsageTargetProvider,
    } = await import("../dist/core/providers.js");
    const { DEFAULT_ACP_CONFIG } = await import("../dist/core/config.js");

    const registry = buildProviderRegistry([
      { id: "zai", displayName: "Z.AI", authKind: "API key", aliases: ["z.ai", "z-ai", "zhipu"] },
      { id: "kimi", displayName: "Kimi Code", authKind: "API key", aliases: ["kimi-code"] },
      { id: "opencode", displayName: "OpenCode Zen", authKind: "API key", aliases: ["zen"] },
      {
        id: "alibaba-coding-plan",
        displayName: "Alibaba Cloud Coding Plan",
        authKind: "API key",
        aliases: ["bailian"],
      },
      { id: "ollama", displayName: "Ollama", authKind: "local endpoint", aliases: [] },
    ]);

    assert.equal(resolveProviderId("Z.AI", registry), "zai");
    assert.equal(resolveProviderId("Kimi Code", registry), "kimi");
    assert.equal(resolveProviderId("OpenCode Zen", registry), "opencode");
    assert.equal(resolveProviderId("Anthropic", registry), "claude");
    assert.equal(resolveProviderId("Alibaba Cloud Coding Plan", registry), "alibaba-coding-plan");

    const ordered = filterAndOrderProviders(["ollama", "zai", "antigravity", "copilot"], {
      ...DEFAULT_ACP_CONFIG,
      disabledProviders: ["copilot"],
      providerOrder: ["zai"],
    });
    assert.deepEqual(ordered, ["zai", "antigravity", "ollama"]);

    const allowlisted = filterAndOrderProviders(["ollama", "zai", "antigravity"], {
      ...DEFAULT_ACP_CONFIG,
      enabledProviders: ["ollama"],
    });
    assert.deepEqual(allowlisted, ["ollama"]);

    assert.equal(resolveUsageTargetProvider("z.ai", "antigravity", registry), "zai");
    assert.equal(resolveUsageTargetProvider("oc", "antigravity", registry), "opencode-go");
    assert.equal(matchesUsageHeading("Z.AI (Coding Plan)", "zai", registry), true);
    assert.equal(matchesUsageHeading("OpenCode Go", "opencode-go", registry), true);
    assert.equal(matchesUsageHeading("ChatGPT (OpenAI)", "openai", registry), true);
    assert.equal(matchesUsageHeading("DeepSeek API", "deepseek", registry), true);
  });

  it("agy-shim & switch-ag honor JCODE_ACCOUNT_SOURCE, per-thread JCODE_AG_STATE_PATH, and remove best", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-acct-mode-"));
    try {
      const jcodeHome = path.join(tmpRoot, "jcode");
      const t3Home = path.join(tmpRoot, "t3");
      const hashA = "1111111111111111111111111111111111111111111111111111111111111111";
      const hashB = "2222222222222222222222222222222222222222222222222222222222222222";
      for (const [hash, email] of [
        [hashA, "alpha@example.com"],
        [hashB, "beta@example.com"],
      ]) {
        const tok = path.join(
          t3Home,
          "userdata",
          "providers",
          "antigravity",
          hash,
          "antigravity-acp",
          "antigravity-oauth-token"
        );
        fs.mkdirSync(path.dirname(tok), { recursive: true });
        fs.writeFileSync(
          tok,
          JSON.stringify({
            id_token_email: email,
            token: { access_token: "at", refresh_token: "rt", expires_in: 3600 },
          }),
          "utf8"
        );
      }
      fs.mkdirSync(path.join(jcodeHome, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(jcodeHome, "bin", process.platform === "win32" ? "agy-shim.exe" : "agy-shim"),
        "",
        "utf8"
      );
      fs.writeFileSync(
        path.join(jcodeHome, "ag-active.json"),
        JSON.stringify({ mode: "t3", hash: hashA, alias: "alpha", email: "alpha@example.com" }),
        "utf8"
      );

      // 1. Per-thread state path overrides ag-active.json cleanly
      const threadStatePath = path.join(tmpRoot, "thread-b.json");
      fs.writeFileSync(
        threadStatePath,
        JSON.stringify({ mode: "t3", hash: hashB, alias: "beta", email: "beta@example.com" }),
        "utf8"
      );
      const resolvedThreadB = execFileSync(
        process.execPath,
        [cliPath, "agy-shim", "--resolve-profile"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            JCODE_HOME: jcodeHome,
            T3_HOME: t3Home,
            JCODE_AG_STATE_PATH: threadStatePath,
          },
        }
      ).trim();
      assert.equal(
        resolvedThreadB,
        path.join(t3Home, "userdata", "providers", "antigravity", hashB)
      );

      // 2. Native jcode mode resolves empty profile dir but still injects t3-code MCP
      const resolvedJcode = execFileSync(
        process.execPath,
        [cliPath, "agy-shim", "--resolve-profile"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            JCODE_HOME: jcodeHome,
            T3_HOME: t3Home,
            JCODE_ACCOUNT_SOURCE: "jcode",
          },
        }
      ).trim();
      assert.equal(resolvedJcode, "");

      const bridgeStatePath = path.join(tmpRoot, "bridge.json");
      fs.writeFileSync(
        bridgeStatePath,
        JSON.stringify({
          endpoint: "http://127.0.0.1:44444/mcp",
          authorization: "Bearer jcode-mode",
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpRoot, "acp"),
        `const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(line + "\\n");
});
rl.on("close", () => process.exit(0));
`,
        "utf8"
      );
      const jcodeShimOut = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const shim = spawn(process.execPath, [cliPath, "agy-shim", "acp"], {
          cwd: tmpRoot,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            AGY_BIN: process.execPath,
            JCODE_HOME: jcodeHome,
            T3_HOME: t3Home,
            JCODE_ACCOUNT_SOURCE: "jcode",
            JCODE_T3_BRIDGE_STATE_PATH: bridgeStatePath,
          },
        });
        const t = setTimeout(() => {
          shim.kill();
          reject(new Error("jcode-mode agy-shim timed out"));
        }, 5000);
        let buf = "";
        shim.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          const line = buf.split(/\r?\n/)[0];
          if (line?.trim()) {
            clearTimeout(t);
            shim.stdin.end();
            shim.kill();
            resolve(JSON.parse(line) as Record<string, unknown>);
          }
        });
        shim.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "session/new",
            params: { cwd: tmpRoot, mcpServers: [] },
          }) + "\n"
        );
      });
      const injectedServers = (
        (jcodeShimOut.params as { mcpServers?: Array<{ name?: string }> })?.mcpServers || []
      ).map((s) => s.name);
      assert.ok(
        injectedServers.includes("t3-code"),
        "expected t3-code MCP injected even in jcode mode"
      );

      // 3. switch-ag best is removed; switch-ag jcode updates ag-active.json to mode=jcode
      const bestRes = spawnSync(process.execPath, [switchAgPath, "best"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.notEqual(bestRes.status, 0);
      assert.match(`${bestRes.stdout}\n${bestRes.stderr}`, /removed for ToS/i);

      const jcodeSw = spawnSync(process.execPath, [switchAgPath, "jcode"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.equal(jcodeSw.status, 0, jcodeSw.stderr);
      const savedActive = JSON.parse(
        fs.readFileSync(path.join(jcodeHome, "ag-active.json"), "utf8")
      ) as { mode?: string };
      assert.equal(savedActive.mode, "jcode");

      // 4. config CLI subcommand round-trip
      const cfgSource = spawnSync(process.execPath, [cliPath, "config", "source", "jcode"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.equal(cfgSource.status, 0);
      const cfgDisable = spawnSync(process.execPath, [cliPath, "config", "disable", "Z.AI"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.equal(cfgDisable.status, 0);
      const cfgShow = execFileSync(process.execPath, [cliPath, "config", "show"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.match(cfgShow, /Account Source:\s+jcode/);
      assert.match(cfgShow, /Disabled Providers:\s+zai/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("acp wrapper exposes per-model Account option, isolates per-thread switches, supports zai/openrouter/ollama, and never auto-switches on 429", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-acp-account-"));
    try {
      const jcodeHome = path.join(tmpRoot, "jcode");
      const t3Home = path.join(tmpRoot, "t3");
      const hashA = crypto.createHash("sha256").update("antigravity").digest("hex");
      const hashB = crypto.createHash("sha256").update("antigravity_2").digest("hex");
      for (const [hash, email, displayName, id] of [
        [hashA, "alpha@example.com", "Gemini Pro (Alpha)", "antigravity"],
        [hashB, "beta@example.com", "Gemini Plus (Beta)", "antigravity_2"],
      ]) {
        const tok = path.join(
          t3Home,
          "userdata",
          "providers",
          "antigravity",
          hash,
          "antigravity-acp",
          "antigravity-oauth-token"
        );
        fs.mkdirSync(path.dirname(tok), { recursive: true });
        fs.writeFileSync(
          tok,
          JSON.stringify({
            id_token_email: email,
            token: { access_token: "at", refresh_token: "rt" },
          }),
          "utf8"
        );
        fs.mkdirSync(path.join(t3Home, "caches"), { recursive: true });
        fs.writeFileSync(
          path.join(t3Home, "caches", `${id}.json`),
          JSON.stringify({ driver: "antigravity", instanceId: id, displayName, models: [] }),
          "utf8"
        );
      }
      fs.mkdirSync(path.join(jcodeHome, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(jcodeHome, "bin", process.platform === "win32" ? "agy-shim.exe" : "agy-shim"),
        "",
        "utf8"
      );
      fs.writeFileSync(
        path.join(jcodeHome, "ag-active.json"),
        JSON.stringify({ mode: "t3", hash: hashA, alias: "alpha", email: "alpha@example.com" }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(jcodeHome, "models-dev-names-cache.json"),
        JSON.stringify({
          fetchedAt: Date.now(),
          names: { "glm-5.4": "GLM-5.4" },
          tokenCasing: { glm: "GLM" },
        }),
        "utf8"
      );
      const t3ModelOptsPath = path.join(
        t3Home,
        "caches",
        "acp-model-options-cba41e718b9d5ccf730046fde38974406c54e3b735bc99c9fc9244e515b71dd4.json"
      );
      fs.writeFileSync(t3ModelOptsPath, "{}\n", "utf8");

      // Fake JCODE_BIN scripts executed by `process.execPath` with cwd=tmpRoot
      fs.writeFileSync(
        path.join(tmpRoot, "provider"),
        `if (process.argv.includes("list")) {
  process.stdout.write(JSON.stringify({ providers: [
    { id: "antigravity", display_name: "Google (Antigravity)", auth_kind: "OAuth", aliases: [] },
    { id: "zai", display_name: "Z.AI", auth_kind: "API key", aliases: ["z.ai"] },
    { id: "openrouter", display_name: "OpenRouter", auth_kind: "API key", aliases: [] },
    { id: "ollama", display_name: "Ollama", auth_kind: "local endpoint", aliases: [] }
  ] }));
}
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpRoot, "model"),
        `process.stdout.write(JSON.stringify({ routes: [
  { provider: "Antigravity", model: "gemini-4-hydrogen-medium", available: true },
  { provider: "Antigravity", model: "gemini-4-hydrogen-low", available: true },
  { provider: "Antigravity", model: "gemini-pro-orchestrator-neon", available: true },
  { provider: "Z.AI", model: "glm-5.4", available: true },
  { provider: "OpenRouter", model: "z-ai/glm-5.4", available: true },
  { provider: "Ollama", model: "qwen3:32b", available: true }
] }));
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpRoot, "auth"),
        `process.stdout.write(JSON.stringify({ providers: [] }));\n`,
        "utf8"
      );
      const logFile = path.join(tmpRoot, "fake-acp-log.jsonl");
      fs.writeFileSync(
        path.join(tmpRoot, "acp"),
        `const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
let curModel = "antigravity:gemini-4-hydrogen-medium";
let curEffort = "medium";
function buildConfig() {
  const bareModel = curModel.includes(":") ? curModel.slice(curModel.indexOf(":") + 1) : curModel;
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: bareModel, options: [] },
    { id: "reasoning_effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: curEffort, options: [{ value: "medium", name: "Medium" }] },
  ];
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  fs.appendFileSync(${JSON.stringify(logFile)}, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "jcode", version: "1.4.0" }, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-1",
        models: { currentModelId: curModel, availableModels: [{ modelId: curModel, name: curModel }] },
        configOptions: buildConfig(),
      },
    }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") curModel = msg.params.value;
    if (msg.params.configId === "reasoning_effort") curEffort = msg.params.value;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildConfig() } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "429 RESOURCE_EXHAUSTED: quota exceeded" } }) + "\\n");
  }
});
`,
        "utf8"
      );

      // Note: omit JCODE_SHARED_DAEMON=1? Wait: without JCODE_SHARED_DAEMON=1, acp.ts also spawns `serve`!
      // Instead create a tiny `serve` no-op so we ALSO verify per-thread isolated state file!
      fs.writeFileSync(path.join(tmpRoot, "serve"), `setInterval(() => {}, 10000);\n`, "utf8");

      const child = spawn(process.execPath, [cliPath], {
        cwd: tmpRoot,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          JCODE_BIN: process.execPath,
          JCODE_HOME: jcodeHome,
          T3_HOME: t3Home,
          JCODE_MODELS_DEV_OFFLINE: "1",
        },
      });

      interface RpcMsg {
        id?: number;
        method?: string;
        result?: Record<string, unknown>;
        error?: { code?: number; message?: string };
        params?: Record<string, unknown>;
      }
      const waiters = new Map<number, (m: RpcMsg) => void>();
      const updates: RpcMsg[] = [];
      let nextId = 1;
      let outBuf = "";
      child.stdout.on("data", (d: Buffer) => {
        outBuf += d.toString();
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const m = JSON.parse(line) as RpcMsg;
          if (typeof m.id === "number" && waiters.has(m.id)) {
            const r = waiters.get(m.id);
            waiters.delete(m.id);
            r?.(m);
          } else if (m.method === "session/update") {
            updates.push(m);
          }
        }
      });

      const req = (method: string, params: Record<string, unknown>) =>
        new Promise<RpcMsg>((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            waiters.delete(id);
            reject(new Error(`Timed out waiting for ${method}`));
          }, 8000);
          waiters.set(id, (m) => {
            clearTimeout(timer);
            resolve(m);
          });
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });

      try {
        await req("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const newRes = await req("session/new", { cwd: tmpRoot, mcpServers: [] });
        const result = newRes.result as {
          sessionId: string;
          models: { availableModels: Array<{ modelId: string; name: string; _meta?: unknown }> };
          configOptions: Array<{
            id: string;
            name: string;
            category?: string;
            currentValue?: string;
            options?: Array<{ value: string; name: string }>;
          }>;
        };
        const sid = result.sessionId;

        const agModel = result.models.availableModels.find(
          (m) => m.modelId === "gemini-4-hydrogen"
        );
        assert.ok(agModel);
        assert.equal(agModel.name, "Gemini 4 Hydrogen");
        assert.equal(
          agModel._meta,
          undefined,
          "Models omit static _meta so T3 discovers Provider/Account options"
        );
        const glmMatches = result.models.availableModels.filter((m) => m.modelId === "glm-5.4");
        assert.equal(
          glmMatches.length,
          1,
          "Same model slug across OpenRouter and Z.AI must merge into one entry"
        );
        assert.equal(glmMatches[0].name, "GLM-5.4");
        assert.ok(
          result.models.availableModels.some(
            (m) => m.modelId === "qwen3:32b" && m.name === "Qwen3:32B"
          )
        );
        assert.ok(
          result.models.availableModels.some(
            (m) => m.modelId === "gemini-pro-orchestrator-neon" && m.name === "Orchestrator Neon"
          ) ||
            result.models.availableModels.some(
              (m) =>
                m.modelId === "gemini-pro-orchestrator-neon" &&
                m.name === "Gemini Pro Orchestrator Neon"
            )
        );

        const provOpt = result.configOptions.find((c) => c.id === "provider");
        assert.ok(provOpt, "expected Provider configOption");
        assert.equal(provOpt.name, "Provider");
        assert.equal(provOpt.category, "model_config");
        assert.equal(provOpt.currentValue, "antigravity");
        assert.deepEqual(
          provOpt.options?.map((o) => ({ value: o.value, name: o.name })),
          [{ value: "antigravity", name: "Antigravity" }]
        );

        const accOpt = result.configOptions.find((c) => c.id === "account");
        assert.ok(accOpt, "expected Account configOption on Antigravity model");
        assert.equal(accOpt.name, "Account");
        assert.equal(accOpt.category, "model_config");
        assert.equal(accOpt.currentValue, `t3:${hashA}`);
        assert.deepEqual(
          accOpt.options?.map((o) => o.name),
          ["Gemini Pro (Alpha)", "Gemini Plus (Beta)"]
        );

        // Select Account B per-thread
        const setAcc = await req("session/set_config_option", {
          sessionId: sid,
          configId: "account",
          value: `t3:${hashB}`,
        });
        assert.equal(setAcc.error, undefined);
        const setAccCfg = (setAcc.result?.configOptions as typeof result.configOptions) || [];
        assert.equal(setAccCfg.find((c) => c.id === "account")?.currentValue, `t3:${hashB}`);

        // Global ag-active.json must remain untouched (hashA) for per-thread isolation!
        const globalAfter = JSON.parse(
          fs.readFileSync(path.join(jcodeHome, "ag-active.json"), "utf8")
        ) as { hash?: string };
        assert.equal(globalAfter.hash, hashA);

        // Switch to merged model "glm-5.4" -> shows Provider options [OpenRouter, Z.AI], hides Account
        const setGlm = await req("session/set_config_option", {
          sessionId: sid,
          configId: "model",
          value: "glm-5.4",
        });
        const glmCfg = (setGlm.result?.configOptions as typeof result.configOptions) || [];
        assert.equal(glmCfg.find((c) => c.id === "model")?.currentValue, "glm-5.4");
        assert.equal(
          glmCfg.find((c) => c.id === "account"),
          undefined,
          "Account must not appear on non-Antigravity model"
        );
        const glmProv = glmCfg.find((c) => c.id === "provider");
        assert.ok(glmProv, "expected Provider option on glm-5.4");
        assert.equal(glmProv.currentValue, "openrouter");
        assert.deepEqual(
          glmProv.options?.map((o) => ({ value: o.value, name: o.name })),
          [
            { value: "openrouter", name: "OpenRouter" },
            { value: "zai", name: "Z.AI" },
          ]
        );

        // Switch Provider via Provider menu to "zai" -> sends "zai:glm-5.4" and stays on "zai" even when jcode echoes bare "glm-5.4"
        const setProvZai = await req("session/set_config_option", {
          sessionId: sid,
          configId: "provider",
          value: "zai",
        });
        assert.equal(setProvZai.error, undefined);
        const zaiCfg = (setProvZai.result?.configOptions as typeof result.configOptions) || [];
        assert.equal(zaiCfg.find((c) => c.id === "model")?.currentValue, "glm-5.4");
        assert.equal(zaiCfg.find((c) => c.id === "provider")?.currentValue, "zai");

        // Switch Provider back to "openrouter" -> sends "openrouter:z-ai/glm-5.4"
        const setProvOr = await req("session/set_config_option", {
          sessionId: sid,
          configId: "provider",
          value: "openrouter",
        });
        const orCfg = (setProvOr.result?.configOptions as typeof result.configOptions) || [];
        assert.equal(orCfg.find((c) => c.id === "provider")?.currentValue, "openrouter");

        // Invalid Provider for glm-5.4 returns -32602 locally
        const badProv = await req("session/set_config_option", {
          sessionId: sid,
          configId: "provider",
          value: "antigravity",
        });
        assert.ok(badProv.error);
        assert.equal(badProv.error.code, -32602);

        // Legacy prefixed model value still resolves cleanly to unified model + selected provider
        const setLegacyZai = await req("session/set_config_option", {
          sessionId: sid,
          configId: "model",
          value: "zai/glm-5.4",
        });
        const legacyCfg = (setLegacyZai.result?.configOptions as typeof result.configOptions) || [];
        assert.equal(legacyCfg.find((c) => c.id === "model")?.currentValue, "glm-5.4");
        assert.equal(legacyCfg.find((c) => c.id === "provider")?.currentValue, "zai");

        // Switch to Ollama colon model
        await req("session/set_config_option", {
          sessionId: sid,
          configId: "model",
          value: "qwen3:32b",
        });

        // Switch back to Antigravity model -> Account returns with hashB selected and variant efforts
        const setAgBack = await req("session/set_config_option", {
          sessionId: sid,
          configId: "model",
          value: "gemini-4-hydrogen",
        });
        const backCfg = (setAgBack.result?.configOptions as typeof result.configOptions) || [];
        assert.equal(backCfg.find((c) => c.id === "provider")?.currentValue, "antigravity");
        assert.equal(backCfg.find((c) => c.id === "account")?.currentValue, `t3:${hashB}`);
        assert.deepEqual(
          backCfg.find((c) => c.id === "reasoning_effort")?.options?.map((o) => o.value),
          ["low", "medium"]
        );

        // Prompt triggers 429 -> must NOT auto-switch or retry!
        const promptRes = await req("session/prompt", {
          sessionId: sid,
          prompt: [{ type: "text", text: "hello" }],
        });
        assert.ok(promptRes.error, "expected 429 error returned directly");
        assert.match(promptRes.error.message || "", /429/);

        // /provider disable zai removes zai from glm-5.4 provider options and emits config_option_update
        const updatesBefore = updates.length;
        await req("session/prompt", {
          sessionId: sid,
          prompt: [{ type: "text", text: "/provider disable zai" }],
        });
        assert.ok(updates.length > updatesBefore);
        const cfgUpdate = updates
          .slice(updatesBefore)
          .find(
            (u) =>
              (u.params?.update as { sessionUpdate?: string })?.sessionUpdate ===
              "config_option_update"
          );
        assert.ok(cfgUpdate);
        const glmAfterDisable = await req("session/set_config_option", {
          sessionId: sid,
          configId: "model",
          value: "glm-5.4",
        });
        const glmAfterCfg =
          (glmAfterDisable.result?.configOptions as typeof result.configOptions) || [];
        assert.deepEqual(
          glmAfterCfg.find((c) => c.id === "provider")?.options?.map((o) => o.value),
          ["openrouter"]
        );

        // /clear deletes T3 learned acp-model-options cache & models-dev cache cleanly
        assert.equal(fs.existsSync(t3ModelOptsPath), true);
        const clearRes = await req("session/prompt", {
          sessionId: sid,
          prompt: [{ type: "text", text: "/clear" }],
        });
        assert.equal(clearRes.error, undefined);
        assert.equal(fs.existsSync(t3ModelOptsPath), false);

        // Verify fake ACP server logs
        const logged = fs
          .readFileSync(logFile, "utf8")
          .trim()
          .split(/\r?\n/)
          .map(
            (l) =>
              JSON.parse(l) as { method?: string; params?: { configId?: string; value?: string } }
          );
        assert.equal(
          logged.some(
            (m) => m.method === "session/set_config_option" && m.params?.configId === "account"
          ),
          false,
          "account option must be handled locally and never forwarded to jcode"
        );
        assert.equal(
          logged.some(
            (m) => m.method === "session/set_config_option" && m.params?.configId === "provider"
          ),
          false,
          "provider option must be rewritten to model=provider:target before reaching jcode"
        );
        assert.ok(
          logged.some(
            (m) =>
              m.method === "session/set_config_option" &&
              m.params?.value === "openrouter:z-ai/glm-5.4"
          )
        );
        assert.ok(
          logged.some(
            (m) => m.method === "session/set_config_option" && m.params?.value === "zai:glm-5.4"
          )
        );
        assert.ok(
          logged.some(
            (m) =>
              m.method === "session/set_config_option" && m.params?.value === "ollama:qwen3:32b"
          )
        );
        assert.equal(
          logged.filter((m) => m.method === "session/prompt").length,
          1,
          "429 quota error must not trigger automatic retry"
        );
      } finally {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill();
            resolve();
          }, 1500);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    } catch (err) {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      throw err;
    }
  });
});
