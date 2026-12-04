# jcode-t3-acp

Global CLI package that bridges **J-Code** into **T3 Code** (`acpRegistry`) with:
- Multi-provider model & reasoning effort mapping
- `$skill` discovery (project + global) and `<user_request>` rewriting
- T3 Code MCP bridge (`t3-code`) + stdio MCP server passthrough
- Antigravity account switching & 429 quota auto-failover (`/ag`, `/usage`, `/fallback`, `/tokens`)
- Inline tool token estimates & turn token footer

Works on both **Bun** (`>=1.2`) and **Node.js** (`>=22.5`, using built-in `node:sqlite`). Zero runtime dependencies.

## Install

```bash
# With Bun
bun add -g github:Faelayis/jcode-t3-acp

# With npm
npm install -g github:Faelayis/jcode-t3-acp
```

## Update

```bash
# Force reinstall latest commit from GitHub (Bun)
bun add -g --force github:Faelayis/jcode-t3-acp && jcode-t3-acp setup

# Or with npm
npm install -g --force github:Faelayis/jcode-t3-acp && jcode-t3-acp setup
```

## Setup

```bash
jcode-t3-acp setup
jcode-t3-acp doctor
```

Then refresh the **J-Code** provider in T3 Code Settings (or open a new thread).

## Binaries

- `jcode-t3-acp` — ACP wrapper (default) + `setup`, `clear`, `doctor`, `mcp-bridge`, `switch-ag`
- `jcode-t3-mcp-bridge` — Standalone T3 Code HTTP→stdio MCP bridge
- `jcode-switch-ag` — Standalone Antigravity account switcher

## Development

```bash
bun install
bun run build
bun run test:bun
```
