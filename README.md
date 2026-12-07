# jcode-t3-acp

Global CLI package that bridges **J-Code** into **T3 Code** (`acpRegistry`).

- **Unified models & per-model `Provider` menu**: deduplicates models across providers into clean universal names (no `(AG)`/`(OAI)`/`(OC Go)` suffix) and exposes a native T3 Code `Provider` selector (`category: "model_config"`) per model
- **Native T3 `Account` selector**: per-model `Account` submenu (`category: "model_config"`) inside T3 Code's model options popover for Antigravity models, supporting per-thread account isolation across T3 profiles and native J-Code/`agy` auth (`auto` | `t3` | `jcode`) — manual switching only (no ToS-risky auto-failover)
- **Universal Model Naming**: 3-layer display formatter (`Local caches → models.dev/models.json (24h compact cache) → Dynamic Token Casing`) producing canonical names like `GLM-5.4`, `DeepSeek V4 Pro`, `GPT-6 Luna`, `MiniMax-M4`, `MiMo-V2.6-Pro`, `Qwen3.8 Flash`, and `Kimi K3.1 Pro` without hardcoded model tables
- **All J-Code Providers**: dynamic provider registry (`jcode provider list --json`) supporting 54+ providers, multi-slash & colon model IDs (`z-ai/glm-5.4`, `qwen3:32b`), provider filtering/ordering, and dynamic `/usage`
- **Skills & commands**: project + global `$skill` discovery (`.jcode`, `.agents`, `.claude`, `.codex`, `.gemini`, `.cursor`, `.opencode`, and Skillshare), `<user_request>` rewriting, and local 0-token slash commands
- **MCP bridge**: full T3 Code Streamable HTTP/SSE MCP bridge (`t3-code`) with header forwarding, per-thread daemon isolation, and HTTP/SSE/stdio server multiplexing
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
jcode-t3-acp setup [--source=auto|t3|jcode] [--no-models-dev]
jcode-t3-acp doctor
```

`setup` wires `providerInstances.jcode` in `~/.t3/userdata/settings.json`, registers `t3-code` in `~/.jcode/mcp.json`, installs `~/.jcode/bin/agy-shim` (or `agy-shim.exe` on Windows when Bun is available), primes the compact `models.dev` name cache, and clears cached model/account option catalogs. Refresh **J-Code** in T3 Code Settings (or open a new thread) afterward.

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
  - `config` — inspect or change `~/.jcode/acp-config.json` (`show`, `source <auto|t3|jcode>`, `enable <id>`, `disable <id>`, `only <ids>`, `order <ids>`, `models-dev <on|off|refresh>`, `reset`)
  - `update` — pull latest commit from GitHub bypassing Bun cache and re-run `setup`
  - `clear` — clear `~/.jcode/acp-model-catalog-cache.json`, `~/.jcode/models-dev-names-cache.json`, `~/.t3/caches/jcode.json`, and T3 learned `acp-model-options-*.json`
  - `doctor` — check runtime, `jcode`, `agy`, `agy-shim`, account source, `models.dev` cache, and config paths
  - `mcp-bridge` — run the T3 Code HTTP→stdio MCP bridge
  - `switch-ag` — run the manual Antigravity account switcher
  - `agy-shim` — run the `agy` CLI shim (T3 profile isolation + MCP proxy)
  - `--version` — print package version
- `jcode-t3-mcp-bridge` — standalone T3 Code HTTP→stdio MCP bridge
- `jcode-switch-ag` — standalone manual Antigravity account switcher (`list`, `limits`, `<alias|email|number>`, `jcode`, `sync`)

## Slash Commands in T3 Code

- **Session & catalog (0 tokens)**: `/status`, `/help`, `/skills`, `/reload`, `/clear`, `/provider`, `/version`, `/tokens`, `/close`
- **Antigravity & quotas (0 tokens)**: `/ag`, `/usage`
- **Diagnostics (0 tokens)**: `/auth`, `/doctor`, `/mcp`
- **Agent commands**: `/swarm`, `/compact`, `/memory` (plus `jcode` built-ins `/model`, `/models`, `/effort`)

## Environment Variables

- `JCODE_BIN`, `AGY_BIN`, `BUN_BIN` — override binary paths
- `JCODE_HOME`, `T3_HOME` — override `~/.jcode` and `~/.t3`
- `JCODE_ACCOUNT_SOURCE` — override account source (`auto` | `t3` | `jcode`)
- `JCODE_AG_STATE_PATH` — override per-session active Antigravity account state file
- `JCODE_ANTIGRAVITY_CLI` — override the `agy` CLI path (defaults to `~/.jcode/bin/agy-shim` when installed)
- `JCODE_AG_PROFILE_HASH` — pin a specific T3 Antigravity profile hash in `agy-shim`
- `JCODE_MODELS_DEV_OFFLINE=1` — disable fetching `https://models.dev/models.json`
- `JCODE_MODELS_DEV_URL` — override the `models.dev` registry URL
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
