import fs from "node:fs";
import path from "node:path";
import { APPDATA, HOME_DIR, JCODE_DIR } from "../core/paths.js";
import type { AvailableCommand, DiscoveredSkill, JsonRpcMessage } from "./types.js";

export const PROJECT_SKILL_SUBDIRS: ReadonlyArray<readonly string[]> = [
  [".jcode", "skills"],
  [".agents", "skills"],
  [".claude", "skills"],
  [".claude", "commands"],
  [".codex", "skills"],
  [".gemini", "skills"],
  [".cursor", "skills"],
  [".opencode", "skills"],
];

export function getProjectSkillRoots(cwd: string): string[] {
  if (typeof cwd !== "string" || !cwd) return [];
  return PROJECT_SKILL_SUBDIRS.map((parts) => path.join(cwd, ...parts));
}

export function getSkillSearchRoots(sessionCwd: string): string[] {
  const projectRoots = getProjectSkillRoots(sessionCwd);
  const globalRoots = [
    path.join(JCODE_DIR, "skills"),
    path.join(HOME_DIR, ".agents", "skills"),
    path.join(HOME_DIR, ".claude", "skills"),
    path.join(HOME_DIR, ".claude", "commands"),
    ...(process.platform === "win32"
      ? [path.join(APPDATA, "skillshare", "skills")]
      : [
          path.join(HOME_DIR, ".config", "skillshare", "skills"),
          path.join(HOME_DIR, ".local", "share", "skillshare", "skills"),
        ]),
  ];
  return Array.from(new Set([...projectRoots, ...globalRoots]));
}

export function parseSkillFrontmatter(skillFilePath: string): Record<string, string> {
  try {
    const raw = fs.readFileSync(skillFilePath, "utf8");
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return {};
    const fm: Record<string, string> = {};
    for (const line of match[1].split(/\r?\n/)) {
      const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      let val = m[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      fm[m[1]] = val;
    }
    return fm;
  } catch {
    return {};
  }
}

export function discoverSkillsInRoots(roots: string[]): DiscoveredSkill[] {
  const found: DiscoveredSkill[] = [];
  const seen = new Set<string>();
  const addSkillFile = (skillFile: string, fallbackName: string) => {
    if (!fs.existsSync(skillFile)) return;
    const fm = parseSkillFrontmatter(skillFile);
    const name = (fm.name || fallbackName || "").trim();
    if (!name || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    found.push({
      name,
      description: (fm.description || "").trim(),
      path: skillFile,
    });
  };
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const isCommandsDir = path.basename(root).toLowerCase() === "commands";
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (isCommandsDir && entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          addSkillFile(path.join(root, entry.name), entry.name.replace(/\.md$/i, ""));
          continue;
        }
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const directFile = path.join(root, entry.name, "SKILL.md");
        if (fs.existsSync(directFile)) {
          addSkillFile(directFile, entry.name);
          continue;
        }
        // Check 1-level nested plugin/group skills (e.g. skills/<group>/<skill>/SKILL.md)
        try {
          const groupDir = path.join(root, entry.name);
          for (const sub of fs.readdirSync(groupDir, { withFileTypes: true })) {
            if (isCommandsDir && sub.isFile() && sub.name.toLowerCase().endsWith(".md")) {
              addSkillFile(path.join(groupDir, sub.name), sub.name.replace(/\.md$/i, ""));
              continue;
            }
            if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
            addSkillFile(path.join(groupDir, sub.name, "SKILL.md"), sub.name);
          }
        } catch {}
      }
    } catch {}
  }
  return found;
}

export function findSkillFilePath(skillName: string, sessionCwd: string): string | null {
  const roots = getSkillSearchRoots(sessionCwd);
  const target = skillName.toLowerCase();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const isCommandsDir = path.basename(root).toLowerCase() === "commands";
    const direct = path.join(root, skillName, "SKILL.md");
    if (fs.existsSync(direct)) return direct;
    if (isCommandsDir) {
      const directMd = path.join(root, `${skillName}.md`);
      if (fs.existsSync(directMd)) return directMd;
    }
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (isCommandsDir && entry.isFile() && entry.name.toLowerCase() === `${target}.md`) {
          return path.join(root, entry.name);
        }
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name.toLowerCase() === target) {
          const p = path.join(root, entry.name, "SKILL.md");
          if (fs.existsSync(p)) return p;
        }
        const nested = path.join(root, entry.name, skillName, "SKILL.md");
        if (fs.existsSync(nested)) return nested;
        if (isCommandsDir) {
          const nestedMd = path.join(root, entry.name, `${skillName}.md`);
          if (fs.existsSync(nestedMd)) return nestedMd;
        }
      }
    } catch {}
  }
  return null;
}

export const BUILTIN_SLASH_COMMANDS = new Set([
  "ag",
  "usage",
  "tokens",
  "close",
  "swarm",
  "compact",
  "memory",
  "auth",
  "doctor",
  "mcp",
  "version",
  "model",
  "models",
  "effort",
  "clear",
  "help",
  "status",
  "config",
  "new",
  "resume",
  "quit",
  "exit",
  "login",
  "logout",
  "reload",
  "provider",
  "skills",
]);

export const EXTRA_SLASH_COMMANDS: AvailableCommand[] = [
  {
    name: "status",
    description:
      "Show active J-Code session status, model, effort, account, and skills count (0 tokens)",
  },
  {
    name: "help",
    description: "Show available J-Code slash commands and $skill usage (0 tokens)",
  },
  {
    name: "reload",
    description: "Rescan project and global skills and refresh commands in T3 Code (0 tokens)",
  },
  {
    name: "clear",
    description: "Clear J-Code & T3 model caches and reload available models (0 tokens)",
    input: { hint: "[models | cache]" },
  },
  {
    name: "skills",
    description: "List discovered project and global skills for the active workspace (0 tokens)",
    input: { hint: "[project | all | <filter>]" },
  },
  {
    name: "provider",
    description: "Inspect or configure J-Code providers & account source (0 tokens)",
    input: {
      hint: "[list | source <auto|t3|jcode> | enable <id> | disable <id> | only <ids> | reset]",
    },
  },
  {
    name: "swarm",
    description: "Check jcode swarm status or parallelize work across swarm workers",
    input: { hint: "status | <task to parallelize>" },
  },
  {
    name: "compact",
    description: "Summarize and compact the current jcode session context",
  },
  {
    name: "memory",
    description: "Search, list, or save notes in jcode memory",
    input: { hint: "[search <query> | list | save <note>]" },
  },
  {
    name: "auth",
    description: "Show jcode authentication status for all providers (0 tokens)",
  },
  {
    name: "doctor",
    description: "Run jcode auth & provider health diagnostics (0 tokens)",
  },
  {
    name: "mcp",
    description: "List configured jcode MCP servers (0 tokens)",
  },
  {
    name: "version",
    description: "Show jcode-t3code-acp and jcode CLI versions (0 tokens)",
  },
  {
    name: "tokens",
    description: "Toggle per-turn token summary footer (on | off | status)",
    input: { hint: "on | off | status" },
  },
  {
    name: "close",
    description:
      "Close this J-Code ACP process tree now to free RAM (send any message later to resume)",
  },
];

export const AG_COMMAND: AvailableCommand = {
  name: "ag",
  description:
    "List or switch Google Antigravity account (<alias|email|number|jcode>, sync, --live)",
  input: { hint: "list | --live | <alias|email|number|jcode> | sync | source <auto|t3|jcode>" },
};

export const USAGE_COMMAND: AvailableCommand = {
  name: "usage",
  description:
    "Show live usage limits for the active model's provider (or /usage all for every provider)",
  input: { hint: "[all | <provider>]" },
};

export function buildNormalizedAvailableCommands(
  rawCommands: unknown,
  knownCommands: Set<string>,
  sessionCwd: string
): AvailableCommand[] {
  const existing = Array.isArray(rawCommands) ? (rawCommands as AvailableCommand[]) : [];
  const normalized: AvailableCommand[] = existing.map((c) => {
    if (!c || typeof c.name !== "string" || !c.name) return c;
    const bare = c.name.startsWith("$") ? c.name.slice(1) : c.name;
    knownCommands.add(bare);
    knownCommands.add(bare.toLowerCase());
    if (!BUILTIN_SLASH_COMMANDS.has(bare.toLowerCase())) {
      const skillPath = findSkillFilePath(bare, sessionCwd);
      const baseDesc = typeof c.description === "string" ? c.description.trim() : "";
      const desc = skillPath ? (baseDesc ? `${baseDesc} (${skillPath})` : skillPath) : baseDesc;
      return { ...c, name: `$${bare}`, ...(desc ? { description: desc } : {}) };
    }
    return { ...c, name: bare };
  });
  const existingNames = new Set(
    normalized
      .map((c) => (c && typeof c.name === "string" ? c.name.toLowerCase() : ""))
      .filter(Boolean)
  );
  for (const discovered of discoverSkillsInRoots(getSkillSearchRoots(sessionCwd))) {
    const dollarName = `$${discovered.name}`;
    if (
      existingNames.has(dollarName.toLowerCase()) ||
      existingNames.has(discovered.name.toLowerCase())
    ) {
      continue;
    }
    knownCommands.add(discovered.name);
    knownCommands.add(discovered.name.toLowerCase());
    existingNames.add(dollarName.toLowerCase());
    const desc = discovered.description
      ? `${discovered.description} (${discovered.path})`
      : discovered.path;
    normalized.push({
      name: dollarName,
      description: desc,
      input: { hint: "request for this skill (optional)" },
    });
  }
  const injected: AvailableCommand[] = [];
  for (const cmd of [AG_COMMAND, USAGE_COMMAND, ...EXTRA_SLASH_COMMANDS]) {
    if (!existingNames.has(cmd.name.toLowerCase())) injected.push(cmd);
  }
  return [...injected, ...normalized];
}

export function rewriteUserMessageDollarSkills(
  segment: string,
  knownCommands: Set<string>,
  sessionCwd: string
): string {
  if (typeof segment !== "string" || !segment.includes("$")) return segment;
  const resolveSkill = (name: string) => {
    const lower = name.toLowerCase();
    if (BUILTIN_SLASH_COMMANDS.has(lower)) return { kind: "builtin" as const, name };
    const skillPath = findSkillFilePath(name, sessionCwd);
    if (skillPath || knownCommands.has(name) || knownCommands.has(lower)) {
      return { kind: "skill" as const, name, skillPath };
    }
    return null;
  };
  const leadingMatch = segment.match(/^\s*\$([a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/);
  if (leadingMatch) {
    const resolved = resolveSkill(leadingMatch[1]);
    const rest = (leadingMatch[2] || "").trim();
    if (resolved) {
      if (resolved.kind === "builtin") {
        return rest ? `/${resolved.name} ${rest}` : `/${resolved.name}`;
      }
      const pathHint = resolved.skillPath ? ` (from ${resolved.skillPath})` : "";
      return rest
        ? `Load and use the "${resolved.name}" skill${pathHint} via skill_manage (or read its SKILL.md) for this request:\n${rest}`
        : `Load and run the "${resolved.name}" skill${pathHint} via skill_manage (or read its SKILL.md) now.`;
    }
  }
  return segment.replace(
    /(^|\s)\$([a-zA-Z0-9][a-zA-Z0-9_-]*)(?=\s|$|[.,!?:;])/g,
    (match, pre: string, name: string) => {
      const resolved = resolveSkill(name);
      if (!resolved) return match;
      if (resolved.kind === "builtin") return `${pre}/${resolved.name}`;
      const pathHint = resolved.skillPath ? ` (from ${resolved.skillPath})` : "";
      return `${pre}Load and use skill "${resolved.name}"${pathHint}`;
    }
  );
}

export function rewriteDollarSkillsInText(
  text: string,
  knownCommands: Set<string>,
  sessionCwd: string
): string {
  if (typeof text !== "string" || !text.includes("$")) return text;
  const reqRe = /(<user_request>\r?\n?)([\s\S]*?)(\r?\n?<\/user_request>)/;
  const reqMatch = text.match(reqRe);
  if (reqMatch) {
    const body = reqMatch[2];
    const handoffMarker = "\nUser message:\n";
    const markerIdx = body.lastIndexOf(handoffMarker);
    let nextBody: string;
    if (markerIdx !== -1) {
      const before = body.slice(0, markerIdx + handoffMarker.length);
      const userMsg = body.slice(markerIdx + handoffMarker.length);
      nextBody = before + rewriteUserMessageDollarSkills(userMsg, knownCommands, sessionCwd);
    } else {
      nextBody = rewriteUserMessageDollarSkills(body, knownCommands, sessionCwd);
    }
    if (nextBody === body) return text;
    return text.replace(reqRe, `${reqMatch[1]}${nextBody}${reqMatch[3]}`);
  }
  return rewriteUserMessageDollarSkills(text, knownCommands, sessionCwd);
}

export function rewritePromptDollarSkills(
  msg: JsonRpcMessage,
  knownCommands: Set<string>,
  resolveSessionCwd: (sessionId?: string) => string
): JsonRpcMessage {
  if (!msg || msg.method !== "session/prompt" || !msg.params || !Array.isArray(msg.params.prompt)) {
    return msg;
  }
  const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : undefined;
  const sessionCwd = resolveSessionCwd(sessionId);
  let changed = false;
  const nextPrompt = msg.params.prompt.map((block) => {
    if (!block || typeof block !== "object") return block;
    const item = block as { type?: unknown; text?: unknown };
    if (item.type !== "text" || typeof item.text !== "string") return block;
    const nextText = rewriteDollarSkillsInText(item.text, knownCommands, sessionCwd);
    if (nextText !== item.text) {
      changed = true;
      return { ...item, text: nextText };
    }
    return block;
  });
  return changed ? { ...msg, params: { ...msg.params, prompt: nextPrompt } } : msg;
}
