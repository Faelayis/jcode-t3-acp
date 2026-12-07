# `src/` — Source Architecture

TypeScript 7 source code compiled into `dist/` via `tsc -p tsconfig.json`.

## Entrypoint & Module Map

```text
src/cli.ts (bin: jcode-t3code-acp)
  ├── install | setup ──► src/commands/setup.ts
  ├── uninstall       ──► src/commands/uninstall.ts
  ├── config          ──► src/commands/config.ts
  ├── doctor          ──► src/commands/doctor.ts
  ├── clear           ──► src/commands/setup.ts
  ├── update          ──► src/commands/update.ts
  ├── mcp-bridge      ──► src/bridge/mcp-bridge.ts (bin: jcode-t3code-mcp-bridge)
  ├── agy-shim        ──► src/bridge/agy-shim.ts
  ├── switch-ag       ──► src/accounts/switch-ag.ts (bin: jcode-switch-ag)
  └── (default stdio) ──► src/acp/index.ts
```

## Domain Folders

- [acp/](acp/README.md) — ACP stdio proxy between T3 Code and `jcode acp`, unified model catalog, per-model `Provider` & `Account` menus, `$skill` resolution, task plan emission, and token tracking.
- [accounts/](accounts/README.md) — T3 Antigravity profile & native J-Code OAuth discovery, per-thread state management, and `jcode-switch-ag`.
- [bridge/](bridge/README.md) — T3 Streamable HTTP MCP multiplexer, `mcpServers` parsers, and `agy-shim`.
- [commands/](commands/README.md) — CLI lifecycle commands (`install`, `setup`, `uninstall`, `postinstall`, `config`, `doctor`, `clear`, `update`).
- [core/](core/README.md) — Cross-cutting helpers (`paths`, `config`, `model-names`, `providers`, `sqlite`).

Dependency direction flows inward toward [core/](core/README.md); `core/` must never import from `acp/`, `bridge/`, or `commands/`.
