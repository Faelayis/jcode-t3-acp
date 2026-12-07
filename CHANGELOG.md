# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- Add bare CLI install/uninstall, postinstall hook, and scoped npm update by Fae (e60d39a)
- Add unified model catalog with per-model Provider menu by Fae (b00ae10)
- Add tests and docs for Account menu, naming, and provider config by Fae (155b556)
- Add T3 Account menu, universal naming, and remove auto-switching by Fae (df46d87)
- Add config, accounts, model naming, and provider registry modules by Fae (a38a29a)
- Add update subcommand to bypass Bun GitHub cache by Fae (f487fb7)

### Changed

- Reorganize src into modular domain directories with TS7 strict build by Fae (5faf129)
- Show combined wrapper and jcode version in ACP and /version by Fae (37e2ff6)

### Fixed

- Handle variant and unsupported reasoning_effort in ACP by Fae (97c9c89)

### Documentation

- Update README for v0.4.0 features and commands by Fae (582fe69)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.4.0...HEAD

## [v0.4.0] - 2026-12-07

### Added

- Support full T3 Code MCP bridge, headers, and agy-shim injection by Fae (2db6352)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.3.1...v0.4.0

## [v0.3.1] - 2026-12-07

### Fixed

- Fix agy-shim account switching and JCODE_ANTIGRAVITY_CLI propagation by Fae (1deb29f)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.3.0...v0.3.1

## [v0.3.0] - 2026-12-07

### Added

- Add agy-shim for jcode 1.4.0 multi-account Antigravity by Fae (e8dd755)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.2.2...v0.3.0

## [v0.2.2] - 2026-12-05

### Changed

- Shorten provider labels in model display names by Fae (899d39d)
- Remove hardcoded model and provider rules by Fae (44f1b7b)
- Format model display names algorithmically by Fae (3e0848b)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.2.1...v0.2.2

## [v0.2.1] - 2026-12-05

### Added

- Add /clear cache command and zero-hardcode model sort by Fae (7d253cf)

### Documentation

- Document force update command and clear subcommand in README by Fae (165915c)

### Maintenance

- Sort catalog models by family, version, and tier by Fae (5e9d07d)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.2.0...v0.2.1

## [v0.2.0] - 2026-12-05

### Changed

- Expand ACP skills and command support by Fae (1fd2272)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.1.2...v0.2.0

## [v0.1.2] - 2026-12-04

### Changed

- Prefer Bun runtime in setup when available by Fae (0089015)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.1.1...v0.1.2

## [v0.1.1] - 2026-12-04

### Changed

- Include prebuilt dist for zero-build global install by Fae (613b54b)

**Full Changelog**: https://github.com/Faelayis/jcode-t3-acp/compare/v0.1.0...v0.1.1

## [v0.1.0] - 2026-12-04

### Added

- Initial jcode-t3-acp TypeScript CLI package by Fae (a23000a)
