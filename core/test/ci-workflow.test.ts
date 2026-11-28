import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Rule = { if: string; when?: string; allow_failure?: boolean; changes?: string[] };
type Job = { extends?: string; before_script?: string[]; script: string[]; rules: Rule[] };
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

  test("preparation and publication run automatically after successful main checks", () => {
    const prepare = workflow["prepare-release"] as Job;
    expect(prepare.rules).toHaveLength(1);
    expect(prepare.rules[0].when ?? "on_success").toBe("on_success");
    expect(prepare.rules[0].allow_failure ?? false).toBe(false);
    expect(workflow["publish-release"].rules[0].when ?? "on_success").toBe("on_success");
    expect(workflow["publish-release"].rules[0].allow_failure ?? false).toBe(false);
  });
});

describe("CI validation routing", () => {
  // Evaluate the actual YAML's job rules, including first-match ordering and changes patterns.
  // Keep the supported expression grammar small and fail if a new expression isn't understood.
  function runs(name: string, variables: Record<string, string>, paths: string[]): boolean {
    const job = workflow[name];
    const rules = job.rules ?? workflow[job.extends!].rules;
    const value = (operand: string): string => {
      if (/^\$[A-Z_]+$/.test(operand)) return variables[operand.slice(1)] ?? "";
      if (/^"[^"\\]*"$/.test(operand)) return JSON.parse(operand);
      throw new Error(`unsupported operand: ${operand}`);
    };
    for (const rule of rules) {
      const expression = rule.if.replace('$[[ inputs.schedule_task ]]', variables.schedule_task ?? "none");
      const matches = expression.split(" && ").every((clause) => {
        const match = clause.match(/^(.*?) (==|!=) (.*?)$/);
        if (!match) return value(clause) !== "";
        return match[2] === "==" ? value(match[1]) === value(match[3]) : value(match[1]) !== value(match[3]);
      });
      if (!matches || (rule.changes && !paths.some((path) => rule.changes!.some((pattern) => new Bun.Glob(pattern).match(path))))) continue;
      return rule.when !== "never";
    }
    return false;
  }
  const all = ["test", "e2e", "lint"];
  test("changes to the sealed client, billing relay, or shared fault fixture run the Go checks", () => {
    const mr = { CI_PIPELINE_SOURCE: "merge_request_event", CI_DEFAULT_BRANCH: "main", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature" };
    for (const path of ["examples/sealed-tinfoil/main.go", "core/src/sealed-tinfoil.ts",
      "core/test/support/sealed-chaos-service.ts", ".gitlab-ci.yml"]) {
      expect(runs("sealed-client", mr, [path])).toBe(true);
    }
    expect(runs("sealed-client", mr, ["site/README.md"])).toBe(false);
    expect(runs("sealed-client", { ...mr, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "release/main" }, [".gitlab-ci.yml"])).toBe(false);
  });
  test.each([
    ["README.md", ["test"]],
    ["core/test/pricing.property.test.ts", ["test"]],
    ["site/src/pages/fund.astro", ["test", "e2e"]],
    ["site/astro.config.mjs", ["test", "e2e"]],
    ["site/package.json", ["test", "e2e"]],
    ["core/src/cost/prices.json", ["test", "e2e"]],
    ["core/src/contracts/public-api.ts", ["test", "e2e"]],
    ["core/src/new-shared-module.ts", ["test", "e2e"]],
    ["core/src/sealed-tinfoil.ts", all],
    ["core/src/sealed-pricing.ts", all],
    ["core/src/log.ts", all],
    ["core/test/support/sealed-chaos-service.ts", ["test", "lint"]],
    ["core/deploy/setup.sh", ["test", "lint"]],
    ["core/deploy/Caddyfile", ["test", "lint"]],
    ["core/scripts/test-caddy-edge.ts", ["test", "lint"]],
    ["core/package.json", all],
    ["package.json", all],
    ["bun.lock", all],
    ["bunfig.toml", all],
    [".gitlab-ci.yml", all],
    [".gitlab/scripts/push-merge-request.sh", all],
  ])("MR changing %s runs %p", (path, expected) => {
    for (const draft of ["true", "false"]) {
      const vars = { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature", CI_MERGE_REQUEST_DRAFT: draft };
      expect([...all, "release-metadata"].filter((name) => runs(name, vars, [path]))).toEqual(expected);
    }
  });

  test.each([
    ["push", "main", "", "none", all],
    ["web", "feature", "", "none", all],
    ["web", "release/main", "", "none", all],
    ["pipeline", "bot/sync-prices", "", "none", all],
    ["pipeline", "release/main", "", "none", ["release-metadata"]],
    ["merge_request_event", "", "release/main", "none", ["release-metadata"]],
    ["schedule", "main", "", "sync-prices", []],
    ["web", "main", "", "sync-prices", []],
    ["web", "main", "", "check-pins", []],
  ])("%s on %s / MR %s with task %s runs %p", (source, branch, mrBranch, schedule, expected) => {
    const vars = { CI_PIPELINE_SOURCE: source, CI_COMMIT_BRANCH: branch, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: mrBranch, schedule_task: schedule };
    // Release MR classification still requires the strict content gate, even for unexpected edits.
    expect([...all, "release-metadata"].filter((name) => runs(name, vars, ["core/src/proxy.ts"]))).toEqual(expected);
  });
});

describe("scheduled price-sync setup", () => {
  test.each(["unchanged", "prices", "catalog", "fetch-failure", "verification-failure"])("%s data installs dependencies only when needed", (scenario) => {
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
  if (["prices", "verification-failure"].includes(process.env.SCENARIO)) writeFileSync(join(process.env.FIXTURE, "core/src/cost/prices.json"), '{"changed":true}');
}
if (tool === "bun" && args[0] === "test" && process.env.SCENARIO === "verification-failure") process.exit(1);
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
      expect(run.exitCode, run.stderr.toString()).toBe(scenario.endsWith("failure") ? 1 : 0);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      const dependencyInstall = calls.findIndex((call) => call[0] === "bun" && call[1] === "install");
      const testTools = calls.findIndex((call) => call[0] === "apt-get" && call.includes("sqlite3"));
      const checks = calls.findIndex((call) => call[0] === "bun" && call[1] === "test");
      expect(testTools).toBe(-1); // Focused checks don't need SSH, Python, or sqlite3 executables.
      expect(calls).not.toContainEqual(["bun", "run", "test"]);
      if (["prices", "catalog", "verification-failure"].includes(scenario)) {
        const comparison = calls.findIndex((call) => call[0] === "git" && call[1] === "diff");
        expect(dependencyInstall).toBeGreaterThan(comparison);
        expect(checks).toBeGreaterThan(dependencyInstall);
        expect(calls[checks]).toEqual(["bun", "test", "core/test/pricing.property.test.ts", "core/test/catalog-projection.test.ts", "core/test/models-endpoint.test.ts", "site/tests/models-contract.test.ts"]);
        expect(calls.some((call) => call[0] === "push")).toBe(scenario !== "verification-failure");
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
