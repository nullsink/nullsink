#!/usr/bin/env bun
// Small, forge-local replacement for release-please. It derives one version/changelog update from the
// Conventional Commit subjects since the current version tag. CI commits the result to release/main.
import { readFileSync, writeFileSync } from "node:fs";
import {
  isChangelogCommit,
  maxBump,
  releaseBump,
  type Bump,
  type ReleaseCommit as Commit,
} from "./release-policy";

const projectUrl = process.env.CI_PROJECT_URL ?? "https://gitlab.com/c99e/nullsink";
const packagePath = "core/package.json";
const currentVersion = JSON.parse(readFileSync(packagePath, "utf8")).version as string;
const currentTag = `v${currentVersion}`;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `git ${args.join(" ")} failed`);
  return result.stdout.toString();
}

function parseVersion(version: string): [number, number, number] {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) throw new Error(`invalid package version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function nextVersion(version: string, bump: Bump): string {
  let [major, minor, patch] = parseVersion(version);
  if (bump === "major") [major, minor, patch] = [major + 1, 0, 0];
  if (bump === "minor") [minor, patch] = [minor + 1, 0];
  if (bump === "patch") patch += 1;
  return `${major}.${minor}.${patch}`;
}

function replacePackageVersion(path: string, version: string) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  value.version = version;
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// A second local invocation before commit should be a no-op, not another bump.
const changelog = readFileSync("CHANGELOG.md", "utf8");
if (changelog.startsWith(`# Changelog\n\n## [${currentVersion}]`) && git("tag", "--list", currentTag).trim() === "") {
  console.log(currentVersion);
  process.exit(0);
}

if (git("tag", "--list", currentTag).trim() !== currentTag) {
  throw new Error(`current package version ${currentVersion} has no ${currentTag} tag`);
}

const raw = git("log", "--reverse", "--format=%H%x1f%s%x1f%b%x1e", `${currentTag}..HEAD`);
const commits: Commit[] = [];
for (const record of raw.split("\x1e")) {
  const [sha, subject, body = ""] = record.trim().split("\x1f");
  if (!sha || !subject || /^chore\(main\): release(?: |$)/.test(subject)) continue;
  const match = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s+(.+)$/.exec(subject);
  if (!match) continue;
  commits.push({
    sha,
    type: match[1],
    scope: match[2] ?? "",
    description: match[4],
    body,
    breaking: Boolean(match[3]) || /(^|\n)BREAKING[ -]CHANGE:\s+/m.test(body),
  });
}

let bump = releaseBump(commits, parseVersion(currentVersion)[0]);

const forced = process.env.RELEASE_BUMP;
if (forced) {
  if (!(["patch", "minor", "major"] as string[]).includes(forced)) throw new Error(`invalid RELEASE_BUMP: ${forced}`);
  bump = maxBump(bump, forced as Bump);
}
if (bump === null) process.exit(0);

const version = nextVersion(currentVersion, bump);
const sections: Array<[string[], string]> = [
  [["feat"], "Features"],
  [["fix"], "Bug Fixes"],
  [["perf"], "Performance"],
  [["refactor"], "Refactoring"],
  [["docs"], "Documentation"],
  [["deps", "chore"], "Maintenance"],
];
const changelogCommits = commits.filter(isChangelogCommit);
const lines = [
  `## [${version}](${projectUrl}/-/compare/${currentTag}...v${version}) (${new Date().toISOString().slice(0, 10)})`,
];
for (const [types, heading] of sections) {
  const entries = changelogCommits.filter((commit) => types.includes(commit.type));
  if (entries.length === 0) continue;
  lines.push("", `### ${heading}`, "");
  for (const commit of entries) {
    const scope = commit.scope ? ` **${commit.scope}:**` : "";
    lines.push(`*${scope} ${commit.description} ([${commit.sha.slice(0, 7)}](${projectUrl}/-/commit/${commit.sha}))`);
  }
}

writeFileSync("CHANGELOG.md", changelog.replace("# Changelog\n", `# Changelog\n\n${lines.join("\n")}\n`));
replacePackageVersion("core/package.json", version);
replacePackageVersion("client/package.json", version);
const setupPath = "core/deploy/setup.sh";
const setup = readFileSync(setupPath, "utf8");
const updatedSetup = setup.replace(/RELEASE_TAG="\$\{RELEASE_TAG:-v[^}]+\}"/, `RELEASE_TAG="\${RELEASE_TAG:-v${version}}"`);
if (updatedSetup === setup) throw new Error("could not update RELEASE_TAG in core/deploy/setup.sh");
writeFileSync(setupPath, updatedSetup);
console.log(version);
