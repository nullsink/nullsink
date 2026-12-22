// Trusted workflow entry point. Each job starts from the same clean, protected commit.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { verifyReleaseMetadata } from "../../.gitlab/scripts/check-release-metadata";
import { releaseNotes } from "../../.gitlab/scripts/release-notes";

const repo = "nullsink/nullsink";
const assets = "release-assets";
const bundle = "SHA256SUMS.sigstore.json";
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const env = process.env;

function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { stderr: "inherit" });
  assert.equal(result.exitCode, 0, `${cmd[0]} failed`);
  return result.stdout.toString().trim();
}

async function github<T>(path: string, method = "GET", data?: object | string) {
  const upload = typeof data === "string";
  const host = upload ? "uploads.github.com" : "api.github.com";
  const endpoint = path === "graphql" ? "graphql" : `repos/${repo}/${path}`;
  const response = await fetch(`https://${host}/${endpoint}`, {
    method, redirect: "error",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "Content-Type": upload ? "application/octet-stream" : "application/json",
      "X-GitHub-Api-Version": "2026-03-10",
    },
    body: upload ? Bun.file(`${assets}/${data}`) : JSON.stringify(data),
  });
  assert(response.ok, `${method} ${path} failed (${response.status})`);
  return response.json() as Promise<T>;
}

type Run = { id: number; head_sha: string; head_branch: string; event: string; path: string; conclusion: string };
type Pull = { title: string; merged: boolean; mergeCommit: { oid: string }; baseRefName: string;
  headRepository: { nameWithOwner: string }; headRefName: string; headRefOid: string };
type Job = { name: string; conclusion: string };
type Environment = { name: string; id: number; protection_rules: {
  type: string; reviewers?: { type: string; reviewer: { id: number } }[];
}[] };
type Review = { state: string; comment?: string; environments: { id: number }[]; user: { id: number } };

export async function gate(stage: string, sha: string, mode: string, api = github, attempt = "1") {
  const main = await api<{ protected: boolean; commit: { sha: string } }>("branches/main");
  assert(main.protected && main.commit.sha === sha, "protected main moved");
  const { workflow_runs: [ci] } = await api<{ workflow_runs: Run[] }>(
    `actions/workflows/checks.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`,
  );
  assert(ci?.head_sha === sha && ci.head_branch === "main" && ci.event === "push" &&
    ci.path === ".github/workflows/checks.yml" && ci.conclusion === "success", "need green main push");
  const { jobs } = await api<{ jobs: Job[] }>(`actions/runs/${ci.id}/jobs`);
  assert.deepEqual(jobs.filter(j => j.conclusion === "success").map(j => j.name).sort(),
    ["Validation summary", "app", "browser", "go", "ops"]);
  assert.equal(jobs.length, 5);

  // Never let a misspelled or unconfigured environment silently authorize a release.
  const { environments } = await api<{ environments: Environment[] }>("environments?per_page=100");
  for (const name of mode === "publish" ? ["release-sign", "release-publish"] : ["release-sign"]) {
    const target = environments.find(e => e.name === name);
    const users = target?.protection_rules.find(rule => rule.type === "required_reviewers")
      ?.reviewers?.filter(r => r.type === "User").map(r => r.reviewer.id);
    assert(target && users?.length, `configure individual reviewers for ${name}`);
    if (name === `release-${stage}`) {
      const reviews: Review[] = await api(`actions/runs/${env.GITHUB_RUN_ID}/approvals`);
      assert(reviews.some(r => r.state === "approved" && users.includes(r.user.id) &&
        r.environments.some(e => e.id === target.id) &&
        (attempt === "1" || r.comment?.trim() === `retry ${attempt}`)), `missing ${name} approval`);
    }
  }
}

export function rehearsalTag(version: string, sha: string, runId: string) {
  assert(stable.test(`v${version}`) && /^[0-9a-f]{40}$/.test(sha) && /^\d+$/.test(runId));
  return `v${version}-rc.g${sha}.r${runId}`;
}

async function prepare(sha: string, mode: string) {
  if (mode === "rehearsal") {
    assert(!env.RELEASE_PR, "omit the release PR for a rehearsal");
    const version = run("bun", ".gitlab/scripts/prepare-release.ts");
    const tag = rehearsalTag(version, sha, env.GITHUB_RUN_ID!);
    for (const [file, from, to] of [
      ["core/package.json", `"version": "${version}"`, `"version": "${tag.slice(1)}"`],
      ["core/deploy/setup.sh", `RELEASE_TAG:-v${version}}`, `RELEASE_TAG:-${tag}}`],
    ]) {
      const source = readFileSync(file, "utf8");
      assert(source.includes(from));
      writeFileSync(file, source.replace(from, to));
    }
    return tag;
  }

  const number = env.RELEASE_PR;
  assert(number && /^[1-9]\d*$/.test(number), "supply the merged release PR");
  const result = await github<{ data: { repository: { pullRequest: Pull } }; errors?: unknown }>("graphql", "POST", {
    query: `query($number:Int!){ repository(owner:"nullsink", name:"nullsink"){ pullRequest(number:$number){
      title merged mergeCommit{oid} baseRefName headRefName headRefOid headRepository{nameWithOwner}
    } } }`,
    variables: { number: Number(number) },
  });
  assert(!result.errors, "release PR lookup failed");
  const pr = result.data.repository.pullRequest;
  assert(pr.merged && pr.mergeCommit.oid === sha && pr.baseRefName === "main" &&
    pr.headRepository.nameWithOwner === repo && pr.headRefName === "codex/release-main", "wrong release PR");
  run("git", "fetch", "--no-tags", "origin", `refs/pull/${number}/head`);
  assert.equal(run("git", "rev-parse", "FETCH_HEAD"), pr.headRefOid);
  assert.equal(run("git", "rev-parse", "HEAD^{tree}"), run("git", "rev-parse", "FETCH_HEAD^{tree}"));
  const parent = run("git", "show", "-s", "--format=%P", sha);
  const tag = "v" + verifyReleaseMetadata(process.cwd(), parent, pr.headRefOid);
  assert.equal(pr.title, `chore(main): release ${tag}`);
  assert([pr.title, `${pr.title} (#${number})`].includes(run("git", "show", "-s", "--format=%s", sha)));
  return tag;
}

export function inspect(tag: string, signed: boolean, dir = assets) {
  const payloads = [
    "nullsink-proxy-linux-x64", "nullsink-ledger-linux-x64", "nullsink-payments-linux-x64", "nsk-linux-x64",
    `deploy-${tag}.tar.gz`, `nullsink-node-box-${tag}.tar.gz`, `nullsink-ui-${tag}.tar.gz`,
  ];
  const names = [...payloads, "SHA256SUMS", ...(signed ? [bundle] : [])];
  const entries = readdirSync(dir, { withFileTypes: true });
  assert(entries.every(e => e.isFile()), "unexpected non-file");
  assert.deepEqual(entries.map(e => e.name).sort(), [...names].sort());
  const hashes = new Map<string, string>();
  for (const name of names) {
    const data = readFileSync(`${dir}/${name}`);
    assert(data.length > 0);
    hashes.set(name, createHash("sha256").update(data).digest("hex"));
  }
  assert.equal(readFileSync(`${dir}/SHA256SUMS`, "utf8"),
    payloads.map(name => `${hashes.get(name)}  ${name}\n`).join(""), "manifest mismatch");
  return { payloads, hashes };
}

type Asset = { name: string; digest: string; state: string };
type Release = { id: number; tag_name: string; draft: boolean; body: string; name: string; prerelease: boolean };

// Only the operator creates the lightweight tag, then restores the tag lock before approval.
async function checkTag(tag: string, sha: string, publishing: boolean, api: typeof github) {
  const refs = await api<{ ref: string; object: { type: string; sha: string } }[]>(`git/matching-refs/tags/${tag}`);
  const ref = refs.find(r => r.ref === `refs/tags/${tag}`);
  if (!publishing) {
    assert(!ref, "tag already exists");
    return;
  }
  assert(ref?.object.type === "commit" && ref.object.sha === sha, "need exact approved tag");
  const lock = await api<{ target: string; enforcement: string; conditions: { ref_name: object };
    rules: { type: string }[]; bypass_actors?: unknown[] }>("rulesets/30222966");
  assert(lock.target === "tag" && lock.enforcement === "active", "restore the tag freeze");
  assert.deepEqual(lock.conditions.ref_name, { include: ["~ALL"], exclude: [] });
  assert.deepEqual(lock.rules.map(r => r.type).sort(), ["creation", "deletion", "update"]);
  // GitHub hides the bypass list from tokens without ruleset write access. Operators check it as well.
  if ("bypass_actors" in lock) assert.deepEqual(lock.bypass_actors, []);
}

export async function publish(tag: string, sha: string, body: string, hashes: Map<string, string>, attempt: string, api = github) {
  await checkTag(tag, sha, true, api);
  const matches: Release[] = [];
  for (let page = 1; ; page++) {
    const releases: Release[] = await api(`releases?per_page=100&page=${page}`);
    matches.push(...releases.filter(r => r.tag_name === tag));
    if (releases.length < 100) break;
  }
  assert(matches.length <= 1, "ambiguous release");
  const draft = { tag_name: tag, target_commitish: sha, name: tag, body, draft: true, prerelease: false };
  const release = matches[0] ?? await api<Release>("releases", "POST", draft);
  const path = `releases/${release.id}`;
  async function remaining(r: Release) {
    assert(Number.isSafeInteger(r.id) && r.id === release.id && r.tag_name === tag && r.name === tag &&
      r.body.replaceAll("\r\n", "\n") === body && r.prerelease === false, "different release or retained artifact");
    // The pre-existing tag determines the target. GitHub can ignore target_commitish.
    const missing = new Map(hashes);
    const files: Asset[] = await api(`${path}/assets?per_page=100`);
    for (const file of files) {
      assert(file.state === "uploaded" && file.digest === `sha256:${missing.get(file.name)}` &&
        missing.delete(file.name), `unexpected or changed asset: ${file.name}`);
    }
    return missing;
  }
  const missing = await remaining(release);
  if (release.draft === false) {
    assert.equal(missing.size, 0, "incomplete public release");
    return;
  }
  assert.equal(release.draft, true);
  for (const name of missing.keys()) await api(`${path}/assets?name=${name}`, "POST", name);
  const refreshed = await api<Release>(path);
  assert(refreshed.draft && (await remaining(refreshed)).size === 0, "draft upload incomplete");
  await gate("publish", sha, "publish", api, attempt);
  await checkTag(tag, sha, true, api);
  const published = await api<Release>(path, "PATCH", { draft: false });
  assert(published.draft === false && (await remaining(published)).size === 0);
  await checkTag(tag, sha, true, api);
}

if (import.meta.main) {
  const [stage] = process.argv.slice(2);
  const { GITHUB_SHA: sha, MODE: mode } = env;
  assert(["prepare", "sign", "publish"].includes(stage) && (mode === "publish" || mode === "rehearsal"));
  assert(env.GITHUB_REPOSITORY === repo && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true");
  assert(env.GITHUB_EVENT_NAME === "workflow_dispatch" && sha && sha === env.APPROVED_SHA &&
    /^[a-f0-9]{40}$/.test(sha) && run("git", "rev-parse", "HEAD") === sha);
  assert(env.GITHUB_RUN_ATTEMPT && (stage === "publish" ? mode === "publish" : env.GITHUB_RUN_ATTEMPT === "1"));
  await gate(stage, sha, mode, github, env.GITHUB_RUN_ATTEMPT);
  const tag = stage === "prepare" ? await prepare(sha, mode) : env.TAG!;
  assert(tag && run("bash", "core/deploy/verify-release.sh", "--source", tag) === "github");
  if (mode === "publish") assert(stable.test(tag));
  else assert.equal(tag, rehearsalTag(tag.slice(1).split("-")[0], sha, env.GITHUB_RUN_ID!));
  if (stage !== "publish") await checkTag(tag, sha, false, github);

  if (stage === "prepare") {
    appendFileSync(env.GITHUB_OUTPUT!, `tag=${tag}\n`);
  } else {
    const { payloads, hashes } = inspect(tag, stage === "publish");
    if (stage === "sign") {
      run("cosign", "sign-blob", "--yes", "--bundle", `${assets}/${bundle}`, `${assets}/SHA256SUMS`);
    }
    run("bash", "core/deploy/verify-release.sh", tag, assets, ...payloads);
    if (stage === "publish") {
      assert(env.ARTIFACT_ID && /^\d+$/.test(env.ARTIFACT_ID));
      const notes = releaseNotes(readFileSync("CHANGELOG.md", "utf8"), tag.slice(1));
      await publish(tag, sha, `${notes}\n\n<!-- ${sha} signed artifact ${env.ARTIFACT_ID} -->`, hashes, env.GITHUB_RUN_ATTEMPT);
    }
  }
}
