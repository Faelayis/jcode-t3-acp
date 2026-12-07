# AGENTS.md — `@faelayis/jcode-t3code-acp`

Guidance for AI coding agents and contributors working in this repository.

## Overview

- **Package**: `@faelayis/jcode-t3code-acp` (MIT, ESM, zero runtime dependencies)
- **CLI binaries** (defined in [package.json](package.json)):
  - `jcode-t3code-acp` -> `dist/cli.js` (ACP stdio wrapper + management CLI)
  - `jcode-t3code-mcp-bridge` -> `dist/bridge/mcp-bridge.js` (HTTP/SSE/stdio MCP multiplexer)
  - `jcode-switch-ag` -> `dist/accounts/switch-ag.js` (manual Antigravity account switcher)
- **Runtimes**: Bun `>=1.2` (repo uses Bun `1.4.5`) and Node.js `>=22.5.0` (built-in `node:sqlite`).

## Repository Structure

| Directory       | Responsibility                                                                                                                               | Guide                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `src/acp/`      | ACP JSON-RPC stdio proxy, unified model catalog, per-model `Provider` & `Account` menus, `$skill` rewrite, `plan_update`, inline/turn tokens | [src/acp/README.md](src/acp/README.md)           |
| `src/accounts/` | T3 profile & native Antigravity account discovery, per-thread isolation, `jcode-switch-ag` CLI                                               | [src/accounts/README.md](src/accounts/README.md) |
| `src/bridge/`   | T3 Streamable HTTP MCP bridge, MCP payload parsers, `agy-shim` wrapper                                                                       | [src/bridge/README.md](src/bridge/README.md)     |
| `src/commands/` | CLI subcommands (`install`/`setup`, `uninstall`, `postinstall`, `config`, `doctor`, `clear`, `update`)                                       | [src/commands/README.md](src/commands/README.md) |
| `src/core/`     | Shared primitives (`paths`, `config`, `model-names`, `providers`, `sqlite`)                                                                  | [src/core/README.md](src/core/README.md)         |
| `scripts/`      | Release automation helpers (`bump-version.ts`, `generate-changelog.ts`)                                                                      | [scripts/README.md](scripts/README.md)           |
| `tests/`        | Bun & Node.js integration/unit tests                                                                                                         | [tests/README.md](tests/README.md)               |
| `.github/`      | CI, `bun fmt` auto-formatting, npm + GitHub Release workflows                                                                                | [.github/README.md](.github/README.md)           |

## Tooling & Code Standards

- **TypeScript 7 (`typescript@^7.0.2`)**: Strict config in [tsconfig.json](tsconfig.json) (`strict: true`, `verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`, `isolatedModules: true`, `noUnusedLocals: true`, `noUnusedParameters: true`).
  - Never use `any` or `@ts-nocheck`. Use explicit interfaces (`src/acp/types.ts`) and type narrowing.
  - Always use `import type` for type-only imports (`verbatimModuleSyntax`).
  - Use `.js` extensions on all relative TypeScript imports (`moduleResolution: "NodeNext"`).
- **Formatting (`bun fmt`)**: Rules live in [bunfig.toml](bunfig.toml). Run `bun fmt` before committing or `bun run format:check` to verify.
- **Zero runtime dependencies**: Keep `dependencies` empty in [package.json](package.json); rely only on Node built-ins (plus optional `bun:sqlite` detection under Bun).
- **Executable entrypoints**: All CLI entrypoints (`src/cli.ts`, `src/acp/index.ts`, `src/accounts/switch-ag.ts`, `src/bridge/mcp-bridge.ts`, `src/bridge/agy-shim.ts`) MUST begin with `#!/usr/bin/env node` on line 1.
- **`dist/` is gitignored**: Never force-add `dist/` to Git. The npm tarball ships freshly built `dist/` via `prepublishOnly`.

## Critical Invariants

1. **Windows T3 Code `.cmd`/`.bat` rejection**: T3 Code's `AcpRegistryCatalog` (`validateLocalExecutable`) rejects `.cmd`/`.bat` local executables on Windows. `resolveSetupCommands()` in [src/commands/setup.ts](src/commands/setup.ts) must only emit bare `"jcode-t3code-acp"` when `resolveCommandOnPath()` finds a non-batch executable (such as Bun's native `.exe` shim or a Unix binary); otherwise it must fall back to explicit `runtimeBin` + `dist/cli.js` and warn.
2. **Manual-only Antigravity switching (ToS-safe)**: Never re-introduce automatic quota polling, pre-flight account switching, or 429 retry-with-switch logic. Account selection belongs exclusively to user actions via T3's `Account` menu (`configId: "account"`), `/ag`, or `jcode-switch-ag`.
3. **Per-thread isolation**: Keep `PRIVATE_SOCKET_PATH`, `T3_MCP_BRIDGE_STATE_PATH`, and `AG_INSTANCE_STATE_PATH` scoped per wrapper instance (`JCODE_SHARED_DAEMON=1` opt-out). Always clean up temp files and child daemon trees on exit.
4. **Keep `agy-shim` active in `jcode` account mode**: In `jcode` mode, `agy-shim` skips `--gemini-dir`/`--app-data-dir` injection, but MUST continue proxying `t3-code` and extra MCP servers into `agy acp`.
5. **Safe `postinstall` guards**: `shouldRunPostinstall()` in [src/commands/postinstall.ts](src/commands/postinstall.ts) MUST skip when `src/` exists (local dev checkouts), in CI, or for non-global installs, and `runPostinstall()` must never exit non-zero on failure.
6. **Tests must remain CI-portable**: Guard tests that spawn external host binaries (`jcode`, `agy`) behind availability checks (`hasJcode`, `hasAgy`) so CI runs green without local AI CLIs installed.

## Verification & Release Workflow

Run the full verification pipeline after any code change:

```bash
bun run check
# Runs: bun fmt --check -> tsc --noEmit -> tsc -p tsconfig.json -> bun test tests -> node --test ...
```

To inspect the exact npm publish payload:

```bash
npm pack --dry-run
```

Git commits use short, capitalized imperative English subjects with no AI attribution trailers. Never push or publish unless explicitly instructed.
