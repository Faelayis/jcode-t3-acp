import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
const bridgePath = path.join(rootDir, "dist", "mcp-bridge.js");
const switchAgPath = path.join(rootDir, "dist", "switch-ag.js");

describe("jcode-t3-acp CLI", () => {
  it("prints help and version", () => {
    const help = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    assert.match(help, /jcode-t3-acp/);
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
      const t3Cache = path.join(t3Home, "caches", "jcode.json");
      fs.mkdirSync(path.dirname(jcodeCache), { recursive: true });
      fs.mkdirSync(path.dirname(t3Cache), { recursive: true });
      fs.writeFileSync(jcodeCache, "{}\n", "utf8");
      fs.writeFileSync(t3Cache, "{}\n", "utf8");

      const out = execFileSync(process.execPath, [cliPath, "clear"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.match(out, /Cleared model caches/);
      assert.equal(fs.existsSync(jcodeCache), false);
      assert.equal(fs.existsSync(t3Cache), false);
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
    const serverInfo = (initResp.result as { serverInfo?: { name?: string; version?: string } })?.serverInfo;
    assert.equal(serverInfo?.name, "t3-code");
    assert.equal(serverInfo?.version, expectedVersion);
    assert.ok(pingResp);
  });

  it("acp wrapper formats effort options in Title Case, discovers project skills/commands, and handles /status & /reload", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3-acp-test-"));
    try {
      const writeSkill = (rel: string, content: string) => {
        const full = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      };
      writeSkill(".agents/skills/demo-agent/SKILL.md", "---\nname: demo-agent\ndescription: Demo agent skill\n---\nbody\n");
      writeSkill(".claude/commands/demo-cmd.md", "---\ndescription: Demo claude command\n---\nbody\n");
      writeSkill(".cursor/skills/demo-cursor/SKILL.md", "---\nname: demo-cursor\ndescription: Demo cursor skill\n---\nbody\n");
      writeSkill(".opencode/skills/demo-opencode/SKILL.md", "---\nname: demo-opencode\ndescription: Demo opencode skill\n---\nbody\n");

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
                commandsUpdate = upd.availableCommands as Array<{ name: string; description?: string }>;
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
      const modelsBlock = (sessionResp.result as { models?: { availableModels?: Array<{ modelId: string; name: string }> } })?.models;
      const availableModels = modelsBlock?.availableModels || [];
      assert.ok(availableModels.length > 0, "expected availableModels");
      const modelIds = availableModels.map((m) => m.modelId);
      const firstIndex = (prefix: string) => modelIds.findIndex((id) => id.startsWith(prefix));
      const agIdx = firstIndex("antigravity/");
      const oaIdx = firstIndex("openai/");
      const cpIdx = firstIndex("copilot/");
      if (agIdx >= 0 && oaIdx >= 0) assert.ok(agIdx < oaIdx, "expected antigravity before openai");
      if (oaIdx >= 0 && cpIdx >= 0) assert.ok(oaIdx < cpIdx, "expected openai before copilot");
      const g4Idx = modelIds.indexOf("antigravity/gemini-4-hydrogen");
      const g3Idx = modelIds.indexOf("antigravity/gemini-3-flash");
      const g25Idx = modelIds.indexOf("antigravity/gemini-2.5-flash");
      if (g4Idx >= 0 && g3Idx >= 0) assert.ok(g4Idx < g3Idx, "expected gemini-4 before gemini-3");
      if (g3Idx >= 0 && g25Idx >= 0) assert.ok(g3Idx < g25Idx, "expected gemini-3 before gemini-2.5");
      const g4Model = availableModels.find((m) => m.modelId === "antigravity/gemini-4-hydrogen");
      if (g4Model) {
        assert.equal(g4Model.name, "Gemini 4 Hydrogen (AG)");
      }
      for (const m of availableModels) {
        assert.match(m.name, /^[A-Z0-9]/, `expected capitalized model display name, got "${m.name}"`);
        assert.ok(!m.name.includes("_"), `unexpected raw underscore in model display name "${m.name}"`);
      }
      const configOptions = (sessionResp.result as { configOptions?: Array<Record<string, unknown>> })?.configOptions || [];
      const effortOpt = configOptions.find((o) => o.id === "reasoning_effort");
      assert.ok(effortOpt, "expected reasoning_effort configOption");
      assert.equal(effortOpt.name, "Reasoning Effort");
      const effortOptions = (effortOpt.options as Array<{ value: string; name: string }>) || [];
      assert.ok(effortOptions.length > 0, "expected at least one effort option");
      for (const opt of effortOptions) {
        assert.match(opt.name, /^[A-Z]/, `expected Title Case effort label, got "${opt.name}"`);
        assert.notEqual(opt.name, opt.name.toLowerCase(), `expected non-lowercase label for "${opt.value}"`);
        if (opt.value === "xhigh") assert.equal(opt.name, "Extra High");
        if (opt.value === "xlow") assert.equal(opt.name, "Extra Low");
      }

      assert.ok(commandsUpdate, "expected available_commands_update");
      const names = new Set(commandsUpdate.map((c) => c.name));
      for (const cmd of ["status", "help", "reload", "clear", "skills", "provider", "ag", "usage", "fallback"]) {
        assert.ok(names.has(cmd), `expected /${cmd} in availableCommands`);
      }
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
      assert.match(statusText, /Effort:\s+Medium/);
      assert.match(statusText, /4 project/);
      assert.match(statusText, /Fallback:/);
      assert.ok(
        versionText.includes(`jcode-t3-acp v${expectedVersion}`),
        `expected wrapper version in /version output, got: ${versionText}`
      );
      assert.match(versionText, /jcode v\d+\.\d+\.\d+/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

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
      assert.equal(
        resolved,
        path.join(t3Home, "userdata", "providers", "antigravity", hash)
      );

      const acpHelpRes = spawnSync(process.execPath, [cliPath, "agy-shim", "acp", "--help"], {
        encoding: "utf8",
        env: { ...process.env, JCODE_HOME: jcodeHome, T3_HOME: t3Home },
      });
      assert.equal(acpHelpRes.status, 0);
      const acpHelpOut = `${acpHelpRes.stdout || ""}\n${acpHelpRes.stderr || ""}`;
      assert.match(acpHelpOut, /Usage:/);
      assert.doesNotMatch(acpHelpOut, /unexpected argument "agy-shim"/);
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
    const primarySeen: Array<{ method: string; auth?: string; exposure?: string; custom?: string }> = [];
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
        const msg = JSON.parse(body) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        primarySeen.push({
          method: msg.method || "",
          auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          exposure: typeof req.headers["t3-tool-exposure"] === "string" ? req.headers["t3-tool-exposure"] : undefined,
          custom: typeof req.headers["x-custom-t3"] === "string" ? req.headers["x-custom-t3"] : undefined,
        });
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "prim-sid-1" });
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
                tools: [{ name: "t3_ping", description: "Primary ping", inputSchema: { type: "object" } }],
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
        const msg = JSON.parse(body) as { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "extra-http-1" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }));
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
              result: { tools: [{ name: "echo_http", description: "HTTP tool", inputSchema: { type: "object" } }] },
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
          const msg = JSON.parse(body) as { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
          res.writeHead(202);
          res.end();
          const stream = sseNotificationStreams[0];
          if (!stream || msg.id === undefined) return;
          if (msg.method === "initialize") {
            stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } })}\n\n`);
          } else if (msg.method === "tools/list") {
            stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_sse", description: "SSE tool", inputSchema: { type: "object" } }] } })}\n\n`);
          } else if (msg.method === "tools/call") {
            stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `sse:${msg.params?.name}:${JSON.stringify(msg.params?.arguments || {})}` }] } })}\n\n`);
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
      const inactiveChild = spawn(process.execPath, [bridgePath], { stdio: ["pipe", "pipe", "pipe"], env: bridgeEnv });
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
        inactiveChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }) + "\n");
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

      const bridge = spawn(process.execPath, [bridgePath], { stdio: ["pipe", "pipe", "pipe"], env: bridgeEnv });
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

      const sendReq = (msg: Record<string, unknown>) => bridge.stdin.write(JSON.stringify(msg) + "\n");

      sendReq({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
      const initMsg = await waitForMsg((m) => m.id === 1, "initialize");
      const caps = (initMsg.result as { capabilities?: Record<string, unknown> })?.capabilities;
      assert.ok(caps?.resources, "expected upstream resources capability passthrough");
      assert.ok(caps?.prompts, "expected upstream prompts capability passthrough");
      assert.equal((caps?.tools as { listChanged?: boolean })?.listChanged, true);

      sendReq({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const listMsg = await waitForMsg((m) => m.id === 2, "tools/list");
      const tools = ((listMsg.result as { tools?: Array<{ name: string }> })?.tools || []).map((t) => t.name);
      assert.ok(tools.includes("t3_ping"));
      assert.ok(tools.includes("my-http__echo_http"));
      assert.ok(tools.includes("my-sse__echo_sse"));
      assert.ok(tools.includes("my-stdio__echo_stdio"));

      // Verify primary headers
      assert.ok(
        primarySeen.some(
          (s) => s.method === "tools/list" && s.auth === "Bearer t3-tok" && s.exposure === "deferred" && s.custom === "yes"
        )
      );

      // Call primary + HTTP + SSE + stdio tools
      sendReq({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "t3_ping", arguments: {} } });
      const primaryCall = await waitForMsg((m) => m.id === 3, "primary tools/call");
      assert.match(JSON.stringify(primaryCall.result), /primary-ok/);
      assert.ok(inbox.some((m) => m.method === "notifications/progress"));

      sendReq({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "my-http__echo_http", arguments: { a: 1 } } });
      const httpCall = await waitForMsg((m) => m.id === 4, "http tools/call");
      assert.match(JSON.stringify(httpCall.result), /http:echo_http:hval:/);

      sendReq({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "my-sse__echo_sse", arguments: { b: 2 } } });
      const sseCall = await waitForMsg((m) => m.id === 5, "sse tools/call");
      assert.match(JSON.stringify(sseCall.result), /sse:echo_sse:/);

      sendReq({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "my-stdio__echo_stdio", arguments: {} } });
      const stdioCall = await waitForMsg((m) => m.id === 6, "stdio tools/call");
      assert.match(JSON.stringify(stdioCall.result), /stdio:echo_stdio:sval/);

      // Verify GET SSE notification forwarding
      assert.ok(primaryNotificationStreams.length > 0, "expected primary GET SSE stream");
      primaryNotificationStreams[0].write(
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`
      );
      await waitForMsg((m) => m.method === "notifications/tools/list_changed", "GET SSE notification");

      // Verify custom MCP_BRIDGE_CALL_TIMEOUT_MS triggers timeout error on slow call
      slowMode = true;
      sendReq({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "t3_ping", arguments: {} } });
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
        try { s.end(); } catch {}
      }
      for (const s of sseNotificationStreams) {
        try { s.end(); } catch {}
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
            { type: "http", name: "extra-http", url: "http://127.0.0.1:5000/mcp", headers: { "x-k": "v" } },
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
        shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: tmpRoot, mcpServers: [] } }) + "\n");
        shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "s1", cwd: tmpRoot, mcpServers: [] } }) + "\n");
      });

      for (const reqMsg of echoed) {
        const servers = ((reqMsg.params as { mcpServers?: Array<Record<string, unknown>> })?.mcpServers) || [];
        const names = servers.map((s) => s.name);
        assert.ok(names.includes("t3-code"), "expected t3-code injected");
        assert.ok(names.includes("extra-http"), "expected extra-http injected");
        assert.ok(names.includes("fae-bridge"), "expected fae-bridge stdio injected");
        assert.equal(names.includes("chrome-use"), false, "expected profile chrome-use deduplicated");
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

  it("acp wrapper advertises http/sse mcpCapabilities and preserves captured headers/servers across prompts", async () => {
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
      const agentInfo = (initResp?.result as { agentInfo?: { name?: string; version?: string } })?.agentInfo;
      assert.equal(agentInfo?.name, "jcode");
      assert.ok(
        agentInfo?.version?.startsWith(`${expectedVersion}+jcode.`),
        `expected combined agentInfo.version starting with ${expectedVersion}+jcode., got: ${agentInfo?.version}`
      );
      assert.match(
        agentInfo?.version || "",
        new RegExp(`^${expectedVersion.replace(/\./g, "\\.")}\\+jcode\\.\\d+\\.\\d+\\.\\d+`)
      );
      const mcpCaps = (initResp?.result as { agentCapabilities?: { mcpCapabilities?: Record<string, boolean> } })
        ?.agentCapabilities?.mcpCapabilities;
      assert.equal(mcpCaps?.http, true);
      assert.equal(mcpCaps?.sse, true);

      const bridgeState = JSON.parse(fs.readFileSync(path.join(jcodeHome, "t3-mcp-bridge.json"), "utf8")) as {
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
  });

  it("update subcommand resolves remote SHA, detects lockfile status in --check, and clears only jcode-t3-acp Bun cache", async () => {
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
        const child = spawn(process.execPath, [cliPath, "update", "--check", "--bun"], {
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

      const { clearBunPackageCache, getInstalledBunCommitSha, parseUpdateArgs } = await import(
        "../dist/lib/update.js"
      );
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
        ref: "dev",
        help: false,
      });

      const invalid = parseUpdateArgs(["--unknown-flag"]);
      assert.match(invalid.error || "", /Unknown option: --unknown-flag/);
    } finally {
      server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("acp wrapper maps variant reasoning_effort cleanly, absorbs unsupported effort errors, and remaps non-auth -32000 errors", async () => {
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
        ((newResp.result as { models?: { availableModels?: Array<{ modelId: string }> } } | undefined)?.models
          ?.availableModels) || [];
      const modelSet = new Set(availableModels.map((m) => m.modelId));

      if (modelSet.has("antigravity/gemini-4-hydrogen")) {
        const setModelResp = await req("session/set_config_option", {
          sessionId,
          configId: "model",
          value: "antigravity/gemini-4-hydrogen",
        });
        assert.equal(setModelResp.error, undefined);

        const setLowResp = await req("session/set_config_option", {
          sessionId,
          configId: "reasoning_effort",
          value: "low",
        });
        assert.equal(setLowResp.error, undefined, `unexpected error setting low effort: ${JSON.stringify(setLowResp.error)}`);
        const lowConfigs = (setLowResp.result?.configOptions as ConfigOptionItem[] | undefined) || [];
        assert.equal(lowConfigs.find((c) => c.id === "model")?.currentValue, "antigravity/gemini-4-hydrogen");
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
        const highConfigs = (setHighResp.result?.configOptions as ConfigOptionItem[] | undefined) || [];
        assert.equal(highConfigs.find((c) => c.id === "reasoning_effort")?.currentValue, "high");
      }

      const unsupportedCandidate = ["copilot/claude-sonnet-4.6", "antigravity/gemini-pro-orchestrator-neon"].find((id) =>
        modelSet.has(id)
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
        assert.ok(Array.isArray(effortResp.result?.configOptions), "expected configOptions array on fallback");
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
  });
});
