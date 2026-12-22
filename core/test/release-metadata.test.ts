import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseNotes } from "../../.gitlab/scripts/release-notes";

const scripts = fileURLToPath(new URL("../../.gitlab/scripts", import.meta.url));
const workflow = Bun.YAML.parse(readFileSync(new URL("../../.gitlab-ci.yml", import.meta.url), "utf8").split("\n---\n")[1]) as
  Record<string, { script: string[]; rules: Array<{ if: string }> }>;
const prepare = workflow["prepare-release"];
const publish = workflow["publish-release"];
const notes = '## [1.20.1](https://example.test/compare/v1.20.0...v1.20.1) (2026-09-16)\n\n### Bug Fixes\n\n* Keep `$HOME`, "quotes", and $(commands) as text';
const changelog = `# Changelog\n\n${notes}\n\n## [1.20.0](https://example.test/older)\n\n* Old change\n`;
const pipelineSha = "a".repeat(40);

describe("release metadata", () => {
  test("selects only the requested version, preserving Markdown and ignoring inline lookalikes", () => {
    expect(releaseNotes(changelog, "1.20.1")).toBe(notes);
    expect(releaseNotes(changelog, "1.20.0")).toBe("## [1.20.0](https://example.test/older)\n\n* Old change");
    expect(releaseNotes(changelog.replace("* Old change", "* Keep inline ## [1.0.0] text"), "1.20.0"))
      .toContain("* Keep inline ## [1.0.0] text");
    expect(() => releaseNotes(changelog, "1.20")).toThrow("has no 1.20 section");
    expect(() => releaseNotes(changelog, "1.20.2")).toThrow("has no 1.20.2 section");
  });

  test.each([
    ["chore(main): release", true, true],
    ["chore(main): release\n\nOld pending MR", true, true],
    ["chore(main): release v1.20.1", true, true],
    ["chore(main): release v1.20.1\n\nGenerated notes", true, true],
    ["Merge branch 'release/main' into 'main'\n\nchore(main): release v1.20.1\n\nSee merge request !123", true, true],
    ["Merge branch 'release/main' into 'main'\n\nchore(main): release\n\nSee merge request !122", true, true],
    ["fix: ordinary change", false, false],
    ["docs: discuss chore(main): release v1.20.1", false, false],
    ["chore(main): release v1.20.1 extra", false, false],
    ["chore(main): release v1.20.1-rc.1", false, false],
    ["chore(main): release v1.20", false, false],
    ["chore(main): release v01.20.1", false, false],
    ["chore(main): release notes", false, false],
    ["chore(main): release v1.20.2", true, false],
  ])("routes commit %p and checks its package version", (message, release, matchingVersion) => {
    // Exercise the expressions and shell guard taken from CI, rather than copies of their logic.
    for (const [job, operator] of [[prepare, "!~"], [publish, "=~"]] as const) {
      const rule = job.rules[0].if;
      expect(rule).toContain('$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH');
      const match = rule.match(/\$CI_COMMIT_MESSAGE ([!=]~) \/(.+)\/$/)!;
      expect(match[1]).toBe(operator);
      expect(new RegExp(match[2]).test(message)).toBe(release);
    }
    const guard = Bun.spawnSync(["bash", "-e", "-c", publish.script[1]], {
      env: { ...process.env, CI_COMMIT_MESSAGE: message, TAG: "v1.20.1" },
      stdout: "pipe", stderr: "pipe",
    });
    expect(guard.exitCode === 0).toBe(matchingVersion);
  });

  test.each([false, true])("creates or refreshes the release MR with its version and notes (existing: %p)", (existing) => {
    const dir = mkdtempSync(join(tmpdir(), "nullsink-release-metadata-"));
    try {
      mkdirSync(join(dir, ".gitlab"));
      symlinkSync(scripts, join(dir, ".gitlab/scripts"));
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(dir, "CHANGELOG.md"), changelog);
      // Stub only external Git/GitLab calls and the unchanged version calculator. Run the actual
      // CI commands, notes CLI and push helper; no repository or remote is modified by this test.
      const stub = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, JSON.stringify([tool, ...args]) + "\\n");
if (tool === "bun") {
  if (args[0].endsWith("prepare-release.ts")) {
    if (process.env.TEST_PREPARE_EMPTY !== "1") console.log("1.20.1");
    process.exit(0);
  }
  const result = Bun.spawnSync([process.execPath, ...args], { stdout: "inherit", stderr: "inherit" });
  process.exit(result.exitCode);
}
if (tool === "git" && args[0] === "diff") process.exit(1);
if (tool === "git" && args[0] === "rev-parse") { console.log(process.env.CI_COMMIT_SHA); process.exit(0); }
if (tool === "git" && args[0] === "ls-remote" && args.includes("origin")) {
  const generated = readFileSync(process.env.CALLS, "utf8").includes('"bun",".gitlab/scripts/prepare-release.ts"');
  const sha = process.env.TEST_REMOTE_ADVANCES === "1" && generated ? "b".repeat(40) : process.env.CI_COMMIT_SHA;
  console.log(sha + "\\trefs/heads/" + process.env.CI_DEFAULT_BRANCH);
  process.exit(0);
}
if (tool === "git" && args[0] === "ls-remote") process.exit(${existing ? 0 : 2});
`;
      for (const tool of ["git", "curl", "bun"]) writeFileSync(join(bin, tool), stub, { mode: 0o755 });
      const callsFile = join(dir, "calls.jsonl");
      const runPreparation = (overrides: Record<string, string> = {}) => Bun.spawnSync(["bash", "-e", "-c", prepare.script.join("\n")], {
        cwd: dir,
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: callsFile,
          CI_JOB_TOKEN: "test-token", CI_SERVER_HOST: "example.test", CI_PROJECT_PATH: "test/project",
          CI_DEFAULT_BRANCH: "main", CI_API_V4_URL: "https://example.test/api/v4", CI_PROJECT_ID: "1",
          CI_COMMIT_SHA: pipelineSha, CI_COMMIT_BRANCH: "main",
          ...overrides,
        },
        stdout: "pipe", stderr: "pipe",
      });
      const result = runPreparation();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      const baseChecks = calls.flatMap((call, index) => call[0] === "git" && call[1] === "ls-remote" && call.includes("origin") ? [index] : []);
      expect(baseChecks).toHaveLength(2);
      expect(baseChecks[0]).toBeLessThan(calls.findIndex((call) => call[0] === "bun" && call[1].endsWith("prepare-release.ts")));
      expect(baseChecks[1]).toBeGreaterThan(calls.findIndex((call) => call[0] === "bun" && call[1].endsWith("release-notes.ts")));
      expect(baseChecks[1]).toBeLessThan(calls.findIndex((call) => call[0] === "git" && call[1] === "commit"));
      expect(calls).toContainEqual(["git", "commit", "-m", "chore(main): release v1.20.1"]);
      const push = calls.find((call) => call[0] === "git" && call[1] === "push")!;
      expect(push).toContain("merge_request.title=chore(main): release v1.20.1");
      expect(push).toContain(`merge_request.description=${notes.replaceAll("\n", "\\n")}`);
      expect(push.every((arg) => !arg.includes("\n"))).toBe(true);
      const triggers = calls.filter((call) => call[0] === "curl");
      expect(triggers).toHaveLength(existing ? 1 : 0);
      if (existing) expect(triggers[0]).toContain("ref=release/main");

      // A missing section fails before committing or pushing, even inside command substitution.
      writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n");
      const beforeMissing = readFileSync(callsFile, "utf8");
      const missing = runPreparation();
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr.toString()).toContain("has no 1.20.1 section");
      const missingCalls = readFileSync(callsFile, "utf8").slice(beforeMissing.length).trim().split("\n").map((line) => JSON.parse(line) as string[]);
      expect(missingCalls.some((call) => call[0] === "git" && ["commit", "push"].includes(call[1]))).toBe(false);

      // Starting preparation with no releasable changes succeeds without touching the release branch.
      writeFileSync(callsFile, "");
      const empty = runPreparation({ TEST_PREPARE_EMPTY: "1" });
      expect(empty.exitCode, empty.stderr.toString()).toBe(0);
      expect(empty.stdout.toString()).toContain("no release-triggering commits");
      const emptyCalls = readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      expect(emptyCalls.some((call) => call[0] === "git" && ["commit", "push"].includes(call[1]))).toBe(false);

      // The second guard must stop a previously current pipeline if main advances during generation.
      writeFileSync(callsFile, "");
      writeFileSync(join(dir, "CHANGELOG.md"), changelog);
      const stale = runPreparation({ TEST_REMOTE_ADVANCES: "1" });
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stderr.toString()).toContain("default branch has changed");
      const staleCalls = readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      expect(staleCalls.some((call) => call[0] === "git" && ["commit", "push"].includes(call[1]))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
