# `src/core/` — Shared Paths, Config, Model Names, Providers & SQLite

Zero-dependency foundation layer shared across commands, accounts, bridge, and the ACP proxy.

## Modules

| File             | Key Exports / Responsibilities                                                                                                                                                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paths.ts`       | Host paths (`HOME_DIR`, `LOCAL_APPDATA`, `APPDATA`, `T3_DIR`, `JCODE_DIR`), binary resolution (`JCODE_BIN`, `AGY_BIN`, `AGY_SHIM_PATH`, `resolveDefaultBin`), PATH probing (`isWindowsBatchShim`, `resolveCommandOnPath`, `resolveBunBin`, `resolvePreferredRuntime`), and `getPackageVersion`. |
| `config.ts`      | `DEFAULT_ACP_CONFIG`, `getAcpConfigPath` (`~/.jcode/acp-config.json`), `normalizeAccountSource`, `normalizeProviderIdList`, `readAcpConfig`, `writeAcpConfig`, `updateAcpConfig`, and `computeCatalogFingerprint`.                                                                              |
| `model-names.ts` | `createModelNameResolver`, `formatModelDisplayName`, `formatModelWithProviderLabel`, `getModelsDevCachePath`, `loadModelsDevCache`, `refreshModelsDevCache`, `maybeBackgroundRefreshModelsDev`, `parseModelsDevPayload`, `cleanRegistryDisplayName`, `extractTokenCasingFromNames`.             |
| `providers.ts`   | `loadJcodeProviders`, `buildProviderRegistry`, `resolveProviderId`, `getProviderShortLabel`, `getProviderMenuLabel`, `filterAndOrderProviders`, `resolveUsageTargetProvider`, `matchesUsageHeading`.                                                                                            |
| `sqlite.ts`      | `querySqliteReadonly` supporting `bun:sqlite` under Bun and built-in `node:sqlite` under Node.js `>=22.5.0`.                                                                                                                                                                                    |

## Related Guides

- [Parent Source Index](../README.md)
- [CLI Commands](../commands/README.md)
- [Root Agent Guidelines](../../AGENTS.md)
