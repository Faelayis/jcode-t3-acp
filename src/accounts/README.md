# `src/accounts/` — Antigravity Account Discovery & Switching

Discovers T3 Code Antigravity profiles and native J-Code OAuth accounts, manages per-thread active account state, and provides the manual `jcode-switch-ag` CLI.

## Modules

| File           | Key Exports / Responsibilities                                                                                                                                                                                                                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`     | `discoverT3AntigravityAccounts`, `discoverNativeJcodeAntigravityAccount`, `listSelectableAntigravityAccounts`, `resolveActiveAntigravityAccount`, `findAccountChoiceValue`, `readAccountStateFile`, `writeAccountStateFile`, `getT3AcpModelOptionsCachePath`, `loadT3AntigravityCacheMeta`, `deriveAlias`, `findT3ProfileDirByHash`, `findT3HashByEmail`. |
| `switch-ag.ts` | Executable entrypoint (`#!/usr/bin/env node`) for `jcode-switch-ag`: supports `list`, `limits`, `<alias                                                                                                                                                                                                                                                   | email | number | jcode | native>`, `sync`, `--live`/`-f`, `--cache`, and `--restart`/`-r`. Uses `antigravity_oauth.switch.lock`and parallel`agy usage --json`probes inside`<profile>/usage-home`with`AGY_ACP_FORCE_FILE_STORAGE=1`. |

## Critical Invariant

Account switching is strictly **manual-only** (triggered by user selection in T3's `Account` menu, `/ag`, or `jcode-switch-ag`). `best` auto-selection returns exit code `1` to prevent automated quota-harvesting loops.

## Related Guides

- [Parent Source Index](../README.md)
- [ACP Proxy & Account Config Handling](../acp/README.md)
- [Agy Shim Integration](../bridge/README.md)
