import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(rootDir, "dist", "cli.js");
const bridgePath = path.join(rootDir, "dist", "mcp-bridge.js");
const switchAgPath = path.join(rootDir, "dist", "switch-ag.js");

describe("jcode-t3-acp CLI", () => {
  it("prints help and version", () => {
    const help = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    assert.match(help, /jcode-t3-acp/);
    const ver = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" }).trim();
    assert.match(ver, /^\d+\.\d+\.\d+/);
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
    assert.equal((initResp.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "t3-code");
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
      let commandsUpdate: Array<{ name: string; description?: string }> | undefined;
      let statusText = "";
      let statusDone = false;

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
            } else if (msg.method === "session/update") {
              const upd = (msg.params as { update?: Record<string, unknown> })?.update;
              if (upd?.sessionUpdate === "available_commands_update") {
                commandsUpdate = upd.availableCommands as Array<{ name: string; description?: string }>;
              } else if (upd?.sessionUpdate === "agent_message_chunk") {
                const text = (upd.content as { text?: string })?.text;
                if (typeof text === "string") statusText += text;
              }
            }
            if (sessionResp && commandsUpdate && statusDone) {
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
});
