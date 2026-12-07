# `scripts/` — Release & Changelog Utilities

Build-free TypeScript utilities executed directly with Bun during local maintenance and [release.yml](../.github/workflows/release.yml).

## Files

- [bump-version.ts](bump-version.ts) — Increments semantic versions (`patch | minor | major | prerelease | none`, optional `--preid=<name>`), updates [package.json](../package.json), and prints the resulting version to stdout. Exports pure `bumpSemver()` for testing.
- [generate-changelog.ts](generate-changelog.ts) — Parses `git log --no-merges`, groups both Conventional Commits and imperative commits (`Add`, `Fix`, `Update`, `Reorganize`, `Document`) into Keep-a-Changelog categories, resolves `@login` handles when `GITHUB_TOKEN` is set, writes GitHub Release notes (`--output=release_notes.md`), and idempotently updates [CHANGELOG.md](../CHANGELOG.md).

## Examples

```bash
# Preview release notes between v0.4.0 and HEAD
bun scripts/generate-changelog.ts --from=v0.4.0 --to=HEAD

# Bump prerelease version without editing CHANGELOG.md
bun scripts/bump-version.ts prerelease --preid=beta
```
