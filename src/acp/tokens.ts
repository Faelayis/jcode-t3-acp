import fs from "node:fs";
import type { JsonRpcId, JsonRpcMessage, TurnTokenMeta } from "./types.js";

export interface TokensConfig {
  footer: boolean;
}

export function readTokensConfig(configPath: string): TokensConfig {
  try {
    if (!fs.existsSync(configPath)) return { footer: true };
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { footer?: unknown };
    return { footer: typeof raw.footer === "boolean" ? raw.footer : true };
  } catch {
    return { footer: true };
  }
}

export function writeTokensConfig(configPath: string, cfg: TokensConfig): void {
  try {
    const tmp = `${configPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, configPath);
  } catch {}
}

export function formatTokenCount(n: number): string {
  const num = Math.max(1, Math.round(Number(n) || 0));
  if (num >= 10000) return `${Math.round(num / 1000)}k tok`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k tok`;
  return `${num} tok`;
}

export function measureChars(val: unknown): number {
  if (val === undefined || val === null) return 0;
  if (typeof val === "string") return val.length;
  try {
    return JSON.stringify(val).length;
  } catch {
    return 0;
  }
}

export function stripTokenSuffix(title: unknown): string {
  return String(title || "")
    .replace(/\s*·\s*[~+]\d+(?:\.\d+)?k?\s*tok$/i, "")
    .trim();
}

export function formatCompactNum(n: number): string {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 10000) return `${Math.round(num / 1000)}k`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

interface ToolMetaEntry {
  baseTitle: string;
  inputChars: number;
  outputChars: number;
  completed: boolean;
  queuedForActual: boolean;
}

export function createTokenTracker(tokensConfigPath: string) {
  const toolMetaById = new Map<string, ToolMetaEntry>();
  const lastUsageUsedBySession = new Map<string, number>();
  const pendingToolsBySession = new Map<string, string[]>();
  const promptTurnMeta = new Map<JsonRpcId, TurnTokenMeta>();
  let compactionSeq = 0;

  function recordPromptStart(reqId: JsonRpcId, sessionId: string): void {
    promptTurnMeta.set(reqId, {
      sessionId,
      startUsed: lastUsageUsedBySession.get(sessionId),
      toolIds: new Set<string>(),
    });
  }

  function handlePromptCompletion(
    parsed: JsonRpcMessage,
    emitChatChunk: (sessionId: string, text: string) => void
  ): void {
    if (parsed.id === undefined || !promptTurnMeta.has(parsed.id)) return;
    const turnMeta = promptTurnMeta.get(parsed.id);
    promptTurnMeta.delete(parsed.id);
    if (!turnMeta || !parsed.result || parsed.result.stopReason !== "end_turn") return;
    if (!readTokensConfig(tokensConfigPath).footer) return;
    const u = parsed.result.usage as
      { inputTokens?: unknown; outputTokens?: unknown; cachedReadTokens?: unknown } | undefined;
    if (!u || typeof u !== "object") return;
    const inTok = Number(u.inputTokens) || 0;
    const outTok = Number(u.outputTokens) || 0;
    const cachedTok = Number(u.cachedReadTokens) || 0;
    if (inTok === 0 && outTok === 0) return;

    const parts: string[] = [];
    parts.push(
      cachedTok > 0
        ? `${formatCompactNum(inTok)} in (${formatCompactNum(cachedTok)} cached)`
        : `${formatCompactNum(inTok)} in`
    );
    parts.push(`${formatCompactNum(outTok)} out`);
    const endUsed = lastUsageUsedBySession.get(turnMeta.sessionId);
    if (turnMeta.startUsed !== undefined && endUsed !== undefined && endUsed > turnMeta.startUsed) {
      parts.push(`+${formatCompactNum(endUsed - turnMeta.startUsed)} ctx`);
    }
    const toolCount = turnMeta.toolIds.size;
    if (toolCount > 0) {
      parts.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
    }
    emitChatChunk(turnMeta.sessionId, `\n\n_${parts.join(" · ")}_`);
  }

  function applyToolInlineTokens(msg: JsonRpcMessage): {
    msg: JsonRpcMessage;
    extras: JsonRpcMessage[];
  } {
    if (!msg || msg.method !== "session/update") {
      return { msg, extras: [] };
    }
    const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
    const upd = msg.params?.update as Record<string, unknown> | undefined;
    if (!sessionId || !upd || typeof upd !== "object") {
      return { msg, extras: [] };
    }

    if (upd.sessionUpdate === "tool_call" || upd.sessionUpdate === "tool_call_update") {
      const tid = typeof upd.toolCallId === "string" ? upd.toolCallId : "";
      if (!tid) return { msg, extras: [] };
      const meta: ToolMetaEntry = toolMetaById.get(tid) || {
        baseTitle: "",
        inputChars: 0,
        outputChars: 0,
        completed: false,
        queuedForActual: false,
      };
      if (typeof upd.title === "string" && upd.title.trim()) {
        meta.baseTitle = stripTokenSuffix(upd.title);
      }
      if (upd.rawInput !== undefined) {
        meta.inputChars = Math.max(meta.inputChars, measureChars(upd.rawInput));
      }
      if (upd.content !== undefined || upd.rawOutput !== undefined) {
        const outLen = measureChars(upd.content) + measureChars(upd.rawOutput);
        meta.outputChars = Math.max(meta.outputChars, outLen);
      }
      const isTerminal =
        upd.status === "completed" ||
        upd.status === "failed" ||
        (upd.sessionUpdate === "tool_call_update" &&
          Array.isArray(upd.content) &&
          upd.content.length > 0);

      toolMetaById.set(tid, meta);

      if (isTerminal && meta.baseTitle) {
        meta.completed = true;
        for (const tm of promptTurnMeta.values()) {
          if (tm.sessionId === sessionId) tm.toolIds.add(tid);
        }
        if (!meta.queuedForActual) {
          meta.queuedForActual = true;
          const list = pendingToolsBySession.get(sessionId) || [];
          list.push(tid);
          pendingToolsBySession.set(sessionId, list);
        }
        const estTokens = Math.max(1, Math.round((meta.inputChars + meta.outputChars) / 4));
        return {
          msg: {
            ...msg,
            params: {
              ...msg.params,
              update: {
                ...upd,
                title: `${meta.baseTitle} · ~${formatTokenCount(estTokens)}`,
              },
            },
          },
          extras: [],
        };
      }
      return { msg, extras: [] };
    }

    if (
      upd.sessionUpdate === "usage_update" &&
      typeof upd.used === "number" &&
      Number.isFinite(upd.used)
    ) {
      const prev = lastUsageUsedBySession.get(sessionId);
      lastUsageUsedBySession.set(sessionId, upd.used);
      if (prev !== undefined && prev >= 30000 && upd.used < prev * 0.65) {
        pendingToolsBySession.set(sessionId, []);
        return {
          msg,
          extras: [
            {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "compaction_update",
                  compactionId: `jcode-compact-${++compactionSeq}`,
                  status: "completed",
                  summary: [
                    {
                      type: "text",
                      text: `Context compacted: ${formatTokenCount(prev)} → ${formatTokenCount(upd.used)}`,
                    },
                  ],
                },
              },
            },
          ],
        };
      }
      if (prev !== undefined && upd.used > prev) {
        const delta = upd.used - prev;
        const pending = pendingToolsBySession.get(sessionId) || [];
        pendingToolsBySession.set(sessionId, []);
        if (pending.length === 1 && delta > 0) {
          const tid = pending[0];
          const meta = toolMetaById.get(tid);
          if (meta && meta.baseTitle) {
            return {
              msg,
              extras: [
                {
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId,
                    update: {
                      sessionUpdate: "tool_call_update",
                      toolCallId: tid,
                      title: `${meta.baseTitle} · +${formatTokenCount(delta)}`,
                    },
                  },
                },
              ],
            };
          }
        } else if (pending.length > 1 && delta > 0) {
          const valid = pending
            .map((tid) => ({ tid, meta: toolMetaById.get(tid) }))
            .filter((x): x is { tid: string; meta: ToolMetaEntry } =>
              Boolean(x.meta && x.meta.baseTitle)
            );
          if (valid.length > 0) {
            const weights = valid.map((x) => Math.max(1, x.meta.inputChars + x.meta.outputChars));
            const totalWeight = weights.reduce((a, b) => a + b, 0);
            let assigned = 0;
            const extras: JsonRpcMessage[] = valid.map((x, idx) => {
              const share =
                idx === valid.length - 1
                  ? Math.max(1, delta - assigned)
                  : Math.max(1, Math.round((weights[idx] / totalWeight) * delta));
              assigned += share;
              return {
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: x.tid,
                    title: `${x.meta.baseTitle} · ≈+${formatTokenCount(share)}`,
                  },
                },
              };
            });
            return { msg, extras };
          }
        }
      }
    }

    return { msg, extras: [] };
  }

  return {
    recordPromptStart,
    handlePromptCompletion,
    applyToolInlineTokens,
  };
}
