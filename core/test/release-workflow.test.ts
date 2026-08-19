import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const titleScript = fileURLToPath(new URL("../../.gitlab/scripts/check-merge-request-title.sh", import.meta.url));
const releaseWorkflow = fileURLToPath(new URL("../../.gitlab-ci.yml", import.meta.url));
const releasePreparer = fileURLToPath(new URL("../../.gitlab/scripts/prepare-release.ts", import.meta.url));
const releasePublisher = fileURLToPath(new URL("../../.gitlab/scripts/publish-release.ts", import.meta.url));
const branchPush = fileURLToPath(new URL("../../.gitlab/scripts/push-merge-request.sh", import.meta.url));
const gitLabBootstrap = fileURLToPath(new URL("../deploy/bootstrap-gitlab-release.sh", import.meta.url));

function checkTitle(title: string) {
  return Bun.spawnSync(["bash", titleScript, title], { stdout: "pipe", stderr: "pipe" });
}

describe("GitLab merge request title gate", () => {
  test.each(["fix: close the race", "feat(proxy): add a route", "refactor(core)!: change the wire format"])(
    "accepts Conventional Commit title %s",
    (title) => {
      const result = checkTitle(title);
      expect(result.exitCode).toBe(0);
    },
  );

  test.each(["", "close the race", "Fix: wrong case", "fix(scope) missing colon"])("rejects invalid title %p", (title) => {
    const result = checkTitle(title);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("invalid merge request title");
  });
});

describe("GitLab release pipeline", () => {
  test("prepares a release MR and publishes its merge without a personal token", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain('version="$(bun .gitlab/scripts/prepare-release.ts)"');
    expect(workflow).toContain('bash .gitlab/scripts/push-merge-request.sh "release/main" "chore(main): release"');
    expect(workflow).toContain('bun .gitlab/scripts/publish-release.ts "$TAG"');
    expect(workflow).toContain("CI_JOB_TOKEN");
    expect(workflow).not.toContain("GITLAB_AUTOMATION_TOKEN");
  });

  test("exposes scheduled maintenance as a typed pipeline input", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain("schedule_task:");
    expect(workflow).toContain("$[[ inputs.schedule_task ]]");
    expect(workflow).not.toContain("SCHEDULE_TASK");
  });

  test("installs the deploy-test tools missing from the minimal Bun image", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain("apt-get install -y --no-install-recommends openssh-client python3 sqlite3");
  });

  test("starts required CI after each job-token branch push without a persistent trigger token", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    const push = readFileSync(branchPush, "utf8");
    expect(workflow).toContain('$CI_PIPELINE_SOURCE == "pipeline"');
    expect(push).toContain('"$CI_API_V4_URL/projects/$CI_PROJECT_ID/trigger/pipeline"');
    expect(push).toContain('JOB-TOKEN: $CI_JOB_TOKEN');
    expect(push).toContain('--form-string "ref=$branch"');
    expect(push).not.toContain("PIPELINE_TRIGGER_TOKEN");
  });

  test("signs the checksum manifest with the GitLab OIDC identity", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain("SIGSTORE_ID_TOKEN:");
    expect(workflow).toContain("aud: sigstore");
    expect(workflow).toContain("cosign sign-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json");
  });

  test("keeps dependency and chore entries under Maintenance", () => {
    const preparer = readFileSync(releasePreparer, "utf8");
    expect(preparer).toContain('[["deps", "chore"], "Maintenance"]');
  });

  test("publishes durable direct links for every package asset", () => {
    const publisher = readFileSync(releasePublisher, "utf8");
    expect(publisher).toContain('direct_asset_path: `/${asset}`');
    expect(publisher).toContain('link_type: "package"');
  });

  test("publishes a checksum-listed bridge for the first GitLab-only deployment", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    const publisher = readFileSync(releasePublisher, "utf8");
    const bootstrap = readFileSync(gitLabBootstrap, "utf8");
    expect(workflow).toContain('bootstrap-gitlab-release.sh > SHA256SUMS');
    expect(publisher).toContain('"bootstrap-gitlab-release.sh"');
    expect(bootstrap).toContain('sha256sum --check --ignore-missing SHA256SUMS');
    expect(bootstrap.indexOf("sha256sum --check")).toBeLessThan(
      bootstrap.indexOf('bash "$tmp/extracted/deploy/deploy.sh" "$tag"'),
    );
  });
});
