import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Step = {
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  if?: string;
  env?: Record<string, string>;
};
type Job = { steps: Step[]; needs?: string[]; if?: string; name?: string; "runs-on": string };
const root = fileURLToPath(new URL("../..", import.meta.url));
const yaml = readFileSync(root + "/.github/workflows/checks.yml", "utf8");
const workflow = Bun.YAML.parse(yaml) as {
  on: unknown;
  permissions: unknown;
  jobs: Record<string, Job>;
};
const { jobs } = workflow;
const suites = ["app", "browser", "go", "ops"];

test("all PRs including drafts and title edits, main pushes and manual checks use read-only runners", () => {
  expect(workflow.on).toEqual({
    pull_request: { types: ["opened", "reopened", "synchronize", "edited", "ready_for_review"] },
    push: { branches: ["main"] },
    workflow_dispatch: null,
  });
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(yaml).not.toMatch(/\bsecrets\b|continue-on-error:|environment:/i);
  expect(Object.keys(jobs).sort()).toEqual([...suites, "required"].sort());
  for (const job of Object.values(jobs)) {
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job).not.toHaveProperty("permissions");
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
    }
  }
});

test.each(suites)("the %s suite runs unconditionally with full history and no persisted credentials", (suite) => {
  const job = jobs[suite];
  expect(job.if).toBeUndefined();
  const steps = job.steps.filter(step => !step.if);
  expect(steps[0].uses).toStartWith("actions/checkout@");
  expect(steps[0].with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
  expect(steps.find(step => step.uses?.startsWith("oven-sh/setup-bun@"))?.with?.["bun-version"]).toBe("1.4.4");
  if (suite !== "go") expect(steps.some(step => step.run === "bun install --frozen-lockfile")).toBe(true);
  expect(steps.at(-1)?.run).toBe("bun run check " + suite);
});

test("tool pins and browser diagnostics survive the migration", () => {
  const action = (job: Job, name: string) => job.steps.find(step => step.uses?.startsWith(name + "@"))!;
  expect(action(jobs.go, "actions/setup-go").with?.["go-version"]).toBe("1.27.5");
  expect(action(jobs.ops, "actions/setup-python").with?.["python-version"]).toBe("3.14");
  expect(jobs.ops.steps.some(step => step.run?.includes(".gitlab/scripts/install-linters.sh"))).toBe(true);
  expect(jobs.ops.steps.some(step => step.run?.includes("pip install -r infra/ansible/requirements.txt"))).toBe(true);
  expect(jobs.browser.steps.some(step => step.run === "bun run --cwd site playwright install --with-deps --only-shell chromium")).toBe(true);
  const report = action(jobs.browser, "actions/upload-artifact");
  expect(report.if).toBe("failure()");
  expect(report.with?.["retention-days"]).toBe(7);
  expect(report.with?.path).toBe("site/playwright-report/\nsite/test-results/\n");
});

test("release metadata is checked against the actual PR before installing anything", () => {
  const steps = jobs.app.steps;
  const release = steps.find(step => step.env?.PR_HEAD)!;
  expect(release.if).toBe("${{ github.event_name == 'pull_request' }}");
  expect(release.env).toEqual({
    PR_BASE: "${{ github.event.pull_request.base.sha }}",
    PR_HEAD: "${{ github.event.pull_request.head.sha }}",
    PR_REPO: "${{ github.event.pull_request.head.repo.full_name }}",
    PR_TITLE: "${{ github.event.pull_request.title }}",
  });
  expect(steps.find(step => step.run)).toBe(release);
});

test("the PR title stays data and must itself be a Conventional Commit", () => {
  const title = jobs.app.steps.at(-1)!;
  expect(title.if).toBe("${{ !cancelled() && github.event_name == 'pull_request' }}");
  expect(title.env?.PR_TITLE).toBe("${{ github.event.pull_request.title }}");
  expect(title.run).toBe('bash .gitlab/scripts/check-merge-request-title.sh "$PR_TITLE" --github');
  for (const [value, valid] of [
    ["fix(core): handle spaces and $(exit 1)", true],
    ["Draft: fix(core): invalid squash subject", false],
    ["", false],
    ["missing type", false],
    ["fix:  ", false],
    ["fix: first line\nsecond line", false],
  ] as const) {
    const result = Bun.spawnSync(["bash", "-ec", title.run!], { cwd: root, env: { PATH: process.env.PATH, PR_TITLE: value } });
    expect(result.exitCode === 0).toBe(valid);
  }
});

test("the PR result fails closed when any required suite did not succeed", () => {
  const gate = jobs.required;
  expect(gate.name).toBe("${{ github.event_name == 'pull_request' && 'Required checks' || 'Validation summary' }}");
  expect(gate.if).toBe("always()");
  expect(gate.needs).toEqual(suites);
  expect(gate.steps).toHaveLength(1);
  const step = gate.steps[0];
  expect(step.if).toBeUndefined();
  const success: Record<string, string> = {};
  for (const suite of suites) {
    const key = suite.toUpperCase();
    expect(step.env?.[key]).toBe("${{ needs." + suite + ".result }}");
    success[key] = "success";
  }
  const passes = (env: Record<string, string>) => Bun.spawnSync(["bash", "-ec", step.run!], { env }).exitCode === 0;
  expect(passes(success)).toBe(true);
  for (const key of Object.keys(success)) {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      expect(passes({ ...success, [key]: result })).toBe(false);
    }
  }
});

// Record the actual local dispatch without starting servers or running the suite recursively.
test("the default check covers all validation jobs and keeps browsers on loopback", () => {
  const trace = Bun.spawnSync(["bash", "-ec", `
    bun() {
      if [[ "$*" == "run test:e2e" ]]; then
        [[ -z "$SITE_E2E_BASE_URL" && "$SITE_E2E_DEPLOYMENT" == 0 ]] || exit 1
      fi
      echo "bun $*"
    }
    go() {
      [[ "$GOTOOLCHAIN" == local && "$PWD" == */examples/sealed-tinfoil ]] || exit 1
      echo "go $*"
    }
    ansible-playbook() { echo "ansible-playbook $*"; }
    ansible-inventory() { echo "ansible-inventory $*" >&2; }
    python3() { echo "python3 $*"; }
    source "$0"
  `, "core/scripts/check.sh"], {
    cwd: root,
    env: { PATH: process.env.PATH, SITE_E2E_BASE_URL: "https://example.invalid", SITE_E2E_DEPLOYMENT: "1" },
  });
  expect(trace.exitCode, trace.stderr.toString()).toBe(0);
  const output = trace.stdout.toString().trim().split("\n");
  expect(output).toEqual([
    ">>> check app", "bun --filter ./core typecheck", "bun run test", "bun --filter ./core build", "bun run build:nsk",
    ">>> check browser", "bun run test:e2e",
    ">>> check go", "go test -mod=readonly -count=1 ./...",
    ">>> check ops", "bun run lint",
    "ansible-playbook -i infra/ansible/inventory.example.yml infra/ansible/configure.yml --syntax-check",
    "ansible-playbook -i localhost, -c local infra/ansible/tests/render.yml",
    "ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/adopt-wireguard.yml --syntax-check",
    "ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/configure-edge-firewall.yml --syntax-check",
    "python3 infra/ansible/tests/edge-firewall.py",
    "python3 infra/ansible/tests/wireguard.py",
    "ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/prepare-app-ingress.yml --syntax-check",
    "python3 infra/ansible/tests/app-ingress.py",
    "ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/configure-app-ingress.yml --syntax-check",
    "python3 infra/ansible/tests/app-ingress-apply.py",
    "python3 -m unittest discover -s infra/ansible/tests -p test_web_release.py -v",
  ]);
  expect(trace.stderr.toString().trim()).toBe("ansible-inventory -i infra/ansible/inventory.example.yml --list");
});
