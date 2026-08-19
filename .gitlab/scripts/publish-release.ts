#!/usr/bin/env bun
// Upload immutable release files to Generic Packages, then create/update a GitLab Release whose public
// direct asset paths remain stable for deploy/lib.sh.
import { readFileSync } from "node:fs";

const tag = process.argv[2];
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? "")) {
  throw new Error(`expected a stable vMAJOR.MINOR.PATCH tag, got ${JSON.stringify(tag)}`);
}

const api = process.env.CI_API_V4_URL;
const projectId = process.env.CI_PROJECT_ID;
const projectUrl = process.env.CI_PROJECT_URL;
const sha = process.env.CI_COMMIT_SHA;
const token = process.env.CI_JOB_TOKEN;
for (const [name, value] of Object.entries({ api, projectId, projectUrl, sha, token })) {
  if (!value) throw new Error(`${name} is required`);
}

const assets = [
  "nullsink-ledger-linux-x64",
  "nullsink-proxy-linux-x64",
  "nullsink-payments-linux-x64",
  "nsk-linux-x64",
  `deploy-${tag}.tar.gz`,
  `nullsink-node-box-${tag}.tar.gz`,
  `nullsink-ui-${tag}.tar.gz`,
  "bootstrap-gitlab-release.sh",
  "SHA256SUMS",
  "SHA256SUMS.sigstore.json",
];
const headers = { "JOB-TOKEN": token! };
const packageRoot = `${api}/projects/${projectId}/packages/generic/nullsink/${encodeURIComponent(tag)}`;

async function checked(response: Response, action: string) {
  if (!response.ok) throw new Error(`${action}: ${response.status} ${await response.text()}`);
  return response;
}

for (const asset of assets) {
  const url = `${packageRoot}/${encodeURIComponent(asset)}`;
  const existing = await fetch(url, { method: "HEAD", headers });
  if (existing.ok) {
    console.log(`package already contains ${asset}; keeping immutable copy`);
    continue;
  }
  if (existing.status !== 404) await checked(existing, `checking ${asset}`);
  await checked(await fetch(url, { method: "PUT", headers, body: Bun.file(asset) }), `uploading ${asset}`);
}

const version = tag.slice(1);
const changelog = readFileSync("CHANGELOG.md", "utf8");
const start = changelog.indexOf(`## [${version}]`);
if (start < 0) throw new Error(`CHANGELOG.md has no ${version} section`);
const end = changelog.indexOf("\n## [", start + 4);
const notes = changelog.slice(start, end < 0 ? undefined : end).trim();
const releaseEndpoint = `${api}/projects/${projectId}/releases`;
const releaseUrl = `${releaseEndpoint}/${encodeURIComponent(tag)}`;
const releaseBody = { name: tag, tag_name: tag, ref: sha, description: notes };
const existingRelease = await fetch(releaseUrl, { headers });
if (existingRelease.ok) {
  await checked(await fetch(releaseUrl, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ name: tag, description: notes }),
  }), `updating release ${tag}`);
} else {
  if (existingRelease.status !== 404) await checked(existingRelease, `checking release ${tag}`);
  await checked(await fetch(releaseEndpoint, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(releaseBody),
  }), `creating release ${tag}`);
}

const linksUrl = `${releaseUrl}/assets/links`;
const linksResponse = await checked(await fetch(linksUrl, { headers }), "listing release links");
const links = await linksResponse.json() as Array<{ id: number; name: string }>;
for (const asset of assets) {
  const body = {
    name: asset,
    url: `${packageRoot}/${encodeURIComponent(asset)}`,
    direct_asset_path: `/${asset}`,
    link_type: "package",
  };
  const existing = links.find((link) => link.name === asset);
  const endpoint = existing ? `${linksUrl}/${existing.id}` : linksUrl;
  await checked(await fetch(endpoint, {
    method: existing ? "PUT" : "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), `${existing ? "updating" : "creating"} release link ${asset}`);
}

console.log(`published ${tag}: ${projectUrl}/-/releases/${tag}`);
