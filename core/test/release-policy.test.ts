import { describe, expect, test } from "bun:test";
import {
  isChangelogCommit,
  releaseBump,
  type Bump,
  type ReleaseCommit,
} from "../../.gitlab/scripts/release-policy";

function commit(type: string, scope = "", breaking = false): ReleaseCommit {
  return {
    sha: "a".repeat(40),
    type,
    scope,
    description: `${type} change`,
    body: "",
    breaking,
  };
}

describe("release policy", () => {
  const releaseCases: Array<[string, Bump]> = [
    ["feat", "minor"],
    ["fix", "patch"],
    ["perf", "patch"],
    ["refactor", "patch"],
    ["deps", "patch"],
  ];

  test.each(releaseCases)("%s changes trigger a %s release", (type, bump) => {
    expect(releaseBump([commit(type)], 1)).toBe(bump);
  });

  test.each(["pricing", "deps"])("chore(%s) ships a patch under Maintenance", (scope) => {
    const update = commit("chore", scope);
    expect(isChangelogCommit(update)).toBe(true);
    expect(releaseBump([update], 1)).toBe("patch");
    expect(releaseBump([commit("feat"), update], 1)).toBe("minor");
  });

  test("other scoped chores still wait for a release", () => {
    expect(releaseBump([commit("chore", "deploy"), commit("chore", "main")], 1)).toBeNull();
  });

  test("the largest artifact bump wins, including version-aware breaking changes", () => {
    expect(releaseBump([commit("fix"), commit("feat")], 1)).toBe("minor");
    expect(releaseBump([commit("fix", "", true)], 1)).toBe("major");
    expect(releaseBump([commit("fix", "", true)], 0)).toBe("minor");
  });

  test.each(["docs", "chore", "ci", "test", "build", "style"])(
    "%s does not trigger a release, even with a breaking marker",
    (type) => {
      expect(releaseBump([commit(type, "", true)], 1)).toBeNull();
    },
  );

  test.each(["ci", "test", "docs", "build", "style"])(
    "the %s scope cannot disguise housekeeping as a release-triggering fix",
    (scope) => {
      const housekeeping = commit("fix", scope, true);
      expect(releaseBump([housekeeping], 1)).toBeNull();
      expect(isChangelogCommit(housekeeping)).toBe(false);
    },
  );

  test("documentation and maintenance types can ride a real release changelog", () => {
    expect(isChangelogCommit(commit("docs", "api"))).toBe(true);
    expect(isChangelogCommit(commit("chore", "deploy"))).toBe(true);
  });
});
