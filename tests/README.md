# `tests/` — Integration & Unit Test Suites

Tests are written in TypeScript using `node:test` + `node:assert/strict` so every suite runs natively under **both** Bun (`bun test tests`) and Node.js `>=22.5` (`npm test`).

## Test Files

- [smoke.test.ts](smoke.test.ts) — End-to-end ACP protocol tests (catalog deduplication, per-model `Provider` and `Account` menus, per-thread account isolation, 429 no-auto-switch behavior, MCP bridge HTTP/SSE/stdio multiplexing, `agy-shim`, 3-layer `model-names`, dynamic `providers`, and GitHub `--check` updates).
- [setup-and-update.test.ts](setup-and-update.test.ts) — CLI lifecycle tests (`install`/`setup` bare PATH wiring vs `--use-runtime-path` and Windows `.cmd` rejection guard, `uninstall` / `--purge` / `--dry-run`, `postinstall` guards, and npm registry update checks).
- [scripts.test.ts](scripts.test.ts) — Unit tests for `bumpSemver`, `categorizeCommit`, `renderReleaseNotes`, and idempotent [CHANGELOG.md](../CHANGELOG.md) updates.

## CI Portability

Tests that require locally installed external binaries (`jcode`, `agy`) detect availability (`hasJcode`, `hasAgy`) and skip cleanly when absent, ensuring GitHub Actions CI passes while local runs exercise live host binaries.

```bash
bun run test:bun   # Bun test runner
npm test           # Node.js native test runner
```
