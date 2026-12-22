export type Bump = "patch" | "minor" | "major";

export type ReleaseCommit = {
  sha: string;
  type: string;
  scope: string;
  description: string;
  body: string;
  breaking: boolean;
};

const releaseTypes = new Set(["feat", "fix", "perf", "refactor", "deps"]);
const housekeepingScopes = new Set(["ci", "test", "docs", "build", "style"]);

export function maxBump(left: Bump | null, right: Bump): Bump {
  const rank: Record<Bump, number> = { patch: 1, minor: 2, major: 3 };
  return left === null || rank[right] > rank[left] ? right : left;
}

export function isChangelogCommit(commit: ReleaseCommit): boolean {
  return !housekeepingScopes.has(commit.scope);
}

export function releaseBump(commits: ReleaseCommit[], currentMajor: number): Bump | null {
  let bump: Bump | null = null;
  for (const commit of commits) {
    // Price syncs and version bumps change what ships, even when they are the only maintenance.
    const ships = releaseTypes.has(commit.type)
      || (commit.type === "chore" && (commit.scope === "pricing" || commit.scope === "deps"));
    if (!isChangelogCommit(commit) || !ships) continue;
    if (commit.breaking) bump = maxBump(bump, currentMajor === 0 ? "minor" : "major");
    else if (commit.type === "feat") bump = maxBump(bump, "minor");
    else bump = maxBump(bump, "patch");
  }
  return bump;
}
