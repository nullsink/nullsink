import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Rule = { if: string; when?: string; allow_failure?: boolean };
type Job = { before_script?: string[]; script: string[]; rules: Rule[] };
const workflow = Bun.YAML.parse(readFileSync(new URL("../../.gitlab-ci.yml", import.meta.url), "utf8").split("\n---\n")[1]) as
  Record<string, Job> & { workflow: { rules: Rule[] } };

// The workflow uses only equality and conjunction. Read its actual rules so the event matrix catches
// accidental broad branch admission or dropping bot pipelines; reject unsupported expressions.
function admits(variables: Record<string, string>): boolean {
  const value = (operand: string): string => {
    if (/^\$[A-Z_]+$/.test(operand)) return variables[operand.slice(1)] ?? "";
    if (/^"[^"\\]*"$/.test(operand)) return JSON.parse(operand);
    throw new Error(`unsupported workflow operand: ${operand}`);
  };
  for (const rule of workflow.workflow.rules as Rule[]) {
    const matches = rule.if.split(" && ").every((clause) => {
      const operands = clause.split(" == ");
      if (operands.length !== 2) throw new Error(`unsupported workflow clause: ${clause}`);
      return value(operands[0]) === value(operands[1]);
    });
    if (matches) return rule.when !== "never";
  }
  return false;
}

describe("CI pipeline admission", () => {
  test.each([
    ["push", "feature", "", false],
    ["push", "feature", "1", false],
    ["merge_request_event", "", "", true],
    ["push", "main", "", true],
    ["push", "", "", false], // Tag pushes have no CI_COMMIT_BRANCH.
    ["schedule", "main", "", true],
    ["web", "feature", "", true],
    ["pipeline", "release/main", "1", true],
    ["pipeline", "bot/sync-prices", "1", true],
    ["api", "feature", "", false],
  ])("source %s, branch %s, open MR %s admits=%p", (source, branch, mr, expected) => {
    expect(admits({ CI_PIPELINE_SOURCE: source, CI_COMMIT_BRANCH: branch, CI_DEFAULT_BRANCH: "main", CI_OPEN_MERGE_REQUESTS: mr })).toBe(expected);
  });

  test("preparing a release is optional while publication remains automatic", () => {
    const prepare = workflow["prepare-release"] as Job;
    expect(prepare.rules).toHaveLength(1);
    expect(prepare.rules[0].when).toBe("manual");
    expect(prepare.rules[0].allow_failure).toBe(true);
    expect(workflow["publish-release"].rules[0].when ?? "on_success").toBe("on_success");
    expect(workflow["publish-release"].rules[0].allow_failure ?? false).toBe(false);
  });
});

describe("scheduled price-sync setup", () => {
  test.each(["unchanged", "prices", "catalog", "fetch-failure"])("%s data installs test tools only when needed", (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), "nullsink-ci-price-"));
    try {
      for (const path of ["bin", "core/src/cost", "site/src/data", ".gitlab/scripts"]) mkdirSync(join(dir, path), { recursive: true });
      writeFileSync(join(dir, "core/src/cost/prices.json"), "{}\n");
      writeFileSync(join(dir, "site/src/data/models.json"), "{}\n");
      const git = Bun.which("git")!;
      for (const args of [["init", "--quiet"], ["add", "core", "site"]]) {
        const setup = Bun.spawnSync([git, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
        expect(setup.exitCode, setup.stderr.toString()).toBe(0);
      }
      const callsFile = join(dir, "calls.jsonl");
      const stub = `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, JSON.stringify([tool, ...args]) + "\\n");
if (tool === "git" && args[0] === "diff") {
  const result = Bun.spawnSync([${JSON.stringify(git)}, ...args], { stdout: "inherit", stderr: "inherit" });
  process.exit(result.exitCode);
}
if (tool === "bun" && args[1] === "cli/sync-prices.ts") {
  if (process.env.SCENARIO === "fetch-failure") process.exit(1);
  if (process.env.SCENARIO === "prices") writeFileSync(join(process.env.FIXTURE, "core/src/cost/prices.json"), '{"changed":true}');
}
if (tool === "bun" && args[1] === "sync:models" && process.env.SCENARIO === "catalog") {
  writeFileSync(join(process.env.FIXTURE, "site/src/data/models.json"), '{"changed":true}');
}
`;
      for (const tool of ["apt-get", "git", "bun"]) writeFileSync(join(dir, "bin", tool), stub, { mode: 0o755 });
      writeFileSync(join(dir, ".gitlab/scripts/push-merge-request.sh"), 'printf "[\\"push\\"]\\n" >> "$CALLS"\n');
      const job = workflow["sync-prices"] as Job;
      const run = Bun.spawnSync(["bash", "-e", "-c", [...job.before_script!, ...job.script].join("\n")], {
        cwd: dir,
        env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, CALLS: callsFile, SCENARIO: scenario, FIXTURE: dir },
        stdout: "pipe", stderr: "pipe",
      });
      expect(run.exitCode, run.stderr.toString()).toBe(scenario === "fetch-failure" ? 1 : 0);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      const dependencyInstall = calls.findIndex((call) => call[0] === "bun" && call[1] === "install");
      const testTools = calls.findIndex((call) => call[0] === "apt-get" && call.includes("sqlite3"));
      const checks = calls.findIndex((call) => call[0] === "bun" && call.at(-1) === "typecheck");
      if (scenario === "prices" || scenario === "catalog") {
        const comparison = calls.findIndex((call) => call[0] === "git" && call[1] === "diff");
        expect(testTools).toBeGreaterThan(comparison);
        expect(dependencyInstall).toBeGreaterThan(comparison);
        expect(checks).toBeGreaterThan(dependencyInstall);
        expect(calls).toContainEqual(["bun", "run", "test"]);
        expect(calls.at(-1)).toEqual(["push"]);
      } else {
        expect(dependencyInstall).toBe(-1);
        expect(testTools).toBe(-1);
        expect(checks).toBe(-1);
        expect(calls.some((call) => call[0] === "push")).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
