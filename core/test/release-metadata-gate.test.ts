import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verifyReleaseMetadata } from "../../.gitlab/scripts/check-release-metadata";

const fixtureDate = "2026-06-02T01:00:00+03:00"; // June 1 UTC

function prepare(dir: string) {
  return Bun.spawnSync([process.execPath, ".gitlab/scripts/prepare-release.ts"], {
    cwd: dir, stdout: "pipe", stderr: "pipe",
  });
}

function fixture(run: (context: {
  dir: string; base: string; head: string;
  git: (...args: string[]) => string;
  edit: (path: string, transform: (text: string) => string) => void;
  amend: () => string;
}) => void, subjects = ["fix: correct a price"]) {
  const root = mkdtempSync(join(tmpdir(), "nullsink-release-gate-test-"));
  const dir = join(root, "repo");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir,
      env: { ...process.env, GIT_AUTHOR_DATE: fixtureDate, GIT_COMMITTER_DATE: fixtureDate },
      stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const edit = (path: string, transform: (text: string) => string) =>
    writeFileSync(join(dir, path), transform(readFileSync(join(dir, path), "utf8")));
  try {
    for (const path of ["core/deploy", ".gitlab/scripts"]) mkdirSync(join(dir, path), { recursive: true });
    for (const name of ["prepare-release.ts", "release-policy.ts", "check-release-metadata.ts"]) {
      copyFileSync(new URL(`../../.gitlab/scripts/${name}`, import.meta.url), join(dir, ".gitlab/scripts", name));
    }
    writeFileSync(join(dir, "core/package.json"), JSON.stringify({ name: "test", version: "1.0.0", scripts: { test: "bun test" } }, null, 2) + "\n");
    writeFileSync(join(dir, "core/deploy/setup.sh"), '#!/bin/bash\nRELEASE_TAG="${RELEASE_TAG:-v1.0.0}"\necho setup\n');
    chmodSync(join(dir, "core/deploy/setup.sh"), 0o755);
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## [1.0.0](https://gitlab.com/c99e/nullsink/-/compare/v0.9.0...v1.0.0) (2026-05-01)\n\nPrevious release.\n");
    git("init", "-b", "main");
    git("config", "user.name", "Release gate test");
    git("config", "user.email", "release@example.test");
    git("add", ".");
    git("commit", "-m", "chore: initial");
    git("tag", "v1.0.0");
    for (const subject of subjects) git("commit", "--allow-empty", "-m", subject);
    const base = git("rev-parse", "HEAD");
    git("switch", "-c", "codex/release-main");
    const generation = prepare(dir);
    expect(generation.exitCode, generation.stderr.toString()).toBe(0);
    // Simulate a previously generated release, so validation exercises retries across UTC days.
    edit("CHANGELOG.md", (text) => text.replace(/\(\d{4}-\d{2}-\d{2}\)/, "(2026-06-01)"));
    git("add", ".");
    git("commit", "-m", "chore(main): release v1.0.1");
    const head = git("rev-parse", "HEAD");
    const amend = () => { git("add", "-A"); git("commit", "--amend", "--no-edit"); return git("rev-parse", "HEAD"); };
    run({ dir, base, head, git, edit, amend });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("generated release gate", () => {
  test("includes fixes imported through a second parent and changes only new links to GitHub", () => {
    fixture(({ dir, base, git }) => {
      git("switch", "--detach", "v1.0.0");
      const original = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
      git("commit", "--allow-empty", "-m", "docs: update README");
      git("merge", "--no-ff", "-m", "chore(ci): import GitLab", base);
      const generation = prepare(dir);
      expect(generation.exitCode, generation.stderr.toString()).toBe(0);
      expect(generation.stdout.toString().trim()).toBe("1.0.1");
      const notes = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
      expect(notes).toContain("## [1.0.1](https://github.com/nullsink/nullsink/compare/v1.0.0...v1.0.1)");
      expect(notes).toContain(`correct a price ([${base.slice(0, 7)}](https://github.com/nullsink/nullsink/commit/${base}))`);
      expect(notes.endsWith(original.slice("# Changelog\n".length))).toBe(true);
    });
  });

  test("a standalone price sync produces a patch under Maintenance", () => {
    fixture(({ dir, base, head }) => {
      const notes = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
      expect(notes).toContain("### Maintenance\n\n* **pricing:** sync prices from models.dev");
      expect(notes).not.toContain("### Bug Fixes");
      expect(verifyReleaseMetadata(dir, base, head)).toBe("1.0.1");
    }, ["chore(pricing): sync prices from models.dev"]);
  });

  test("version bumps and price syncs stay separate from pricing fixes", () => {
    fixture(({ dir, base, head }) => {
      const notes = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
      expect(notes).toContain("### Bug Fixes\n\n* **pricing:** correct a rate");
      const maintenance = notes.split("### Maintenance\n\n")[1];
      expect(maintenance).toContain("**deps:** bump runtime");
      expect(maintenance).toContain("**pricing:** sync prices");
      expect(verifyReleaseMetadata(dir, base, head)).toBe("1.0.1");
    }, ["chore(deps): bump runtime", "fix(pricing): correct a rate", "chore(pricing): sync prices"]);
  });

  test("the GitHub preflight verifies the real PR head from main and keeps normal PRs independent", () => {
    fixture(({ dir, base, head, git, edit }) => {
      const yaml = readFileSync(new URL("../../.github/workflows/checks.yml", import.meta.url), "utf8");
      type Step = { env?: { PR_HEAD?: string }; run: string };
      const workflow = Bun.YAML.parse(yaml) as { jobs: { app: { steps: Step[] } } };
      const step = workflow.jobs.app.steps.find(s => s.env?.PR_HEAD)!;
      git("update-ref", "refs/remotes/origin/main", base);
      git("switch", "--detach", base);
      git("merge", "--no-ff", "-m", "synthetic PR merge", head);
      const merge = git("rev-parse", "HEAD");
      // Neither the verifier nor the generator should execute out of the merged checkout.
      for (const name of ["check-release-metadata", "prepare-release"]) {
        edit(`.gitlab/scripts/${name}.ts`, () => 'throw new Error("untrusted checkout");');
      }
      const check = (overrides: Record<string, string | undefined> = {}) => Bun.spawnSync(["bash", "-eo", "pipefail", "-c", step.run], {
        cwd: dir, env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_WORKSPACE: dir,
          RUNNER_TEMP: dirname(dir), GITHUB_REPOSITORY: "nullsink/nullsink", GITHUB_SHA: merge,
          GITHUB_HEAD_REF: "codex/release-main", GITHUB_BASE_REF: "main", PR_REPO: "nullsink/nullsink",
          PR_TITLE: "chore(main): release v1.0.1", PR_BASE: base, PR_HEAD: head, ...overrides },
        stdout: "pipe", stderr: "pipe",
      });
      const result = check();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain("verified generated release v1.0.1");
      const ordinary = { GITHUB_HEAD_REF: "feature", PR_TITLE: "docs: describe releases" };
      const noBump = { PR_HEAD: base, PR_BASE: git("rev-parse", `${base}^`) };
      expect(check({ ...ordinary, ...noBump }).exitCode).toBe(0);
      for (const overrides of [
        { GITHUB_BASE_REF: "other" }, { PR_REPO: "fork/nullsink" }, { GITHUB_EVENT_NAME: "push" },
        { PR_TITLE: "chore(main): release v9.0.0" }, { PR_TITLE: "docs: edited title" },
        { PR_HEAD: merge }, { PR_BASE: head }, { GITHUB_SHA: head },
        { ...noBump, GITHUB_HEAD_REF: "feature" }, // reserved title
        { ...noBump, PR_TITLE: ordinary.PR_TITLE }, // reserved branch
        ordinary, // version change on an ordinary branch
      ]) expect(check(overrides).exitCode, JSON.stringify(overrides)).not.toBe(0);
      git("update-ref", "refs/remotes/origin/main", head);
      expect(check().stderr.toString()).toContain("current main");
      expect(git("rev-parse", "HEAD")).toBe(merge);
    });
  }, 15_000);

  test("accepts exact generator output even when retried on another day, without changing checkout or refs", () => {
    fixture(({ dir, base, head, git }) => {
      const refs = git("show-ref");
      const worktrees = git("worktree", "list", "--porcelain");
      expect(verifyReleaseMetadata(dir, base, head)).toBe("1.0.1");
      expect(git("show-ref")).toBe(refs);
      expect(git("worktree", "list", "--porcelain")).toBe(worktrees);
      expect(git("status", "--porcelain")).toBe("");
    });
  });

  test.each([
    ["core/package.json", (s: string) => s.replace("bun test", "echo skipped")],
    ["core/package.json", (s: string) => s.replace("1.0.1", "1.0.2")],
    ["core/deploy/setup.sh", (s: string) => s.replace("echo setup", "echo modified")],
    ["core/deploy/setup.sh", (s: string) => s.replace("v1.0.1", "v9.0.0")],
    ["CHANGELOG.md", (s: string) => s.replace("Previous release.", "Rewritten history.")],
    ["CHANGELOG.md", (s: string) => s.replace("correct a price", "unreviewed note")],
    ["CHANGELOG.md", (s: string) => s.replace("2026-06-01", "2026-06-02")],
  ] as const)("rejects content drift in %s", (path, transform) => {
    fixture(({ dir, base, edit, amend }) => {
      edit(path, transform);
      expect(() => verifyReleaseMetadata(dir, base, amend())).toThrow("differs from generator output");
    });
  });

  test("rejects application changes even on a release-named branch", () => {
    fixture(({ dir, base, amend }) => {
      writeFileSync(join(dir, "core/application.ts"), "export const changed = true;\n");
      expect(() => verifyReleaseMetadata(dir, base, amend())).toThrow("unexpected changed files");
    });
  });

  test("both preparation and verification require the current release tag on the base's history", () => {
    fixture(({ dir, base, head, git }) => {
      git("switch", "--detach", base);
      git("tag", "-f", "v1.0.0", head);
      expect(prepare(dir).exitCode).not.toBe(0);
      expect(() => verifyReleaseMetadata(dir, base, head)).toThrow("merge-base failed");
      git("tag", "-d", "v1.0.0");
      expect(prepare(dir).exitCode).not.toBe(0);
      expect(() => verifyReleaseMetadata(dir, base, head)).toThrow("rev-parse failed");
    });
  });

  test("rejects a changed generator instead of executing it", () => {
    fixture(({ dir, base, edit, amend }) => {
      edit(".gitlab/scripts/prepare-release.ts", () => 'throw new Error("must never run");');
      expect(() => verifyReleaseMetadata(dir, base, amend())).toThrow("unexpected changed files");
    });
  });

  test.each(["mode", "symlink"])("rejects a %s change to a generated file", (kind) => {
    fixture(({ dir, base, amend }) => {
      const path = join(dir, "core/deploy/setup.sh");
      if (kind === "mode") chmodSync(path, 0o644);
      else { rmSync(path); symlinkSync("../package.json", path); }
      expect(() => verifyReleaseMetadata(dir, base, amend())).toThrow("file type or mode");
    });
  });

  test("rejects additional commits, a stale base, and a mismatched release subject", () => {
    fixture(({ dir, base, head, git }) => {
      git("commit", "--allow-empty", "-m", "chore: manual release edit");
      expect(() => verifyReleaseMetadata(dir, base, git("rev-parse", "HEAD"))).toThrow("one commit directly");
      expect(() => verifyReleaseMetadata(dir, git("rev-parse", `${base}^`), head)).toThrow("one commit directly");
      git("reset", "--hard", head);
      git("commit", "--amend", "-m", "chore(main): release v9.0.0");
      expect(() => verifyReleaseMetadata(dir, base, git("rev-parse", "HEAD"))).toThrow("commit subject");
    });
  });
});
