import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyReleaseMetadata } from "../../.gitlab/scripts/check-release-metadata";

const projectUrl = "https://gitlab.example/test/project";
const fixtureDate = "2026-06-01T12:00:00Z";

function fixture(run: (context: {
  dir: string; base: string; head: string;
  git: (...args: string[]) => string;
  edit: (path: string, transform: (text: string) => string) => void;
  amend: () => string;
}) => void, subjects = ["fix: correct a price"]) {
  const dir = mkdtempSync(join(tmpdir(), "nullsink-release-gate-test-"));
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
    for (const name of ["prepare-release.ts", "release-policy.ts"]) {
      copyFileSync(new URL(`../../.gitlab/scripts/${name}`, import.meta.url), join(dir, ".gitlab/scripts", name));
    }
    writeFileSync(join(dir, "core/package.json"), JSON.stringify({ name: "test", version: "1.0.0", scripts: { test: "bun test" } }, null, 2) + "\n");
    writeFileSync(join(dir, "core/deploy/setup.sh"), '#!/bin/bash\nRELEASE_TAG="${RELEASE_TAG:-v1.0.0}"\necho setup\n');
    chmodSync(join(dir, "core/deploy/setup.sh"), 0o755);
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## [1.0.0](https://example.test/old) (2026-05-01)\n\nPrevious release.\n");
    git("init", "-b", "main");
    git("config", "user.name", "Release gate test");
    git("config", "user.email", "release@example.test");
    git("add", ".");
    git("commit", "-m", "chore: initial");
    git("tag", "v1.0.0");
    for (const subject of subjects) git("commit", "--allow-empty", "-m", subject);
    const base = git("rev-parse", "HEAD");
    git("switch", "-c", "release/main");
    const generation = Bun.spawnSync([process.execPath, ".gitlab/scripts/prepare-release.ts"], {
      cwd: dir, env: { ...process.env, CI_PROJECT_URL: projectUrl, RELEASE_BUMP: "" }, stdout: "pipe", stderr: "pipe",
    });
    expect(generation.exitCode, generation.stderr.toString()).toBe(0);
    // Simulate a previously generated release, so validation exercises retries across UTC days.
    edit("CHANGELOG.md", (text) => text.replace(/\(\d{4}-\d{2}-\d{2}\)/, "(2026-06-01)"));
    git("add", ".");
    git("commit", "-m", "chore(main): release v1.0.1");
    const head = git("rev-parse", "HEAD");
    const amend = () => { git("add", "-A"); git("commit", "--amend", "--no-edit"); return git("rev-parse", "HEAD"); };
    run({ dir, base, head, git, edit, amend });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("generated release gate", () => {
  test("a standalone price sync produces a patch under Maintenance", () => {
    fixture(({ dir, base, head }) => {
      const notes = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
      expect(notes).toContain("### Maintenance\n\n* **pricing:** sync prices from models.dev");
      expect(notes).not.toContain("### Bug Fixes");
      expect(verifyReleaseMetadata(dir, base, head, projectUrl)).toBe("1.0.1");
    }, ["chore(pricing): sync prices from models.dev"]);
  });

  test("version bumps and price syncs stay separate from pricing fixes", () => {
    fixture(({ dir, base, head }) => {
      const notes = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
      expect(notes).toContain("### Bug Fixes\n\n* **pricing:** correct a rate");
      const maintenance = notes.split("### Maintenance\n\n")[1];
      expect(maintenance).toContain("**deps:** bump runtime");
      expect(maintenance).toContain("**pricing:** sync prices");
      expect(verifyReleaseMetadata(dir, base, head, projectUrl)).toBe("1.0.1");
    }, ["chore(deps): bump runtime", "fix(pricing): correct a rate", "chore(pricing): sync prices"]);
  });

  test("the CI entrypoint handles both new MRs and downstream bot refreshes, rejecting wrong context", () => {
    fixture(({ dir, head, git }) => {
      git("remote", "add", "origin", dir);
      const script = new URL("../../.gitlab/scripts/check-release-metadata.ts", import.meta.url).pathname;
      const check = (overrides: Record<string, string | undefined> = {}) => Bun.spawnSync([process.execPath, script], {
        cwd: dir, env: { ...process.env, CI_PIPELINE_SOURCE: "merge_request_event", CI_COMMIT_BRANCH: "",
          CI_PROJECT_ID: "123", CI_PROJECT_URL: projectUrl, CI_DEFAULT_BRANCH: "main", CI_COMMIT_SHA: head,
          CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "release/main", CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "",
          CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main", CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "123", ...overrides },
        stdout: "pipe", stderr: "pipe",
      });
      for (const overrides of [{}, { CI_PIPELINE_SOURCE: "pipeline", CI_COMMIT_BRANCH: "release/main" }]) {
        const result = check(overrides);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(result.stdout.toString()).toContain("verified generated release v1.0.1");
      }
      for (const overrides of [
        { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "other" },
        { CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "456" },
        { CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature" },
        { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "main" },
        { CI_COMMIT_SHA: "a".repeat(40) },
        { CI_DEFAULT_BRANCH: "missing" },
      ]) expect(check(overrides).exitCode).not.toBe(0);
    });
  });

  test("accepts exact generator output even when retried on another day, without changing checkout or refs", () => {
    fixture(({ dir, base, head, git }) => {
      const refs = git("show-ref");
      const worktrees = git("worktree", "list", "--porcelain");
      expect(verifyReleaseMetadata(dir, base, head, projectUrl)).toBe("1.0.1");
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
      expect(() => verifyReleaseMetadata(dir, base, amend(), projectUrl)).toThrow("differs from generator output");
    });
  });

  test("rejects application changes even on a release-named branch", () => {
    fixture(({ dir, base, amend }) => {
      writeFileSync(join(dir, "core/application.ts"), "export const changed = true;\n");
      expect(() => verifyReleaseMetadata(dir, base, amend(), projectUrl)).toThrow("unexpected changed files");
    });
  });

  test("rejects a missing base tag instead of taking the generator's idempotence shortcut", () => {
    fixture(({ dir, base, head, git }) => {
      git("tag", "-d", "v1.0.0");
      expect(() => verifyReleaseMetadata(dir, base, head, projectUrl)).toThrow("rev-parse failed");
    });
  });

  test("rejects a changed generator instead of executing it", () => {
    fixture(({ dir, base, edit, amend }) => {
      edit(".gitlab/scripts/prepare-release.ts", () => 'throw new Error("must never run");');
      expect(() => verifyReleaseMetadata(dir, base, amend(), projectUrl)).toThrow("unexpected changed files");
    });
  });

  test.each(["mode", "symlink"])("rejects a %s change to a generated file", (kind) => {
    fixture(({ dir, base, amend }) => {
      const path = join(dir, "core/deploy/setup.sh");
      if (kind === "mode") chmodSync(path, 0o644);
      else { rmSync(path); symlinkSync("../package.json", path); }
      expect(() => verifyReleaseMetadata(dir, base, amend(), projectUrl)).toThrow("file type or mode");
    });
  });

  test("rejects additional commits, a stale base, and a mismatched release subject", () => {
    fixture(({ dir, base, head, git }) => {
      git("commit", "--allow-empty", "-m", "chore: manual release edit");
      expect(() => verifyReleaseMetadata(dir, base, git("rev-parse", "HEAD"), projectUrl)).toThrow("one commit directly");
      expect(() => verifyReleaseMetadata(dir, git("rev-parse", `${base}^`), head, projectUrl)).toThrow("one commit directly");
      git("reset", "--hard", head);
      git("commit", "--amend", "-m", "chore(main): release v9.0.0");
      expect(() => verifyReleaseMetadata(dir, base, git("rev-parse", "HEAD"), projectUrl)).toThrow("commit subject");
    });
  });
});
