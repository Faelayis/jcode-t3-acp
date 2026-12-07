import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type BumpType = "patch" | "minor" | "major" | "prerelease" | "none";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+)(?:\.(\d+))?)?$/;

export function bumpSemver(current: string, type: BumpType, preid = "beta"): string {
  const trimmed = current.trim().replace(/^v/i, "");
  const match = trimmed.match(SEMVER_RE);
  if (!match) {
    throw new Error(`Invalid semantic version: "${current}"`);
  }

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  const curPreLabel = match[4];
  const curPreNum = match[5] !== undefined ? Number.parseInt(match[5], 10) : 0;

  if (type === "none") return trimmed;
  if (type === "major") return `${major + 1}.0.0`;
  if (type === "minor") return `${major}.${minor + 1}.0`;
  if (type === "patch") {
    return curPreLabel ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch + 1}`;
  }

  // prerelease
  const cleanPreid = preid.trim() || "beta";
  if (curPreLabel) {
    if (curPreLabel === cleanPreid) {
      return `${major}.${minor}.${patch}-${cleanPreid}.${curPreNum + 1}`;
    }
    return `${major}.${minor}.${patch}-${cleanPreid}.0`;
  }
  return `${major}.${minor}.${patch + 1}-${cleanPreid}.0`;
}

function isValidBumpType(value: string): value is BumpType {
  return (
    value === "patch" ||
    value === "minor" ||
    value === "major" ||
    value === "prerelease" ||
    value === "none"
  );
}

function main(): void {
  const args = process.argv.slice(2);
  const rawType = (args.find((a) => !a.startsWith("-")) || "patch").trim().toLowerCase();
  if (!isValidBumpType(rawType)) {
    console.error(
      `Invalid bump type "${rawType}". Expected: patch | minor | major | prerelease | none`
    );
    process.exit(1);
  }

  let preid = "beta";
  for (const arg of args) {
    if (arg.startsWith("--preid=")) {
      preid = arg.slice("--preid=".length).trim() || "beta";
    }
  }

  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pkgPath = path.join(rootDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    version?: string;
    [k: string]: unknown;
  };
  if (typeof pkg.version !== "string") {
    throw new Error("package.json is missing a string version field");
  }

  const nextVersion = bumpSemver(pkg.version, rawType, preid);
  if (nextVersion !== pkg.version) {
    pkg.version = nextVersion;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  }

  process.stdout.write(`${nextVersion}\n`);
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  main();
}
