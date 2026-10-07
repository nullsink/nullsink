import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const publisher = fileURLToPath(new URL("../../.gitlab/scripts/publish-release.ts", import.meta.url));
const assets = [
  "nullsink-ledger-linux-x64", "nullsink-proxy-linux-x64", "nullsink-payments-linux-x64", "nsk-linux-x64",
  "deploy-v1.24.0.tar.gz", "nullsink-node-box-v1.24.0.tar.gz", "nullsink-ui-v1.24.0.tar.gz",
  "bootstrap-gitlab-release.sh", "SHA256SUMS", "SHA256SUMS.sigstore.json",
];
type Call = { method: string; path: string; asset?: string };

// Intercept every request in an isolated process running the actual publisher. No credentials, server,
// network access, or package registry are used. HEAD support reproduces the former unchecked retry path.
const preload = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
const remote = JSON.parse(readFileSync("remote.json", "utf8"));
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname !== "release.invalid") throw new Error("unexpected external request");
  const method = init.method ?? "GET";
  const path = url.pathname;
  const packageFile = path.includes("/packages/generic/");
  const asset = packageFile ? decodeURIComponent(path.split("/").at(-1)) : undefined;
  appendFileSync("calls.jsonl", JSON.stringify({ method, path, asset }) + "\n");
  if (packageFile) {
    if (method === "GET" || method === "HEAD") {
      if (asset === process.env.TEST_HTTP_ERROR) return new Response("unavailable", { status: 503 });
      return Object.hasOwn(remote, asset)
        ? new Response(method === "HEAD" ? null : remote[asset])
        : new Response(null, { status: 404 });
    }
    if (method === "PUT") {
      if (Object.hasOwn(remote, asset)) throw new Error("attempted to replace an existing asset");
      const bytes = await new Response(init.body).text();
      if (bytes !== readFileSync(asset, "utf8")) throw new Error("unexpected uploaded bytes");
      remote[asset] = bytes;
      return new Response(null, { status: 201 });
    }
  }
  if (path.endsWith("/assets/links")) {
    if (method === "GET") return Response.json([]);
    if (method === "POST") return Response.json({}, { status: 201 });
  }
  if (path.endsWith("/releases/v1.24.0") && method === "GET") return new Response(null, { status: 404 });
  if (path.endsWith("/releases") && method === "POST") return Response.json({}, { status: 201 });
  throw new Error("unexpected request " + method + " " + path);
};
`;

function run(existing: string[], options: { conflict?: string; httpError?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "nullsink-release-publish-"));
  try {
    const contents = Object.fromEntries(assets.map((asset) => [asset, `candidate bytes for ${asset}\n`]));
    for (const [asset, bytes] of Object.entries(contents)) writeFileSync(join(directory, asset), bytes);
    const remote = Object.fromEntries(existing.map((asset) => [asset, contents[asset]]));
    if (options.conflict) remote[options.conflict] = "bytes from an earlier publication attempt\n";
    writeFileSync(join(directory, "remote.json"), JSON.stringify(remote));
    writeFileSync(join(directory, "CHANGELOG.md"), "## [1.24.0]\n\nSynthetic release notes.\n");
    writeFileSync(join(directory, "preload.ts"), preload);
    writeFileSync(join(directory, "calls.jsonl"), "");
    const result = Bun.spawnSync([process.execPath, "--preload", join(directory, "preload.ts"), publisher, "v1.24.0"], {
      cwd: directory,
      env: {
        ...process.env,
        CI_API_V4_URL: "https://release.invalid/api/v4", CI_PROJECT_ID: "1",
        CI_PROJECT_URL: "https://release.invalid/project", CI_COMMIT_SHA: "a".repeat(40),
        CI_JOB_TOKEN: "synthetic-not-a-credential", TEST_HTTP_ERROR: options.httpError ?? "",
      },
      stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    const calls = readFileSync(join(directory, "calls.jsonl"), "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as Call);
    return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString(), calls };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, existing] of [
  ["new release", []],
  ["identical partial retry", [assets[0], assets[4], "SHA256SUMS"]],
  ["identical complete retry", assets],
] as const) {
  test(`publication accepts ${name} and uploads only missing files`, () => {
    const result = run([...existing]);
    expect(result.exitCode, result.output).toBe(0);
    const expectedUploads = assets.filter((asset) => !(existing as readonly string[]).includes(asset));
    const uploads = result.calls.filter((call) => call.method === "PUT" && call.asset);
    expect(uploads.map((call) => call.asset)).toEqual(expectedUploads);
    const firstWrite = result.calls.findIndex((call) => ["PUT", "POST"].includes(call.method));
    expect(result.calls.slice(0, firstWrite).filter((call) => call.asset).map((call) => call.asset)).toEqual(assets);
    expect(result.calls.some((call) => call.method === "POST" && call.path.endsWith("/releases"))).toBe(true);
  });
}

test("a prior manifest cannot be combined with a fresh signature on retry", () => {
  // Earlier missing assets must not be uploaded before the later conflicting manifest is detected.
  const result = run(["SHA256SUMS"], { conflict: "SHA256SUMS" });
  expect(result.exitCode, result.output).not.toBe(0);
  expect(result.calls.some((call) => call.asset === "SHA256SUMS")).toBe(true);
  expect(result.calls.filter((call) => ["PUT", "POST"].includes(call.method))).toEqual([]);
});

test("an existing-package HTTP error fails before any package or release write", () => {
  const result = run([], { httpError: "SHA256SUMS" });
  expect(result.exitCode, result.output).not.toBe(0);
  expect(result.output).toContain("503");
  expect(result.calls.filter((call) => ["PUT", "POST"].includes(call.method))).toEqual([]);
});
