#!/usr/bin/env bun
// Check the actual PR head against protected main. The regular suites test GitHub's merge commit.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const generatedFiles = ["CHANGELOG.md", "core/deploy/setup.sh", "core/package.json"];
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function gitBytes(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  // Remote diagnostics can contain credential-bearing URLs. Report only the operation on failure.
  if (result.exitCode !== 0) throw new Error(`release metadata: git ${args[0]} failed`);
  return result.stdout;
}

function git(cwd: string, ...args: string[]): string {
  return gitBytes(cwd, ...args).toString();
}

function baseTag(repo: string, base: string): string {
  const version = JSON.parse(git(repo, "show", `${base}:core/package.json`)).version;
  if (typeof version !== "string" || !versionPattern.test(version)) throw new Error("release metadata: invalid base version");
  return `v${version}`;
}

export function verifyReleaseMetadata(repo: string, base: string, head: string): string {
  for (const sha of [base, head]) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error("release metadata: invalid commit SHA");
  }
  // One freshly generated commit, directly on current main. This also rejects stale releases,
  // hand-edited follow-up commits, and merges that might hide unrelated changes.
  if (git(repo, "show", "-s", "--format=%P", head).trim() !== base) {
    throw new Error("release metadata: release must be one commit directly on current main; refresh it");
  }
  // Full-history checkout supplies the protected repository's tag, even for fork PRs.
  const tagCommit = git(repo, "rev-parse", "--verify", `refs/tags/${baseTag(repo, base)}^{commit}`).trim();
  git(repo, "merge-base", "--is-ancestor", tagCommit, base);
  const changed = git(repo, "diff", "--name-only", "--no-renames", "-z", base, head).split("\0").filter(Boolean).sort();
  if (JSON.stringify(changed) !== JSON.stringify(generatedFiles)) {
    throw new Error("release metadata: unexpected changed files; use a normal feature PR for non-release edits");
  }
  for (const path of generatedFiles) {
    const baseMode = git(repo, "ls-tree", base, "--", path).split(" ")[0];
    const headMode = git(repo, "ls-tree", head, "--", path).split(" ")[0];
    if (!["100644", "100755"].includes(baseMode) || headMode !== baseMode) {
      throw new Error(`release metadata: unexpected file type or mode: ${path}`);
    }
  }

  const temporary = mkdtempSync(join(tmpdir(), "nullsink-release-metadata-"));
  const checkout = join(temporary, "base");
  let added = false;
  try {
    git(repo, "worktree", "add", "--quiet", "--detach", checkout, base);
    added = true;
    // Execute the generator from main, never a modified copy supplied by the release branch.
    const generated = Bun.spawnSync([process.execPath, ".gitlab/scripts/prepare-release.ts"], {
      cwd: checkout,
      stdout: "pipe", stderr: "pipe",
    });
    const version = generated.stdout.toString().trim();
    if (generated.exitCode !== 0 || !versionPattern.test(version)) {
      throw new Error("release metadata: main did not generate a release");
    }
    if (git(repo, "show", "-s", "--format=%s", head) !== `chore(main): release v${version}\n`) {
      throw new Error("release metadata: commit subject does not match the generated version");
    }
    const committedDate = new Date(git(repo, "show", "-s", "--format=%cI", head).trim()).toISOString().slice(0, 10);
    for (const path of generatedFiles) {
      let expected = readFileSync(join(checkout, path), "utf8");
      if (path === "CHANGELOG.md") {
        // A retry can occur on another UTC day. Only the new heading's generated date varies;
        // require the date of the release commit and compare the remainder byte-for-byte.
        expected = expected.replace(/^(# Changelog\n\n## \[[^\n]+ \()\d{4}-\d{2}-\d{2}(\)\n)/,
          `$1${committedDate}$2`);
      }
      if (!gitBytes(repo, "show", `${head}:${path}`).equals(Buffer.from(expected))) {
        throw new Error(`release metadata: ${path} differs from generator output; refresh or use a normal feature PR`);
      }
    }
    return version;
  } finally {
    if (added) git(repo, "worktree", "remove", "--force", checkout);
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { GITHUB_WORKSPACE: repo, PR_BASE: base, PR_HEAD: head, PR_TITLE, PR_REPO } = process.env;
    if (!repo || !base || !head || process.env.GITHUB_EVENT_NAME !== "pull_request" ||
        process.env.GITHUB_REPOSITORY !== "nullsink/nullsink" || PR_REPO !== process.env.GITHUB_REPOSITORY ||
        process.env.GITHUB_HEAD_REF !== "codex/release-main" || process.env.GITHUB_BASE_REF !== "main") {
      throw new Error("release metadata: requires a same-repository PR from codex/release-main to main");
    }
    if (git(repo, "rev-parse", "refs/remotes/origin/main").trim() !== base ||
        git(repo, "show", "-s", "--format=%H %P", "HEAD").trim() !== `${process.env.GITHUB_SHA} ${base} ${head}`) {
      throw new Error("release metadata: checkout must merge this PR head into current main");
    }
    const version = verifyReleaseMetadata(repo, base, head);
    if (PR_TITLE !== `chore(main): release v${version}`) throw new Error("release metadata: PR title must match release subject");
    console.log(`verified generated release v${version}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "release metadata verification failed");
    process.exit(1);
  }
}
