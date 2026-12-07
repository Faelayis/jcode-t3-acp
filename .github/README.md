# `.github/` — CI, Formatting, and Automated Releases

GitHub Actions workflows automating verification, code formatting, npm deployment, and GitHub Releases.

## Workflows

| File                                           | Trigger                              | Purpose                                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [workflows/ci.yml](workflows/ci.yml)           | Push to `main`, PRs, manual          | Checks `bun fmt --check`, TypeScript 7 typecheck, build, Bun & Node 24 test suites, and `npm pack --dry-run` payload                                                                                |
| [workflows/format.yml](workflows/format.yml)   | Push to `main`, PRs, manual          | Runs `bun fmt` and auto-commits style updates via `stefanzweifel/git-auto-commit-action@v7` (skips bot commits and fork PRs)                                                                        |
| [workflows/release.yml](workflows/release.yml) | Manual dispatch or `v*.*.*` tag push | Runs full `bun run check`, bumps version, updates [CHANGELOG.md](../CHANGELOG.md), builds clean `.tgz` tarball, creates git tag + GitHub Release, and publishes `@faelayis/jcode-t3code-acp` to npm |

## npm Publishing Setup (`release.yml`)

`release.yml` supports **npm Trusted Publishing (OIDC)** with `--provenance` by default (zero long-lived secrets) and falls back automatically if `secrets.NPM_TOKEN` is configured.

### Option A: Trusted Publishing (Recommended)

1. Publish an initial version (or configure pending publisher on npmjs.com if supported for `@faelayis/jcode-t3code-acp`).
2. On npmjs.com, open `@faelayis/jcode-t3code-acp` -> **Settings** -> **Trusted Publisher** -> **GitHub Actions**:
   - **Organization or user**: `Faelayis`
   - **Repository**: current GitHub repository name (e.g. `jcode-t3-acp`)
   - **Workflow filename**: `release.yml`
3. Trigger `Release` from GitHub Actions (`workflow_dispatch`) or push a `vX.Y.Z` tag.

### Option B: Classic / Granular Token Fallback

Add a repository secret named `NPM_TOKEN` with publish access to `@faelayis/jcode-t3code-acp`. `release.yml` automatically uses `NODE_AUTH_TOKEN` when `secrets.NPM_TOKEN` is present.
