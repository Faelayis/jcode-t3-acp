# jcode-t3-acp

Global CLI package that bridges **J-Code** into **T3 Code** (`acpRegistry`).

- **Models & effort**: dynamic multi-provider catalog with algorithmic sorting, short provider labels, and `reasoning_effort` mapping
- **Skills & commands**: project + global `$skill` discovery (`.jcode`, `.agents`, `.claude`, `.codex`, `.gemini`, `.cursor`, `.opencode`, and Skillshare), `<user_request>` rewriting, and local 0-token slash commands
- **MCP bridge**: full T3 Code Streamable HTTP/SSE MCP bridge (`t3-code`) with header forwarding, per-thread daemon isolation, and HTTP/SSE/stdio server multiplexing
- **Antigravity multi-account**: account switching (`jcode-switch-ag`), live quota checks, 429 auto-failover, cross-provider `/fallback`, and `agy-shim` (`JCODE_ANTIGRAVITY_CLI`) for `jcode >= 1.4.0`
- **T3 UI support**: Tasks panel (`plan_update`), context compaction divider, inline tool token estimates, turn token footer, and combined wrapper + `jcode` version reporting

Runs on **Bun** (`>=1.2`) and **Node.js** (`>=22.5`, using built-in `node:sqlite`) with zero runtime dependencies.

## Install

```bash
# With Bun (recommended; also compiles agy-shim.exe on Windows)
bun add -g github:Faelayis/jcode-t3-acp

# With npm
npm install -g github:Faelayis/jcode-t3-acp
```

## Setup

```bash
jcode-t3-acp setup
jcode-t3-acp doctor
```

`setup` wires `providerInstances.jcode` in `~/.t3/userdata/settings.json`, registers `t3-code` in `~/.jcode/mcp.json`, installs `~/.jcode/bin/agy-shim` (or `agy-shim.exe` on Windows when Bun is available), and clears cached model catalogs. Refresh **J-Code** in T3 Code Settings (or open a new thread) afterward.

## Update

```bash
jcode-t3-acp update
```

Resolves the latest `main` commit SHA directly from GitHub, removes cached `jcode-t3-acp` snapshots from Bun's cache without clearing unrelated packages, reinstalls that exact commit with `--no-cache --force`, and re-runs `setup` (supports `--check`, `--force`, `--no-setup`, `--bun`, `--npm`, `--ref=<ref>`).

Manual fallback:

```bash
# Bun (run `bun pm cache rm` first if Bun still serves a stale snapshot)
bun remove -g jcode-t3-acp && bun add -g --no-cache --force github:Faelayis/jcode-t3-acp#main && jcode-t3-acp setup

# npm
npm install -g --force github:Faelayis/jcode-t3-acp && jcode-t3-acp setup
```

## Binaries & Subcommands

- `jcode-t3-acp` — ACP wrapper over stdio (default)
  - `setup` — wire T3 settings, `~/.jcode/mcp.json`, `agy-shim`, and clear model caches
  - `update` — pull latest commit from GitHub bypassing Bun cache and re-run `setup`
  - `clear` — clear `~/.jcode/acp-model-catalog-cache.json` and `~/.t3/caches/jcode.json`
  - `doctor` — check runtime, `jcode`, `agy`, `agy-shim`, and config paths
  - `mcp-bridge` — run the T3 Code HTTP→stdio MCP bridge
  - `switch-ag` — run the Antigravity account switcher
  - `agy-shim` — run the T3-isolated `agy` CLI shim
  - `--version` — print package version
- `jcode-t3-mcp-bridge` — standalone T3 Code HTTP→stdio MCP bridge
- `jcode-switch-ag` — standalone Antigravity account switcher (`list`, `limits`, `<alias|email|number>`, `sync`, `best`)

## Slash Commands in T3 Code

- **Session & catalog (0 tokens)**: `/status`, `/help`, `/skills`, `/reload`, `/clear`, `/provider`, `/version`, `/tokens`, `/close`
- **Antigravity & quotas (0 tokens)**: `/ag`, `/usage`, `/fallback`
- **Diagnostics (0 tokens)**: `/auth`, `/doctor`, `/mcp`
- **Agent commands**: `/swarm`, `/compact`, `/memory` (plus `jcode` built-ins `/model`, `/models`, `/effort`)

## Environment Variables

- `JCODE_BIN`, `AGY_BIN`, `BUN_BIN` — override binary paths
- `JCODE_HOME`, `T3_HOME` — override `~/.jcode` and `~/.t3`
- `JCODE_ANTIGRAVITY_CLI` — override the `agy` CLI path (defaults to `~/.jcode/bin/agy-shim` when installed)
- `JCODE_AG_PROFILE_HASH` — pin a specific T3 Antigravity profile hash in `agy-shim`
- `JCODE_SHARED_DAEMON=1` — opt out of per-thread isolated `jcode` daemons
- `JCODE_CATALOG_CACHE_TTL_MS` — model catalog cache TTL in ms (default `600000`)
- `MCP_BRIDGE_META_TIMEOUT_MS`, `MCP_BRIDGE_CALL_TIMEOUT_MS` — MCP bridge timeouts in ms (defaults `30000` / `600000`)

## Development

```bash
bun install
bun run build
bun run typecheck
bun run test:bun
# or with Node.js >=22.5
npm test
```
