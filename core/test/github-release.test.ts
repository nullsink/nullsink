import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, inspect, publish, rehearsalTag } from "../scripts/github-release";

const sha = "0".repeat(40);
const tag = "v1.32.1";
const bundle = "SHA256SUMS.sigstore.json";
const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");

test("dispatch separates build, approved signing and stable-only publication", () => {
  const config = Bun.YAML.parse(workflow) as Record<string, any>;
  expect(Object.keys(config.on)).toEqual(["workflow_dispatch"]);
  expect(config.on.workflow_dispatch.inputs.mode.default).toBe("rehearsal");
  expect(config.concurrency["cancel-in-progress"]).toBe(false);
  expect(Object.keys(config.jobs)).toEqual(["build", "sign", "publish"]);
  const { build, sign, publish } = config.jobs;
  expect(build.if).toContain("github.ref == 'refs/heads/main'");
  expect(build.if).toContain("github.ref_protected && github.sha == inputs.sha");
  for (const job of [build, sign]) expect(job.if).toContain("github.run_attempt == 1");
  expect(config.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
  expect(build.permissions).toBeUndefined();
  expect(sign.permissions).toEqual({ contents: "read", actions: "read", "id-token": "write" });
  expect(sign.environment).toBe("release-sign");
  expect(publish.permissions).toEqual({ contents: "write", actions: "read" });
  expect(publish.environment).toBe("release-publish");
  expect(publish.if).toBe("inputs.mode == 'publish'");
  expect(publish.needs).toEqual(["build", "sign"]);
  for (const job of [build, sign, publish]) {
    expect(job.steps[0].with).toEqual({ ref: "${{ github.sha }}", "persist-credentials": false, "fetch-depth": 0 });
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
      if (job !== build && step.run) expect(step.run).not.toMatch(/bun install|package-release/);
    }
  }
  expect(sign.steps[2].with["artifact-ids"]).toBe("${{ needs.build.outputs.artifact }}");
  expect(publish.steps[2].with["artifact-ids"]).toBe("${{ needs.sign.outputs.artifact }}");
  expect(workflow).not.toMatch(/secrets\.|continue-on-error:|overwrite:/);
});

test("rehearsals carry the full SHA and a unique run ID under the GitHub verification policy", () => {
  const first = rehearsalTag("1.32.1", sha, "38");
  expect(first).toBe(`v1.32.1-rc.g${sha}.r38`);
  expect(first).not.toBe(rehearsalTag("1.32.1", sha, "39"));
  expect(() => rehearsalTag("", sha, "38")).toThrow();
  const policy = Bun.spawnSync(["bash", "core/deploy/verify-release.sh", "--source", first],
    { cwd: new URL("../..", import.meta.url).pathname });
  expect(policy.stdout.toString().trim()).toBe("github");
});

test("only the seven payloads with their exact manifest and bundle can reach publication", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-files-"));
  try {
    const files = ["nullsink-proxy-linux-x64", "nullsink-ledger-linux-x64", "nullsink-payments-linux-x64",
      "nsk-linux-x64", `deploy-${tag}.tar.gz`, `nullsink-node-box-${tag}.tar.gz`, `nullsink-ui-${tag}.tar.gz`];
    const sums = files.map(name => {
      writeFileSync(join(dir, name), name);
      return createHash("sha256").update(name).digest("hex") + "  " + name + "\n";
    }).join("");
    writeFileSync(join(dir, "SHA256SUMS"), sums);
    expect(inspect(tag, false, dir).payloads).toEqual(files);
    expect(() => inspect(tag, true, dir)).toThrow();
    writeFileSync(join(dir, bundle), "fixture");
    expect(inspect(tag, true, dir).hashes.size).toBe(9);
    expect(() => inspect(tag, false, dir)).toThrow();
    writeFileSync(join(dir, files[0]), "changed");
    expect(() => inspect(tag, true, dir)).toThrow("manifest mismatch");
    writeFileSync(join(dir, files[0]), files[0]);
    writeFileSync(join(dir, "bootstrap-gitlab-release.sh"), "extra");
    expect(() => inspect(tag, true, dir)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Local stateful API fixture. No credentials, network, OIDC or real releases.
function fixture(fresh = false) {
  const ci = { id: 9, head_sha: sha, head_branch: "main", path: ".github/workflows/checks.yml",
    event: "push", conclusion: "success" };
  const jobs = ["app", "browser", "go", "ops", "Validation summary"].map(name => ({ name, conclusion: "success" }));
  const environments = ["release-sign", "release-publish"].map((name, id) => ({ name, id,
    protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: 8 } }] }] }));
  const approval = { comment: "", state: "approved", environments: [{ id: 1 }], user: { id: 8 } };
  const ref = { ref: "refs/tags/" + tag, object: { type: "commit", sha } };
  const lock = { target: "tag", enforcement: "active", conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
    rules: ["creation", "update", "deletion"].map(type => ({ type })) };
  const release = { id: 5, tag_name: tag, target_commitish: sha, name: tag, draft: true, prerelease: false, body: "notes" };
  const hashes = new Map([["file", "a"], ["SHA256SUMS", "b"], [bundle, "c"]]);
  const files = [{ name: bundle, state: "uploaded", digest: "sha256:c" }];
  const writes: string[] = [];
  if (fresh) files.length = 0;
  const api = async <T>(path: string, method = "GET", data?: object | string): Promise<T> => {
    if (method !== "GET") writes.push(method + " " + path);
    if (path === "branches/main") return { protected: true, commit: { sha } } as T;
    if (path.startsWith("actions/workflows/checks.yml/runs?")) return { workflow_runs: [ci] } as T;
    if (path === "actions/runs/9/jobs") return { jobs } as T;
    if (path.startsWith("environments?")) return { environments } as T;
    if (path.endsWith("/approvals")) return [approval] as T;
    if (path.startsWith("git/matching-refs/")) return [ref] as T;
    if (path === "rulesets/30222966") return lock as T;
    if (path.startsWith("releases?")) return (fresh ? [] : [release]) as T;
    if (path === "releases" && method === "POST") {
      expect(data).toEqual({ tag_name: tag, target_commitish: sha, name: tag, draft: true, prerelease: false, body: "notes" });
      return release as T;
    }
    if (path === "releases/5/assets?per_page=100") return files as T;
    if (method === "POST" && typeof data === "string") {
      files.push({ name: data, state: "uploaded", digest: "sha256:" + hashes.get(data) });
      return {} as T;
    }
    if (path !== "releases/5") throw new Error("unexpected request");
    if (method === "PATCH") Object.assign(release, data);
    return release as T;
  };
  return { ci, jobs, approval, ref, lock, release, files, writes, api, environments,
    resume: (attempt = "1") => publish(tag, sha, "notes", hashes, attempt, api) };
}

test("require an approval for this job, exact main push and every suite", async () => {
  const f = fixture();
  await gate("publish", sha, "publish", f.api);
  await expect(gate("publish", sha, "publish", f.api, "2")).rejects.toThrow("approval");
  f.approval.comment = "retry 2";
  await gate("publish", sha, "publish", f.api, "2");
  await expect(gate("sign", sha, "rehearsal", f.api)).rejects.toThrow("approval");
  await expect(gate("publish", "other", "publish", f.api)).rejects.toThrow("main");
  f.ci.event = "workflow_dispatch";
  await expect(gate("publish", sha, "publish", f.api)).rejects.toThrow("push");
  f.ci.event = "push";
  f.jobs[0].conclusion = "skipped";
  await expect(gate("publish", sha, "publish", f.api)).rejects.toThrow();
  f.jobs[0].conclusion = "success";
  f.environments.pop();
  await expect(gate("prepare", sha, "publish", f.api)).rejects.toThrow("reviewers");
});

test("a new release stays in draft until every asset digest matches", async () => {
  const f = fixture(true);
  await f.resume();
  expect(f.writes).toEqual(["POST releases", "POST releases/5/assets?name=file",
    "POST releases/5/assets?name=SHA256SUMS", "POST releases/5/assets?name=" + bundle, "PATCH releases/5"]);
});

test("retry adds only missing assets and publishes once after readback", async () => {
  const f = fixture();
  f.approval.comment = "retry 2";
  await f.resume("2");
  await f.resume("2");
  expect(f.writes).toEqual(["POST releases/5/assets?name=file", "POST releases/5/assets?name=SHA256SUMS", "PATCH releases/5"]);
  expect(f.release.draft).toBe(false);
});

test("reject a moved tag, unlocked tags, a different run or altered uploads before writing", async () => {
  for (const change of [
    { sha: "other" }, { lock: "disabled" }, { body: "other" }, { digest: "changed" }, { state: "starter" },
  ]) {
    const f = fixture();
    if (change.sha) f.ref.object.sha = change.sha;
    if (change.lock) f.lock.enforcement = change.lock;
    if (change.body) f.release.body = change.body;
    if (change.digest) f.files[0].digest = change.digest;
    if (change.state) f.files[0].state = change.state;
    await expect(f.resume()).rejects.toThrow();
    expect(f.writes).toEqual([]);
  }
});
