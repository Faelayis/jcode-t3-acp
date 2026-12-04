import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(rootDir, "dist", "cli.js");
const bridgePath = path.join(rootDir, "dist", "mcp-bridge.js");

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
});
