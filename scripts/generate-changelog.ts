import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ChangelogCategory = "Added" | "Changed" | "Fixed" | "Documentation" | "Maintenance";

export interface CommitItem {
  sha: string;
  shortSha: string;
  author: string;
  subject: string;
}

const CATEGORY_ORDER: ChangelogCategory[] = [
  "Added",
  "Changed",
  "Fixed",
  "Documentation",
  "Maintenance",
];

export function categorizeCommit(subject: string): ChangelogCategory | null {
  const trimmed = subject.trim();
  if (!trimmed) return null;

  if (
    /^chore\(release\):/i.test(trimmed) ||
    /^release\s+v?\d/i.test(trimmed) ||
    /^bump version\b/i.test(trimmed) ||
    /^style:\s*format code/i.test(trimmed) ||
    /^merge\s/i.test(trimmed)
  ) {
    return null;
  }

  if (
    /^docs(?:\([^)]*\))?:/i.test(trimmed) ||
    /^(?:document|update readme|add .*readme)\b/i.test(trimmed)
  ) {
    return "Documentation";
  }

  if (
    /^fix(?:\([^)]*\))?:/i.test(trimmed) ||
    /^(?:fix|handle|guard|prevent|resolve|correct)\b/i.test(trimmed)
  ) {
    return "Fixed";
  }

  if (
    /^feat(?:\([^)]*\))?:/i.test(trimmed) ||
    /^(?:add|introduce|implement|support|create|initial)\b/i.test(trimmed)
  ) {
    return "Added";
  }

  if (
    /^(?:refactor|perf)(?:\([^)]*\))?:/i.test(trimmed) ||
    /^(?:update|improve|upgrade|reorganize|migrate|shorten|expand|format|remove|prefer|include|show)\b/i.test(
      trimmed
    )
  ) {
    return "Changed";
  }

  return "Maintenance";
}

export function renderReleaseNotes(params: {
  version?: string;
  fromTag?: string | null;
  toRef?: string;
  commits: CommitItem[];
  repoSlug?: string;
}): string {
  const grouped = new Map<ChangelogCategory, CommitItem[]>();
  for (const cat of CATEGORY_ORDER) grouped.set(cat, []);

  for (const commit of params.commits) {
    const cat = categorizeCommit(commit.subject);
    if (!cat) continue;
    grouped.get(cat)!.push(commit);
  }

  const lines: string[] = [];
  for (const cat of CATEGORY_ORDER) {
    const items = grouped.get(cat) || [];
    if (items.length === 0) continue;
    lines.push(`### ${cat}`, "");
    for (const item of items) {
      lines.push(`- ${item.subject} by ${item.author} (${item.shortSha})`);
    }
    lines.push("");
  }

  if (lines.length === 0) {
    lines.push("- Maintenance and dependency updates.", "");
  }

  if (params.fromTag && params.repoSlug) {
    const targetRef = params.version
      ? params.version.startsWith("v")
        ? params.version
        : `v${params.version}`
      : params.toRef || "HEAD";
    lines.push(
      `**Full Changelog**: https://github.com/${params.repoSlug}/compare/${params.fromTag}...${targetRef}`
    );
  }

  return lines.join("\n").trim() + "\n";
}

export function upsertChangelogSection(
  existingContent: string,
  headingLine: string,
  body: string
): string {
  const cleanBody = body.trim();
  const sectionText = `${headingLine}\n\n${cleanBody}\n`;

  const base = existingContent.trim()
    ? existingContent
    : "# Changelog\n\nAll notable changes to this project are documented in this file.\n";

  const lines = base.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line.trim() === headingLine.trim());
  if (startIdx !== -1) {
    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i])) {
        endIdx = i;
        break;
      }
    }
    const before = lines.slice(0, startIdx).join("\n").trimEnd();
    const after = lines.slice(endIdx).join("\n").trimStart();
    const parts = [before, sectionText.trimEnd(), after].filter((part) => part.length > 0);
    return parts.join("\n\n") + "\n";
  }

  const firstSectionIdx = base.search(/^##\s+/m);
  if (firstSectionIdx !== -1) {
    const before = base.slice(0, firstSectionIdx).trimEnd();
    const after = base.slice(firstSectionIdx).trimStart();
    return `${before}\n\n${sectionText}\n${after}`.trimEnd() + "\n";
  }

  return `${base.trimEnd()}\n\n${sectionText}`;
}

export function detectRepoSlug(cwd: string): string {
  if (process.env.GITHUB_REPOSITORY?.trim()) {
    return process.env.GITHUB_REPOSITORY.trim();
  }
  try {
    const remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = remoteUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    if (match) return match[1];
  } catch {}
  return "Faelayis/jcode-t3-acp";
}

function readGitCommits(cwd: string, range: string): CommitItem[] {
  try {
    const out = execFileSync(
      "git",
      ["log", range, "--no-merges", "--format=%H%x09%h%x09%an%x09%s"],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).trim();
    if (!out) return [];
    const items: CommitItem[] = [];
    for (const line of out.split(/\r?\n/)) {
      const [sha, shortSha, author, subject] = line.split("\t");
      if (!sha || !shortSha || !subject) continue;
      items.push({ sha, shortSha, author: author || "unknown", subject });
    }
    return items;
  } catch {
    return [];
  }
}

async function resolveGithubAuthors(
  commits: CommitItem[],
  repoSlug: string
): Promise<CommitItem[]> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token || !repoSlug) return commits;

  const loginByAuthor = new Map<string, string>();
  const resolved: CommitItem[] = [];

  for (const commit of commits) {
    const cached = loginByAuthor.get(commit.author);
    if (cached) {
      resolved.push({ ...commit, author: cached });
      continue;
    }
    try {
      const res = await fetch(`https://api.github.com/repos/${repoSlug}/commits/${commit.sha}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "jcode-t3code-acp-changelog",
        },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const data = (await res.json()) as { author?: { login?: string } | null };
        if (data.author?.login) {
          const handle = `@${data.author.login}`;
          loginByAuthor.set(commit.author, handle);
          resolved.push({ ...commit, author: handle });
          continue;
        }
      }
    } catch {}
    resolved.push(commit);
  }
  return resolved;
}

function findPreviousTag(cwd: string, toRef: string, excludeTag?: string): string | null {
  try {
    const out = execFileSync("git", ["tag", "--sort=-v:refname", "--merged", toRef], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    for (const tag of out.split(/\r?\n/)) {
      const trimmed = tag.trim();
      if (!trimmed) continue;
      if (excludeTag && trimmed === excludeTag) continue;
      return trimmed;
    }
  } catch {}
  return null;
}

async function main(): Promise<void> {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);

  let version = "";
  let fromTag: string | null | undefined;
  let toRef = "HEAD";
  let outputPath = "";
  let changelogPath = "";
  let repoSlug = "";
  let releaseDate = new Date().toISOString().slice(0, 10);

  for (const arg of args) {
    if (arg.startsWith("--version=")) version = arg.slice("--version=".length).trim();
    else if (arg.startsWith("--from=")) fromTag = arg.slice("--from=".length).trim() || null;
    else if (arg.startsWith("--to=")) toRef = arg.slice("--to=".length).trim() || "HEAD";
    else if (arg.startsWith("--output=")) outputPath = arg.slice("--output=".length).trim();
    else if (arg.startsWith("--changelog="))
      changelogPath = arg.slice("--changelog=".length).trim();
    else if (arg.startsWith("--repo=")) repoSlug = arg.slice("--repo=".length).trim();
    else if (arg.startsWith("--date="))
      releaseDate = arg.slice("--date=".length).trim() || releaseDate;
  }

  if (!repoSlug) repoSlug = detectRepoSlug(rootDir);

  const normalizedTag = version ? (version.startsWith("v") ? version : `v${version}`) : undefined;
  if (fromTag === undefined) {
    fromTag = findPreviousTag(rootDir, toRef, normalizedTag);
  }

  const range = fromTag ? `${fromTag}..${toRef}` : toRef;
  const rawCommits = readGitCommits(rootDir, range);
  const commits = await resolveGithubAuthors(rawCommits, repoSlug);

  const notes = renderReleaseNotes({
    version: version || undefined,
    fromTag,
    toRef,
    commits,
    repoSlug,
  });

  if (outputPath) {
    const absOut = path.resolve(rootDir, outputPath);
    fs.writeFileSync(absOut, notes, "utf8");
  }

  if (changelogPath) {
    const absChangelog = path.resolve(rootDir, changelogPath);
    const existing = fs.existsSync(absChangelog) ? fs.readFileSync(absChangelog, "utf8") : "";
    const heading = normalizedTag ? `## [${normalizedTag}] - ${releaseDate}` : "## [Unreleased]";
    const updated = upsertChangelogSection(existing, heading, notes);
    fs.writeFileSync(absChangelog, updated, "utf8");
  }

  if (!outputPath && !changelogPath) {
    process.stdout.write(notes);
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  void main();
}
