import fs from "node:fs";
import path from "node:path";
import { T3_DIR } from "../core/paths.js";
import type { ReasoningOptionInfo, T3ReasoningSpec } from "./types.js";

export const EXCLUDED_PATTERNS = [/^tab_/, /-image$/];
export const EFFORT_SUFFIX_RE = /^(.*)-(none|off|minimal|xlow|low|medium|high|xhigh|max)$/;
export const PREFERRED_EFFORT_ORDER = [
  "medium",
  "high",
  "low",
  "xhigh",
  "max",
  "minimal",
  "xlow",
  "none",
  "off",
];
export const EFFORT_SORT_ORDER = [
  "none",
  "off",
  "minimal",
  "xlow",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const REASONING_OPTION_IDS = new Set([
  "reasoningEffort",
  "effort",
  "reasoning",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
]);

// Only shorthand aliases that cannot be derived by standard Title Case
export const LABEL_ABBREV_MAP: Record<string, string> = {
  xlow: "Extra Low",
  xhigh: "Extra High",
  med: "Medium",
};

export function extractBareModelSlug(rawModel: unknown): string {
  const str = String(rawModel || "").trim();
  if (!str) return "";
  const slashIdx = str.lastIndexOf("/");
  return slashIdx !== -1 ? str.slice(slashIdx + 1) : str;
}

export function normalizeMergeKey(bareSlug: unknown): string {
  const lower = String(bareSlug || "")
    .trim()
    .toLowerCase();
  if (!lower) return "";
  const colonIdx = lower.indexOf(":");
  const bracketIdx = lower.indexOf("[");
  let splitAt = -1;
  if (colonIdx !== -1 && bracketIdx !== -1) splitAt = Math.min(colonIdx, bracketIdx);
  else if (colonIdx !== -1) splitAt = colonIdx;
  else if (bracketIdx !== -1) splitAt = bracketIdx;
  if (splitAt === -1) return lower.replace(/\./g, "-");
  return lower.slice(0, splitAt).replace(/\./g, "-") + lower.slice(splitAt);
}

export interface ModelSortKey {
  family: string;
  major: number;
  minor: number;
  segmentCount: number;
}

export function parseModelSortKey(rawName: unknown): ModelSortKey {
  const lower = String(rawName || "").toLowerCase();
  const family = lower.match(/^([a-z]+)/)?.[1] || lower;
  const rest = lower.startsWith(family) ? lower.slice(family.length) : lower;
  const verMatch = rest.match(/(?:^|[-_a-z])(\d+)(?:[.-](\d{1,3}))?(?=$|[-_a-z[])/);
  const major = verMatch ? Number(verMatch[1]) : -1;
  const minor = verMatch && verMatch[2] !== undefined ? Number(verMatch[2]) : verMatch ? 0 : -1;
  const segmentCount = lower.split(/[-[]+/).filter(Boolean).length;

  return { family, major, minor, segmentCount };
}

export function compareModelNames(a: unknown, b: unknown): number {
  const ka = parseModelSortKey(a);
  const kb = parseModelSortKey(b);
  if (ka.family !== kb.family) return ka.family.localeCompare(kb.family);
  if (ka.major !== kb.major) return kb.major - ka.major;
  if (ka.minor !== kb.minor) return kb.minor - ka.minor;
  if (ka.segmentCount !== kb.segmentCount) return ka.segmentCount - kb.segmentCount;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

export function extractEffortFromRawModel(rawValue: unknown): string | null {
  if (typeof rawValue !== "string" || !rawValue) return null;
  let bare = rawValue.trim();
  const colonIdx = bare.indexOf(":");
  const slashIdx = bare.indexOf("/");
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    bare = bare.slice(colonIdx + 1);
  } else if (slashIdx !== -1) {
    bare = bare.slice(slashIdx + 1);
  }
  const m = bare.match(EFFORT_SUFFIX_RE);
  return m ? m[2].toLowerCase() : null;
}

export function isUnsupportedReasoningEffortError(errObj: unknown): boolean {
  const msg =
    errObj &&
    typeof errObj === "object" &&
    "message" in errObj &&
    typeof errObj.message === "string"
      ? errObj.message
      : "";
  return /reasoning[\s_-]?effort.*not support|does not support reasoning[\s_-]?effort|reasoning[\s_-]?effort.*unsupported/i.test(
    msg
  );
}

export function isLikelyAuthErrorMessage(message: unknown): boolean {
  return /\b(auth|authenticate|authentication|unauthenticated|unauthorized|sign[\s-]?in|log[\s-]?in|oauth|credential|credentials|token|401)\b/i.test(
    String(message || "")
  );
}

export function isAntigravityBrokenPipeError(errObj: unknown): boolean {
  if (!errObj) return false;
  const msg = typeof errObj === "string" ? errObj : JSON.stringify(errObj);
  return /ACP subprocess closed stdout|broken pipe|EPIPE|os error 32|os error 109|os error 232|pipe is being closed|pipe has been ended|stream closed/i.test(
    msg
  );
}

export function toTitleCaseLabel(raw: unknown): string {
  const text = String(raw || "").trim();
  if (!text) return "";
  const lower = text.toLowerCase();
  if (LABEL_ABBREV_MAP[lower]) return LABEL_ABBREV_MAP[lower];
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => {
      const lw = word.toLowerCase();
      if (LABEL_ABBREV_MAP[lw]) return LABEL_ABBREV_MAP[lw];
      if (word.length > 1 && word === word.toUpperCase()) return word;
      return lw.charAt(0).toUpperCase() + lw.slice(1);
    })
    .join(" ");
}

export function formatEffortLabel(value: unknown, fallbackName?: unknown): string {
  const key = String(value || "")
    .trim()
    .toLowerCase();
  if (LABEL_ABBREV_MAP[key]) return LABEL_ABBREV_MAP[key];
  return toTitleCaseLabel(fallbackName || value);
}

export function loadT3ModelReasoningMap(t3Dir: string = T3_DIR): Map<string, T3ReasoningSpec> {
  const map = new Map<string, T3ReasoningSpec>();
  const cachesDir = path.join(t3Dir, "caches");
  if (!fs.existsSync(cachesDir)) return map;
  for (const name of fs.readdirSync(cachesDir)) {
    if (!name.endsWith(".json") || name === "jcode.json") continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(cachesDir, name), "utf8")) as {
        models?: Array<{
          slug?: unknown;
          capabilities?: {
            optionDescriptors?: Array<{
              id?: unknown;
              type?: unknown;
              role?: unknown;
              currentValue?: unknown;
              options?: Array<{ id?: unknown; label?: unknown; isDefault?: unknown }>;
            }>;
          };
        }>;
      };
      if (!Array.isArray(data.models)) continue;
      for (const m of data.models) {
        if (!m || typeof m.slug !== "string" || !m.slug) continue;
        const slug = m.slug.toLowerCase();
        const descriptors = Array.isArray(m.capabilities?.optionDescriptors)
          ? m.capabilities.optionDescriptors
          : [];
        const rOpt = descriptors.find(
          (o) =>
            o &&
            o.type === "select" &&
            (o.role === "reasoning" || (typeof o.id === "string" && REASONING_OPTION_IDS.has(o.id)))
        );
        if (rOpt && Array.isArray(rOpt.options) && rOpt.options.length > 0) {
          const levels: ReasoningOptionInfo[] = rOpt.options
            .filter((o): o is { id: string; label?: unknown; isDefault?: unknown } =>
              Boolean(o && typeof o.id === "string" && o.id)
            )
            .map((o) => ({ value: o.id, label: formatEffortLabel(o.id, o.label) }));
          const defOpt =
            (rOpt.options.find((o) => o && o.isDefault)?.id as string | undefined) ||
            (typeof rOpt.currentValue === "string" ? rOpt.currentValue : "") ||
            levels[0]?.value ||
            "";
          if (levels.length > 0) {
            map.set(slug, { supports: true, levels, defaultValue: defOpt });
          }
        } else if (!map.has(slug)) {
          map.set(slug, { supports: false, levels: [], defaultValue: "" });
        }
      }
    } catch {}
  }
  return map;
}
