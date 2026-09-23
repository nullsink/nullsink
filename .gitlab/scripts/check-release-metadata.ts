#!/usr/bin/env bun
// Release branches get this gate instead of application CI. Reproduce the generated commit from
// current main; a filename allowlist alone would permit script/dependency changes in the same files.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const generatedFiles = ["CHANGELOG.md", "core/deploy/setup.sh", "core/package.json"];
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  // Remote diagnostics can contain credential-bearing URLs. Report only the operation on failure.
  if (result.exitCode !== 0) throw new Error(`release metadata: git ${args[0]} failed`);
  return result.stdout.toString();
}

function baseTag(repo: string, base: string): string {
  const version = JSON.parse(git(repo, "show", `${base}:core/package.json`)).version;
  if (typeof version !== "string" || !versionPattern.test(version)) throw new Error("release metadata: invalid base version");
  return `v${version}`;
}

export function verifyReleaseMetadata(repo: string, base: string, head: string, projectUrl: string): string {
  for (const sha of [base, head]) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error("release metadata: invalid commit SHA");
  }
  // One freshly generated commit, directly on current main. This also rejects stale releases,
  // hand-edited follow-up commits, and merges that might hide unrelated changes.
  if (git(repo, "show", "-s", "--format=%P", head).trim() !== base) {
    throw new Error("release metadata: release must be one commit directly on current main; refresh it");
  }
  // Missing tags must not activate the generator's local idempotence shortcut and silently select
  // the already-released version. The CLI fetches this exact tag explicitly, independently of depth.
  const tagCommit = git(repo, "rev-parse", "--verify", `refs/tags/${baseTag(repo, base)}^{commit}`).trim();
  git(repo, "merge-base", "--is-ancestor", tagCommit, base);
  const changed = git(repo, "diff", "--name-only", "--no-renames", "-z", base, head).split("\0").filter(Boolean).sort();
  if (JSON.stringify(changed) !== JSON.stringify(generatedFiles)) {
    throw new Error("release metadata: unexpected changed files; use a normal feature MR for non-release edits");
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
      env: { ...process.env, CI_PROJECT_URL: projectUrl, RELEASE_BUMP: "" },
      stdout: "pipe", stderr: "pipe",
    });
    const version = generated.stdout.toString().trim();
    if (generated.exitCode !== 0 || !versionPattern.test(version)) {
      throw new Error("release metadata: main did not generate a release");
    }
    if (git(repo, "show", "-s", "--format=%s", head).trim() !== `chore(main): release v${version}`) {
      throw new Error("release metadata: commit subject does not match the generated version");
    }
    const committedDate = new Date(git(repo, "show", "-s", "--format=%cI", head).trim()).toISOString().slice(0, 10);
    for (const path of generatedFiles) {
      let expected = readFileSync(join(checkout, path), "utf8");
      if (path === "CHANGELOG.md") {
        // A retry can occur on another UTC day. Only the new heading's generated date varies;
        // require the date of the bot commit and compare the remainder byte-for-byte.
        expected = expected.replace(/^(# Changelog\n\n## \[[^\n]+ \()\d{4}-\d{2}-\d{2}(\)\n)/,
          `$1${committedDate}$2`);
      }
      if (git(repo, "show", `${head}:${path}`) !== expected) {
        throw new Error(`release metadata: ${path} differs from generator output; refresh or use a normal feature MR`);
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
    const env = process.env;
    const branch = env.CI_DEFAULT_BRANCH;
    if (!branch || !env.CI_PROJECT_URL || !env.CI_PROJECT_ID || !env.CI_COMMIT_SHA) {
      throw new Error("release metadata: missing CI context");
    }
    if (env.CI_PIPELINE_SOURCE === "merge_request_event") {
      if (env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME !== "release/main" ||
          env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME !== branch ||
          env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID !== env.CI_PROJECT_ID) {
        throw new Error("release metadata: requires a same-project release MR targeting main");
      }
    } else if (env.CI_PIPELINE_SOURCE !== "pipeline" || env.CI_COMMIT_BRANCH !== "release/main") {
      throw new Error("release metadata: requires a release MR or bot-refresh pipeline");
    }
    const repo = process.cwd();
    if (git(repo, "rev-parse", "HEAD").trim() !== env.CI_COMMIT_SHA) {
      throw new Error("release metadata: checkout does not match pipeline commit");
    }
    git(repo, "check-ref-format", `refs/heads/${branch}`);
    git(repo, "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    const base = git(repo, "rev-parse", `refs/remotes/origin/${branch}`).trim();
    const tag = baseTag(repo, base);
    git(repo, "fetch", "--quiet", "--no-tags", "origin", `refs/tags/${tag}:refs/tags/${tag}`);
    const head = env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || env.CI_COMMIT_SHA;
    console.log(`verified generated release v${verifyReleaseMetadata(repo, base, head, env.CI_PROJECT_URL)}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "release metadata verification failed");
    process.exit(1);
  }
}
