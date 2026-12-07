import type { JsonRpcMessage, PlanEntry, PlanItemStatus } from "./types.js";

export function extractPlanTitle(update: Record<string, unknown>): string | null {
  const rawInput = update.rawInput as { plan?: { title?: unknown } } | undefined;
  const fromRaw = rawInput?.plan?.title;
  if (typeof fromRaw === "string" && fromRaw.trim()) return fromRaw.trim();
  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      const b = block as { content?: { text?: unknown }; text?: unknown } | undefined;
      const text = typeof b?.content?.text === "string" ? b.content.text : b?.text;
      if (typeof text !== "string") continue;
      const idx = text.indexOf("\nPlan:\n");
      if (idx !== -1) {
        try {
          const parsed = JSON.parse(text.slice(idx + 7).trim()) as { title?: unknown };
          if (typeof parsed?.title === "string" && parsed.title.trim()) return parsed.title.trim();
        } catch {}
      }
    }
  }
  return null;
}

export function normalizePlanStatus(status: unknown): PlanItemStatus {
  const s = String(status || "pending")
    .toLowerCase()
    .trim();
  if (s === "completed" || s === "done" || s === "finished") return "completed";
  if (s === "cancelled" || s === "canceled" || s === "skipped") return "cancelled";
  if (s === "in_progress" || s === "in-progress" || s === "active" || s === "running") {
    return "in_progress";
  }
  return "pending";
}

export function parseLeadingJsonArray(text: unknown): unknown[] | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("[")) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(trimmed.slice(0, i + 1)) as unknown;
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function toPlanEntries(items: unknown): PlanEntry[] | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const entries: PlanEntry[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const obj = item as {
      content?: unknown;
      name?: unknown;
      title?: unknown;
      status?: unknown;
      priority?: unknown;
    };
    const content = String(obj.content || obj.name || obj.title || "").trim();
    if (!content) continue;
    const entry: PlanEntry = {
      content,
      status: normalizePlanStatus(obj.status),
    };
    if (typeof obj.priority === "string" && obj.priority.trim()) {
      entry.priority = obj.priority.trim().toLowerCase();
    }
    entries.push(entry);
  }
  return entries.length > 0 ? entries : null;
}

export function createPlanTracker() {
  const planToolCallIds = new Set<string>();
  const lastEmittedPlanBySession = new Map<string, string>();
  const planTitleBySession = new Map<string, string>();
  const activePlanIdBySession = new Map<string, string>();

  function extractPlanEntriesFromUpdate(update: Record<string, unknown>): PlanEntry[] | null {
    const isToolUpdate =
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
    if (!isToolUpdate) return null;

    const title = typeof update.title === "string" ? update.title.toLowerCase() : "";
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const isPlanTitle =
      title === "updating plan" || title.includes("todo") || title.includes("plan");
    if (isPlanTitle && toolCallId) {
      planToolCallIds.add(toolCallId);
    }
    const tracked = isPlanTitle || (toolCallId !== "" && planToolCallIds.has(toolCallId));
    if (!tracked) return null;

    // 1. Prefer authoritative full todo list from tool result content
    if (Array.isArray(update.content)) {
      for (const block of update.content) {
        const b = block as { content?: { text?: unknown }; text?: unknown } | undefined;
        const text = typeof b?.content?.text === "string" ? b.content.text : b?.text;
        const arr = parseLeadingJsonArray(text);
        const entries = toPlanEntries(arr);
        if (entries) return entries;
      }
    }

    // 2. Fallback to full list in rawInput (phases[].lanes[].items[] or todos[] / items[])
    const raw = update.rawInput as
      | {
          phases?: Array<{ lanes?: Array<{ items?: unknown[] }> }>;
          todos?: unknown;
          items?: unknown;
        }
      | undefined;
    if (raw && typeof raw === "object") {
      if (Array.isArray(raw.phases)) {
        const flat: unknown[] = [];
        for (const phase of raw.phases) {
          if (!phase || !Array.isArray(phase.lanes)) continue;
          for (const lane of phase.lanes) {
            if (lane && Array.isArray(lane.items)) flat.push(...lane.items);
          }
        }
        const entries = toPlanEntries(flat);
        if (entries) return entries;
      }
      const direct = toPlanEntries(raw.todos || raw.items);
      if (direct) return direct;
    }

    return null;
  }

  function maybeEmitPlanUpdate(msg: JsonRpcMessage, emit: (payload: JsonRpcMessage) => void): void {
    if (!msg || msg.method !== "session/update") return;
    const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
    const update = msg.params?.update as Record<string, unknown> | undefined;
    if (!sessionId || !update || typeof update !== "object") return;

    const discoveredTitle = extractPlanTitle(update);
    if (discoveredTitle) planTitleBySession.set(sessionId, discoveredTitle);
    const entries = extractPlanEntriesFromUpdate(update);
    if (!entries) return;

    const planId = planTitleBySession.get(sessionId) || "jcode-plan";
    const prevPlanId = activePlanIdBySession.get(sessionId);
    if (prevPlanId && prevPlanId !== planId) {
      emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "plan_removed",
            planId: prevPlanId,
          },
        },
      });
    }
    activePlanIdBySession.set(sessionId, planId);
    const sig = JSON.stringify({ planId, entries });
    if (lastEmittedPlanBySession.get(sessionId) === sig) return;
    lastEmittedPlanBySession.set(sessionId, sig);
    emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "plan_update",
          plan: {
            planId,
            type: "items",
            entries,
          },
        },
      },
    });
  }

  return { maybeEmitPlanUpdate };
}
