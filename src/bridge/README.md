# `src/bridge/` — T3 MCP Multiplexer & `agy` Shim

Bridges T3 Code's per-session Streamable HTTP MCP endpoint and host MCP servers into `jcode` and downstream `agy` subprocesses.

## Modules

| File            | Key Exports / Responsibilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp-state.ts`  | `parseAcpMcpServers`, `buildT3HeadersMap`, `readBridgeStateFromPath`, `mergeHeadersCaseInsensitive`, `toHeaderEntries`, `findHeaderIgnoreCase`, `normalizeKeyValueList`.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mcp-bridge.ts` | Executable entrypoint (`#!/usr/bin/env node`) for `jcode-t3code-mcp-bridge`. Exposes `serverInfo.name: "t3-code"` over stdio, POSTs JSON-RPC to `state.endpoint` and subscribes via GET SSE (`notifications/tools/list_changed`), forwards `t3-tool-exposure` & `Authorization` headers, returns `-32001` when inactive, and multiplexes `UpstreamHttpClient`, `UpstreamSseClient`, and `UpstreamStdioClient` with `<server>__<tool>` prefixing (`META_TIMEOUT_MS=30000`, `CALL_TIMEOUT_MS=600000`, `clientInfo.name: "jcode-t3code-mcp-bridge"`).                                              |
| `agy-shim.ts`   | Executable entrypoint (`#!/usr/bin/env node`) installed at `~/.jcode/bin/agy-shim(.exe)` and wired via `JCODE_ANTIGRAVITY_CLI`. Resolves the active T3 profile via `JCODE_AG_PROFILE_HASH` -> `JCODE_AG_STATE_PATH` -> `accountSource === "jcode"` (`null`) -> `ag-active.json` -> `antigravity_oauth.json`, injects `--gemini-dir`, `--app-data-dir antigravity-acp`, `--dangerously-skip-permissions`, `AGY_ACP_FORCE_FILE_STORAGE=1`, and `AGY_CLI_DISABLE_AUTO_UPDATE=true`. In `jcode` mode, `--gemini-dir` is skipped while `session/new` and `session/load` MCP proxying remains active. |

## Related Guides

- [Parent Source Index](../README.md)
- [Account Discovery](../accounts/README.md)
- [ACP Proxy](../acp/README.md)
