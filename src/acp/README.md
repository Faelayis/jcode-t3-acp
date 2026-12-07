# `src/acp/` — ACP Proxy, Catalog, Skills, Plan & Tokens

Implements the `jcode-t3code-acp` stdio JSON-RPC proxy between T3 Code and `jcode acp`.

## Architecture

Each wrapper process spawns an isolated `jcode serve` daemon (`<tmp>/jcode-t3code-acp-*.sock`) and bridges stdin/stdout JSON-RPC traffic to `jcode acp` (set `JCODE_SHARED_DAEMON=1` to share a global daemon). Bridge state (`<tmp>/jcode-t3code-bridge-*.json`) and per-thread Antigravity account state (`<tmp>/jcode-t3code-ag-*.json`) are cleaned up on exit.

## Modules

| File         | Key Exports / Responsibilities                                                                                                                                                                                                                                                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`   | Stdio proxy entrypoint (`#!/usr/bin/env node`), `transformInbound`, `transformOutbound`, `handleLocalConfigOption`, `handleLocalSlashCommand`, broken-pipe single retry via `isAntigravityBrokenPipeError`, and `/version` handling (`jcode-t3code-acp v<ver>` + `jcode --version`).                                                                                  |
| `catalog.ts` | `loadCatalog`, `formatExposedModelName`, `buildModelReasoningMeta`; merges duplicate model slugs across providers, omits static `_meta` when `entry.providers.length > 0` so T3 probes per-model `Provider` and `Account` menus, and caches routes in `~/.jcode/acp-model-catalog-cache.json` keyed by `computeCatalogFingerprint`.                                   |
| `labels.ts`  | `extractBareModelSlug`, `normalizeMergeKey`, `parseModelSortKey`, `compareModelNames`, `extractEffortFromRawModel`, `toTitleCaseLabel`, `formatEffortLabel`, `loadT3ModelReasoningMap`, `isUnsupportedReasoningEffortError`, `isLikelyAuthErrorMessage`, `isAntigravityBrokenPipeError`.                                                                              |
| `skills.ts`  | `PROJECT_SKILL_SUBDIRS` (`.jcode/skills`, `.agents/skills`, `.claude/skills`, `.claude/commands`, `.codex/skills`, `.gemini/skills`, `.cursor/skills`, `.opencode/skills`) plus global skill paths & Skillshare; `buildNormalizedAvailableCommands`, `rewritePromptDollarSkills`, `rewriteDollarSkillsInText`, `EXTRA_SLASH_COMMANDS`, `AG_COMMAND`, `USAGE_COMMAND`. |
| `plan.ts`    | `createPlanTracker` (`maybeEmitPlanUpdate`), `extractPlanTitle`, `normalizePlanStatus`, `parseLeadingJsonArray`, `toPlanEntries`; converts todo `tool_call` / `tool_call_update` payloads into `plan_update` and `plan_removed` notifications.                                                                                                                        |
| `tokens.ts`  | `readTokensConfig`, `writeTokensConfig`, `createTokenTracker` (`recordPromptStart`, `handlePromptCompletion`, `applyToolInlineTokens`); tracks hybrid `~est tok` / `+delta tok` / `≈+share tok`, `compaction_update` (`>=35%` drop from `>=30,000`), and turn footers (`~/.jcode/tokens-config.json`).                                                                |
| `types.ts`   | Shared TypeScript interfaces for JSON-RPC messages, catalog entries, skills, plans, and token tracking.                                                                                                                                                                                                                                                               |

## Related Guides

- [Parent Source Index](../README.md)
- [Account Discovery & Switching](../accounts/README.md)
- [MCP Bridge & Agy Shim](../bridge/README.md)
- [Root Agent Guidelines](../../AGENTS.md)
