# `@faelayis/jcode-t3code-acp`

[![npm package](https://img.shields.io/badge/npm-%40faelayis%2Fjcode--t3code--acp-cb3837)](https://www.npmjs.com/package/@faelayis/jcode-t3code-acp)
[![CI](https://github.com/Faelayis/jcode-t3-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/Faelayis/jcode-t3-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7.0-3178c6)](tsconfig.json)

Zero-dependency ACP proxy, unified multi-provider catalog, Streamable HTTP MCP multiplexer, and manual Antigravity profile bridge connecting **J-Code (`jcode`)** to **T3 Code**.

---

## Why `@faelayis/jcode-t3code-acp`

T3 Code manages native control harnesses individually (`codex`, `claudeAgent`, `antigravity`, `opencode`, `muse`, `cursor`, `pi`). Each instance is bound to a single driver and profile.

`jcode-t3code-acp` connects J-Code's Rust harness over ACP so one T3 Code provider instance exposes all authenticated providers, merges duplicate model slugs into a clean unified picker, supports mid-thread switching across providers and Antigravity profiles, bridges T3's per-session MCP server into sub-harnesses, and synthesizes T3 UI plan, compaction, and token telemetry.

---

## Architecture

```mermaid
flowchart LR
    T3["T3 Code UI & Server"] <-->|"ACP JSON-RPC (stdio)"| ACP["jcode-t3code-acp<br/>Catalog · Skills · Plan · Tokens"]
    ACP <-->|"Isolated socket (per thread)"| JCODE["jcode serve + jcode acp<br/>Rust Agent Harness (54+ providers)"]
    T3 <-->|"Streamable HTTP + SSE"| BRIDGE["jcode-t3code-mcp-bridge<br/>t3-code + Upstream MCPs"]
    JCODE <-->|"stdio MCP"| BRIDGE
    JCODE -->|"JCODE_ANTIGRAVITY_CLI"| SHIM["agy-shim (~/.jcode/bin/agy-shim)<br/>--gemini-dir & MCP injection"]
    SHIM <-->|"ACP + injected MCP"| AGY["agy acp (Antigravity Profile)"]
```

Each wrapper instance launches a per-thread `jcode serve --socket <tmp>/jcode-t3code-acp-*.sock` daemon and cleans up temporary sockets, MCP bridge state (`<tmp>/jcode-t3code-bridge-*.json`), and account state (`<tmp>/jcode-t3code-ag-*.json`) on exit. Opt out of daemon isolation with `JCODE_SHARED_DAEMON=1`.

---

## Quick Start

### Prerequisites

- **Runtime**: [Bun](https://bun.sh/) `>=1.2` or [Node.js](https://nodejs.org/) `>=22.5.0` (uses built-in `node:sqlite`)
- **Host Tools**: T3 Code and `jcode` installed on the machine

### 1. Install Globally

**Using npm** (auto-wires T3 Code and J-Code during `postinstall` on global installs):

```bash
npm install -g @faelayis/jcode-t3code-acp
```

**Using Bun** (Bun suppresses lifecycle scripts by default — pass `--trust` or run `install` explicitly):

```bash
bun add -g --trust @faelayis/jcode-t3code-acp
# or without lifecycle scripts:
bun add -g @faelayis/jcode-t3code-acp
jcode-t3code-acp install
```

**From GitHub** (`main` or a specific branch/tag):

```bash
bun add -g --trust github:Faelayis/jcode-t3-acp
# or:
npm install -g github:Faelayis/jcode-t3-acp
```

> **Windows Executable Note (`.exe` vs `.cmd`)**
> T3 Code's `validateLocalExecutable` rejects `.cmd` and `.bat` local ACP commands on Windows because it spawns them without a shell.
>
> - **Bun global installs** (`~/.bun/bin/jcode-t3code-acp.exe`), macOS, and Linux resolve to a native executable, so `install` writes bare `"jcode-t3code-acp"` and `"jcode-t3code-mcp-bridge"` directly into T3 and J-Code configs.
> - **npm global installs on Windows** produce `.cmd` shims, so `install` automatically falls back to explicit `<runtimeBin> <dist/cli.js>` paths and warns you. Pass `--use-runtime-path` at any time to force explicit runtime paths.

### 2. Verify Setup

```bash
jcode-t3code-acp doctor
```

Restart T3 Code (or reload ACP providers) and select **J-Code** in the provider menu.

### 3. Uninstall Cleanly

```bash
# Preview changes without touching files
jcode-t3code-acp uninstall --dry-run

# Remove T3 providerInstances.jcode, t3-code MCP entry, agy-shim, and ACP caches
jcode-t3code-acp uninstall

# Also remove acp-config.json and tokens-config.json (never deletes OAuth credentials)
jcode-t3code-acp uninstall --purge
```

---

## J-Code Harness vs. T3 Code Native Control Harnesses

Choose the right harness per thread based on what your workflow needs. Both run side by side inside T3 Code without conflict.

| Capability                           | J-Code Harness (`jcode-t3code-acp`)                                                                                                                                                                                                        | T3 Code Native Control Harnesses (`codex`, `claudeAgent`, `antigravity`, `opencode`, `muse`, `cursor`, `pi`)                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| **Provider Scope**                   | Unified catalog aggregating **54+ providers** (`--provider auto`), merging duplicate slugs into normalized model names.                                                                                                                    | One vendor/driver per configured `providerInstance` (e.g. separate `codex`, `claudeAgent`, `antigravity`, `antigravity_2`). |
| **Mid-Thread Switching**             | Switch **Model**, **Provider** (`configId: "provider"`), and **Account** (`configId: "account"`) in the same thread via local config intercept + cache-safe fallback.                                                                      | Tied to the thread's driver and instance; switching Antigravity accounts requires another instance/thread.                  |
| **Antigravity Account Control**      | Manual-only switching across discovered T3 profiles (`antigravity*`) and native `jcode` OAuth (`ag-active.json`, `/ag`, `jcode-switch-ag`). `agy-shim` respawns `agy` with the selected `--gemini-dir` on switch. Zero background polling. | Fixed profile directory per `antigravity` / `antigravity_*` instance managed directly by T3.                                |
| **Live Thinking / Reasoning Stream** | **Limitation:** `jcode` ACP mode does not emit `agent_thought_chunk`, so intermediate thinking text is not streamed into the T3 UI.                                                                                                        | Native drivers that emit `agent_thought_chunk` stream live reasoning blocks directly in T3.                                 |
| **Usage & Quota Sidebar**            | T3's sidebar `Usage limits` panel only probes built-in drivers. Query J-Code / Antigravity quota via `/usage`, `/ag`, or `jcode-switch-ag limits`.                                                                                         | Native drivers surface real-time quota in T3's sidebar via `probe.usageLimits`.                                             |
| **MCP Tool Access**                  | `jcode-t3code-mcp-bridge` exposes T3's per-session Streamable HTTP/SSE tools plus host upstream HTTP/SSE/stdio MCP servers, and `agy-shim` injects them into `agy acp`.                                                                    | Direct native MCP wiring per driver without a proxy bridge process.                                                         |
| **Skills & Slash Commands**          | Discovers `$skill` directories across 8 tool ecosystems (`.jcode`, `.agents`, `.claude`, `.codex`, `.gemini`, `.cursor`, `.opencode`, Skillshare) plus local zero-token commands (`/ag`, `/usage`, `/provider`, `/tokens`, etc.).          | Uses each driver's native skill paths and slash command set.                                                                |
| **Plan, Compaction & Token UI**      | Synthesizes `plan_update`/`plan_removed` from todo calls, emits `compaction_update` on `>=35%` context drops (`>=30k` baseline), appends hybrid inline tool tokens and turn footers.                                                       | Emits driver-native plan, compaction, and usage events directly.                                                            |
| **Process Overhead**                 | Adds one Node/Bun proxy process + an isolated `jcode serve` daemon per open thread (`JCODE_SHARED_DAEMON=1` to share one daemon).                                                                                                          | Single driver process spawned directly by T3 server.                                                                        |

### When to Choose Which

- **Use J-Code Harness (`jcode-t3code-acp`) when you want:**
  - Cross-provider model flexibility (OpenAI, Anthropic, Google, DeepSeek, local/custom endpoints) in a single thread.
  - Manual multi-account Antigravity rotation via T3's `Account` selector or `/ag` without opening new threads.
  - Unified `$skill` resolution across `.claude`, `.codex`, `.agents`, `.gemini`, `.opencode`, `.cursor`, `.jcode`, and Skillshare.
  - Per-tool inline token tracking, compaction badges, and T3 MCP forwarding into `jcode` and `agy`.
- **Use T3 Code Native Control Harnesses when you want:**
  - Live thinking (`agent_thought_chunk`) streaming in the T3 UI where supported by the driver.
  - Built-in T3 sidebar `Usage limits` telemetry without running slash commands.
  - Zero ACP proxy overhead when locking a thread to a single vendor CLI.

---

## CLI Reference

Installing `@faelayis/jcode-t3code-acp` registers three binaries:

- `jcode-t3code-acp` — ACP proxy (default when run with no subcommand) and management CLI
- `jcode-t3code-mcp-bridge` — Streamable HTTP/SSE + stdio MCP multiplexer for `t3-code`
- `jcode-switch-ag` — Standalone manual Antigravity profile switcher and quota inspector

### `jcode-t3code-acp` Subcommands

| Command                | Description                                                                             | Key Flags                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jcode-t3code-acp`     | Start the ACP JSON-RPC stdio proxy (used by T3 Code).                                   | —                                                                                                                                                                    |
| `install` / `setup`    | Wire `providerInstances.jcode`, `~/.jcode/mcp.json`, and `~/.jcode/bin/agy-shim(.exe)`. | `--source=auto\|t3\|jcode`, `--models-dev`, `--no-models-dev`, `--use-runtime-path`, `--quiet`                                                                       |
| `uninstall` / `remove` | Remove T3 provider entry, `t3-code` MCP bridge, `agy-shim`, and ACP caches.             | `--purge`, `--dry-run`, `--quiet`, `--help`                                                                                                                          |
| `config`               | Manage `~/.jcode/acp-config.json` (source, provider filter/order, `models.dev` cache).  | `show\|list\|status`, `source <auto\|t3\|jcode>`, `enable <ids...>`, `disable <ids...>`, `only <ids...>`, `order <ids...>`, `models-dev <on\|off\|refresh>`, `reset` |
| `doctor`               | Inspect runtime, PATH binaries, T3 settings, `jcode`/`agy` detection, and caches.       | —                                                                                                                                                                    |
| `clear`                | Clear ACP model catalog, T3 model option, and `models.dev` caches.                      | —                                                                                                                                                                    |
| `update`               | Self-update globally via npm registry (default) or GitHub and re-run `install`.         | `--github`, `--ref=<ref>`, `--tag=<distTag>`, `--check`, `--dry-run`, `--force`, `--no-setup`, `--bun`, `--npm`                                                      |
| `mcp-bridge`           | Run T3 Code HTTP->stdio MCP bridge (also exposed as `jcode-t3code-mcp-bridge`).         | —                                                                                                                                                                    |
| `switch-ag`            | Run `jcode-switch-ag` via the main CLI.                                                 | Same as `jcode-switch-ag`                                                                                                                                            |
| `agy-shim`             | Run T3-isolated `agy` CLI shim (invoked via `JCODE_ANTIGRAVITY_CLI`).                   | —                                                                                                                                                                    |

### `jcode-switch-ag` Subcommands

```bash
jcode-switch-ag list                  # List T3 Antigravity profiles + native jcode account
jcode-switch-ag limits [--live|-f]    # Show cached or live (`agy usage --json`) quota per profile
jcode-switch-ag <alias|email|#|jcode> # Switch active Antigravity account manually
jcode-switch-ag sync                  # Rescan T3 Antigravity profiles
```

---

## In-Thread Slash Commands

Inside any T3 Code J-Code thread, the proxy registers and handles:

- **Local zero-token commands:** `/ag [target|limits|live|sync]`, `/usage [provider|all]`, `/provider [filter]`, `/tokens [detail|compact|minimal|off|reset]`, `/skills`, `/status`, `/version`, `/help`, `/clear`, `/reload`, `/doctor`, `/mcp`, `/close`
- **Forwarded J-Code commands:** `/compact`, `/memory`, `/auth`, `/swarm`

---

## Environment Variables

| Variable                                        | Effect                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `JCODE_SHARED_DAEMON=1`                         | Share one global `jcode serve` daemon instead of spawning an isolated per-thread daemon. |
| `JCODE_T3CODE_ACP_SKIP_POSTINSTALL=1`           | Skip automatic configuration during `npm install -g` / `bun add -g --trust`.             |
| `JCODE_T3CODE_ACP_FORCE_POSTINSTALL=1`          | Force `postinstall` execution even inside CI or local development checkouts.             |
| `JCODE_AG_PROFILE_HASH` / `JCODE_AG_STATE_PATH` | Override or locate the per-thread Antigravity profile state file for `agy-shim`.         |
| `JCODE_ANTIGRAVITY_CLI`                         | Points `jcode` to the installed `~/.jcode/bin/agy-shim(.exe)` wrapper.                   |
| `PRIVATE_SOCKET_PATH`                           | Isolated socket path forwarded to `jcode` (managed automatically per thread).            |
| `T3_MCP_BRIDGE_STATE_PATH`                      | Per-thread state file linking `jcode-t3code-mcp-bridge` to T3's HTTP MCP endpoint.       |
| `AG_INSTANCE_STATE_PATH`                        | Per-thread state file recording mid-thread Antigravity profile switches.                 |
| `AGY_ACP_FORCE_FILE_STORAGE=1`                  | Forces file-backed auth storage inside isolated Antigravity profile directories.         |
| `AGY_CLI_DISABLE_AUTO_UPDATE=true`              | Prevents spawned `agy` subprocesses from self-updating mid-session.                      |

---

## Repository Map

Contributor rules and invariants live in [AGENTS.md](AGENTS.md). Every subsystem documents its exports and conventions locally:

| Path                                    | Documentation                 | Scope                                                                                 |
| --------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------- |
| [AGENTS.md](AGENTS.md)                  | Coding Standards & Invariants | TypeScript 7 rules, bare-CLI/shim invariants, manual switching rules                  |
| [src/](src/README.md)                   | Source Overview               | Domain layout and entrypoint dependencies                                             |
| [src/acp/](src/acp/README.md)           | ACP Proxy & Runtime           | Unified catalog, `$skill` rewrites, plans, tokens, local slash commands               |
| [src/accounts/](src/accounts/README.md) | Antigravity Accounts          | T3/native profile discovery, quota probing, `jcode-switch-ag`                         |
| [src/bridge/](src/bridge/README.md)     | MCP & Shims                   | Streamable HTTP/SSE bridge, host MCP multiplexer, `agy-shim`                          |
| [src/commands/](src/commands/README.md) | CLI Commands                  | `setup`/`install`, `uninstall`, `postinstall`, `config`, `doctor`, `update`           |
| [src/core/](src/core/README.md)         | Core Primitives               | Cross-platform paths, config, `models.dev` resolver, provider registry, SQLite        |
| [scripts/](scripts/README.md)           | Release Automation            | Semver bumping (`bump-version.ts`) and changelog generation (`generate-changelog.ts`) |
| [tests/](tests/README.md)               | Test Suite                    | Cross-runtime tests running under both `bun test` and `node --test`                   |
| [.github/](.github/README.md)           | CI & Releases                 | `ci.yml`, `format.yml`, and automated npm + GitHub Release publishing (`release.yml`) |

---

## Development & Release Workflow

```bash
bun install
bun fmt              # Format with bunfig.toml rules
bun run check        # bun fmt --check + tsc --noEmit + tsc build + bun test + node --test
npm pack --dry-run   # Verify clean dist/-only tarball contents
```

See [CHANGELOG.md](CHANGELOG.md) and [.github/README.md](.github/README.md) for the automated tag-and-release pipeline (`v*.*.*` -> GitHub Release + npm publish with OIDC provenance).

## License

[MIT](LICENSE)
