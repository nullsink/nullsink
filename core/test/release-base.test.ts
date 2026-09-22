import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("../../.gitlab/scripts/check-release-base.sh", import.meta.url));

function withRepository(run: (fixture: {
  dir: string;
  sha: string;
  git: (...args: string[]) => string;
  check: (overrides?: Record<string, string>) => { exitCode: number; stderr: Buffer };
}) => void) {
  const dir = mkdtempSync(join(tmpdir(), "nullsink-release-base-"));
  const work = join(dir, "work");
  mkdirSync(work);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: work, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--bare", join(dir, "remote.git"));
    git("init", "-b", "main");
    git("config", "user.name", "Release test");
    git("config", "user.email", "release@example.test");
    git("commit", "--allow-empty", "-m", "fix: first change");
    git("remote", "add", "origin", join(dir, "remote.git"));
    git("push", "origin", "main");
    const sha = git("rev-parse", "HEAD");
    const check = (overrides: Record<string, string> = {}) => Bun.spawnSync(["bash", guard], {
      cwd: work,
      env: { ...process.env, CI_COMMIT_SHA: sha, CI_COMMIT_BRANCH: "main", CI_DEFAULT_BRANCH: "main", ...overrides },
      stdout: "pipe", stderr: "pipe",
    });
    run({ dir, sha, git, check });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("manual release preparation base", () => {
  test("accepts the current main repeatedly without changing refs", () => {
    withRepository(({ git, check }) => {
      const before = git("ls-remote", "origin");
      expect(check().exitCode).toBe(0);
      expect(check().exitCode).toBe(0);
      expect(git("ls-remote", "origin")).toBe(before);
      expect(git("status", "--porcelain")).toBe("");
    });
  });

  test("rejects an old pipeline when remote main advances during preparation", () => {
    withRepository(({ sha, git, check }) => {
      expect(check().exitCode).toBe(0);
      git("commit", "--allow-empty", "-m", "fix: newer change");
      git("push", "origin", "main");
      git("checkout", "--detach", sha);
      const result = check();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("default branch has changed");
    });
  });

  test.each(["CI_COMMIT_SHA", "CI_COMMIT_BRANCH", "CI_DEFAULT_BRANCH"])("requires %s", (key) => {
    withRepository(({ check }) => {
      const result = check({ [key]: "" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(`${key} is required`);
    });
  });

  test.each([
    [{ CI_COMMIT_BRANCH: "feature" }, "requires a default-branch pipeline"],
    [{ CI_COMMIT_SHA: "not-a-commit" }, "invalid commit or default-branch context"],
    [{ CI_COMMIT_BRANCH: "../main", CI_DEFAULT_BRANCH: "../main" }, "invalid commit or default-branch context"],
    [{ CI_COMMIT_SHA: "0".repeat(40) }, "checkout does not match"],
    [{ CI_COMMIT_BRANCH: "missing", CI_DEFAULT_BRANCH: "missing" }, "could not verify"],
  ] as const)("rejects invalid context %p", (context, message) => {
    withRepository(({ check }) => {
      const result = check(context);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(message);
    });
  });

  test("fails closed when origin cannot be read, hiding transport details", () => {
    withRepository(({ dir, git, check }) => {
      const unavailable = join(dir, "private-remote-that-does-not-exist");
      git("remote", "set-url", "origin", unavailable);
      const result = check();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("could not verify");
      expect(result.stderr.toString()).not.toContain(unavailable);
    });
  });
});
