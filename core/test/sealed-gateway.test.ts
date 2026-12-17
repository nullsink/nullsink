import { expect, spyOn, test } from "bun:test";
import { hashToken } from "../src/ledger/hash";
import { GATEWAY_ORIGIN, makeSealedGateway } from "../src/sealed-gateway";

const config = { operatorKeyHash: hashToken("staging-operator") };
const auth = { authorization: "Bearer staging-operator" };
const model = "gpt-oss-120b";
const project = "tinfoil-inference/gpt-oss-120b";
const host = "gpt-oss-120b-inf7-0.tinfoil.containers.tinfoil.dev";
const nextHost = host.replace("inf7", "inf8");
const nonce = "1f".repeat(32);
const proofPath = "/.well-known/tinfoil-attestation";
const proofQuery = proofPath + "?nonce=" + nonce + "&enclave=" + host;
const catalogBody = { [model]: { project, hosts: [host] } };
const request = (path: string, init?: RequestInit) =>
  new Request("https://staging.example/sealed-gateway" + path, { headers: auth, ...init });

test("gateway metadata checks operator access and the exact operation before any fetch", async () => {
  let fetches = 0;
  const { handleMetadata } = makeSealedGateway(config, async () => { fetches++; return Response.json(catalogBody); });
  for (const path of ["/catalog", proofQuery]) {
    const invalid: Record<string, string>[] = [{}, { authorization: "Bearer other" }, { ...auth, "x-api-key": "other" }];
    for (const headers of invalid) {
      expect((await handleMetadata(request(path, { headers }))).status).toBe(401);
    }
  }
  for (const path of ["/catalog?target=elsewhere", proofQuery + "&url=elsewhere", proofQuery + "&nonce=" + nonce,
    proofQuery.replace(nonce, "01"), proofQuery.replace(host, host + ":443"), proofQuery.replace(host, "127.0.0.1")]) {
    expect((await handleMetadata(request(path))).status).toBe(400);
  }
  expect((await handleMetadata(request("/other"))).status).toBe(404);
  expect((await handleMetadata(request("/catalog", { method: "POST" }))).status).toBe(404);
  expect(fetches).toBe(0);
});

test("catalog and attestation share one model allowlist and never forward caller secrets", async () => {
  const urls: string[] = [];
  const evidence = new Uint8Array([0x41, 0x00, 0xff]);
  const { handleMetadata, isReplica } = makeSealedGateway(config, async (url, init) => {
    urls.push(url.href);
    expect(url.origin).toBe(GATEWAY_ORIGIN);
    expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    expect(Array.from(new Headers(init.headers))).toEqual([]);
    if (url.pathname === "/catalog") return Response.json({
      [model]: { project, hosts: [host], private: "extra" }, other: { hosts: [nextHost] },
    });
    expect(url.pathname).toBe(proofPath);
    expect(Object.fromEntries(url.searchParams)).toEqual({ nonce, enclave: host });
    return new Response(evidence, { headers: { "set-cookie": "private", server: "private" } });
  });
  const [catalog, allowed] = await Promise.all([handleMetadata(request("/catalog")), isReplica(host)]);
  expect(allowed).toBeTrue();
  expect(await catalog.json()).toEqual(catalogBody);
  expect(await isReplica(nextHost)).toBeFalse();
  expect((await handleMetadata(request(proofQuery.replace(host, nextHost)))).status).toBe(400);
  const proof = await handleMetadata(request(proofQuery, { headers: { ...auth, cookie: "secret", "x-test": "private" } }));
  expect(proof.status).toBe(200);
  expect(proof.headers.get("cache-control")).toBe("no-store");
  expect(proof.headers.has("set-cookie")).toBeFalse();
  expect(proof.headers.has("server")).toBeFalse();
  expect(await proof.bytes()).toEqual(evidence);
  expect(urls).toEqual([GATEWAY_ORIGIN + "/catalog", GATEWAY_ORIGIN + proofQuery]);
});

test("catalog refresh drops removed replicas and fails closed on upstream errors", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(5_000);
  try {
    const responses = [
      Response.json(catalogBody),
      new Response("private", { status: 302, headers: { location: "https://other.invalid" } }),
      Response.json({ [model]: { project, hosts: [nextHost] } }),
    ];
    const gateway = makeSealedGateway(config, async () => responses.shift()!);
    expect(await gateway.isReplica(host)).toBeTrue();
    clock.mockReturnValue(15_000);
    await expect(gateway.isReplica(host)).rejects.toThrow();
    expect(await gateway.isReplica(host)).toBeFalse();
    expect(await gateway.isReplica(nextHost)).toBeTrue();
    expect(responses).toHaveLength(0);
  } finally { clock.mockRestore(); }
});

test("rejects mismatched projects, missing replicas, invalid hosts and oversized catalog responses", async () => {
  for (const response of [
    Response.json({ [model]: { project: project + "-other", hosts: [host] } }),
    Response.json({ [model]: { project, hosts: [] } }),
    Response.json({ [model]: { project, hosts: [host + ".example"] } }),
    Response.json({ [model]: { project, hosts: ["other-inf7-0.tinfoil.containers.tinfoil.dev"] } }),
    new Response(new Uint8Array((2 << 20) + 1)),
  ]) {
    const gateway = makeSealedGateway(config, async () => response);
    expect((await gateway.handleMetadata(request("/catalog"))).status).toBe(502);
  }
});

test("limits simultaneous proof reads and releases a slot after client cancellation", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  let proofs = 0;
  const { handleMetadata } = makeSealedGateway(config, async (url, init) => {
    if (url.pathname === "/catalog") return Response.json(catalogBody);
    proofs++;
    if (proofs === 1) return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    if (proofs === 2) { entered.resolve(); return release.promise; }
    return new Response("over limit", { headers: { "content-length": String((32 << 20) + 1) } });
  });
  const first = new AbortController();
  const a = handleMetadata(request(proofQuery, { signal: first.signal }));
  const b = handleMetadata(request(proofQuery));
  await entered.promise;
  expect((await handleMetadata(request(proofQuery))).status).toBe(503);
  first.abort();
  expect((await a).status).toBe(502);
  expect((await handleMetadata(request(proofQuery))).status).toBe(502);
  release.resolve(new Response("{}"));
  expect((await b).status).toBe(200);
  expect(proofs).toBe(3);
});
