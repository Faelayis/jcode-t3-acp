import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { bumpSemver } from "../scripts/bump-version.ts";
import {
  categorizeCommit,
  renderReleaseNotes,
  upsertChangelogSection,
} from "../scripts/generate-changelog.ts";

describe("release helper scripts", () => {
  it("bumpSemver handles patch, minor, major, prerelease, graduation, and none", () => {
    assert.equal(bumpSemver("0.4.1", "none"), "0.4.1");
    assert.equal(bumpSemver("0.4.1", "patch"), "0.4.2");
    assert.equal(bumpSemver("0.4.1", "minor"), "0.5.0");
    assert.equal(bumpSemver("0.4.1", "major"), "1.0.0");
    assert.equal(bumpSemver("0.4.1", "prerelease", "beta"), "0.4.2-beta.0");
    assert.equal(bumpSemver("0.4.2-beta.0", "prerelease", "beta"), "0.4.2-beta.1");
    assert.equal(bumpSemver("0.4.2-beta.1", "patch"), "0.4.2");
  });

  it("categorizeCommit handles both Conventional Commits and imperative git subjects while filtering noise", () => {
    assert.equal(categorizeCommit("Add bare CLI install/uninstall commands"), "Added");
    assert.equal(categorizeCommit("feat(acp): add per-model provider menu"), "Added");
    assert.equal(categorizeCommit("Fix agy-shim account switching"), "Fixed");
    assert.equal(categorizeCommit("fix: guard missing PATH binary"), "Fixed");
    assert.equal(categorizeCommit("Reorganize src into modular domain directories"), "Changed");
    assert.equal(categorizeCommit("refactor: split acp index"), "Changed");
    assert.equal(categorizeCommit("Document release workflow in README"), "Documentation");
    assert.equal(categorizeCommit("docs: add AGENTS.md"), "Documentation");
    assert.equal(categorizeCommit("chore(release): v0.4.2"), null);
    assert.equal(categorizeCommit("style: format code with bun fmt"), null);
    assert.equal(categorizeCommit("Bump version to 0.4.1"), null);
  });

  it("renderReleaseNotes groups entries and upsertChangelogSection updates idempotently", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jcode-t3code-changelog-"));
    try {
      const notes = renderReleaseNotes({
        version: "0.5.0",
        fromTag: "v0.4.0",
        repoSlug: "Faelayis/jcode-t3-acp",
        commits: [
          {
            sha: "1111111",
            shortSha: "1111111",
            author: "@Faelayis",
            subject: "Add install command",
          },
          {
            sha: "2222222",
            shortSha: "2222222",
            author: "@Faelayis",
            subject: "Fix Windows .cmd detection",
          },
          {
            sha: "3333333",
            shortSha: "3333333",
            author: "@Faelayis",
            subject: "chore(release): v0.5.0",
          },
        ],
      });
      assert.match(notes, /### Added/);
      assert.match(notes, /- Add install command by @Faelayis \(1111111\)/);
      assert.match(notes, /### Fixed/);
      assert.doesNotMatch(notes, /chore\(release\)/);
      assert.match(
        notes,
        /\*\*Full Changelog\*\*: https:\/\/github\.com\/Faelayis\/jcode-t3-acp\/compare\/v0\.4\.0\.\.\.v0\.5\.0/
      );

      const first = upsertChangelogSection("", "## [v0.5.0] - 2026-12-07", notes);
      assert.match(first, /^# Changelog/);
      assert.match(first, /## \[v0\.5\.0\] - 2026-12-07/);

      const second = upsertChangelogSection(first, "## [v0.5.0] - 2026-12-07", notes);
      assert.equal(second.match(/## \[v0\.5\.0\] - 2026-12-07/g)?.length, 1);

      const changelogPath = path.join(tmpDir, "CHANGELOG.md");
      fs.writeFileSync(changelogPath, second, "utf8");
      assert.equal(fs.existsSync(changelogPath), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
