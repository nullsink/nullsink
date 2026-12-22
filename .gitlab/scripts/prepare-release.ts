#!/usr/bin/env bun
// Generate one release commit's files locally from a full checkout of protected main.
import { readFileSync, writeFileSync } from "node:fs";
import {
  isChangelogCommit,
  releaseBump,
  type Bump,
  type ReleaseCommit as Commit,
} from "./release-policy";

const projectUrl = "https://github.com/nullsink/nullsink";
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

const changelog = readFileSync("CHANGELOG.md", "utf8");
const [major] = parseVersion(currentVersion);
if (git("rev-parse", "--is-shallow-repository").trim() !== "false") throw new Error("release preparation requires full history");
const tag = `refs/tags/${currentTag}`;
git("merge-base", "--is-ancestor", tag, "HEAD");
// The imported GitLab history is a second parent. Include all commits since the tag.
const raw = git("log", "--reverse", "--format=%H%x1f%s%x1f%b%x1e", `${tag}..HEAD`);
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

const bump = releaseBump(commits, major);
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
  `## [${version}](${projectUrl}/compare/${currentTag}...v${version}) (${new Date().toISOString().slice(0, 10)})`,
];
for (const [types, heading] of sections) {
  const entries = changelogCommits.filter((commit) => types.includes(commit.type));
  if (entries.length === 0) continue;
  lines.push("", `### ${heading}`, "");
  for (const commit of entries) {
    const scope = commit.scope ? ` **${commit.scope}:**` : "";
    lines.push(`*${scope} ${commit.description} ([${commit.sha.slice(0, 7)}](${projectUrl}/commit/${commit.sha}))`);
  }
}

writeFileSync("CHANGELOG.md", changelog.replace("# Changelog\n", () => `# Changelog\n\n${lines.join("\n")}\n`));
replacePackageVersion("core/package.json", version);
const setupPath = "core/deploy/setup.sh";
const setup = readFileSync(setupPath, "utf8");
const updatedSetup = setup.replace(/RELEASE_TAG="\$\{RELEASE_TAG:-v[^}]+\}"/, `RELEASE_TAG="\${RELEASE_TAG:-v${version}}"`);
if (updatedSetup === setup) throw new Error("could not update RELEASE_TAG in core/deploy/setup.sh");
writeFileSync(setupPath, updatedSetup);
console.log(version);
