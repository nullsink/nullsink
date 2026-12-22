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

const pickConfig = { ...config, pickApiKey: "dedicated-provider-key" };
const pickPath = "/replica-attestation";
const pickQuery = pickPath + "?nonce=" + nonce;
const pickHeaders = { ...auth, "x-tinfoil-model": model };
const picked = { "x-tinfoil-seal": host, "x-tinfoil-project": project };
const prefix = "ac".repeat(32);
const thirdHost = host.replace("inf7", "inf9");
const pickCatalog = { [model]: { project, hosts: [host, nextHost, thirdHost] } };

test("replica selection requires opt-in, operator authorization and a nonce-bound GET", async () => {
  let fetches = 0;
  const upstream = async () => { fetches++; return Response.json(pickCatalog); };
  const disabled = makeSealedGateway(config, upstream);
  expect((await disabled.handleMetadata(request(pickQuery, { headers: pickHeaders }))).status).toBe(404);
  const { handleMetadata } = makeSealedGateway(pickConfig, upstream);
  expect((await handleMetadata(request(pickPath + "/timestamped", { headers: pickHeaders }))).status).toBe(404);
  expect((await handleMetadata(request(pickQuery, { headers: pickHeaders, method: "POST" }))).status).toBe(404);
  const invalid: Record<string, string>[] = [{ "x-tinfoil-model": model },
    { ...pickHeaders, authorization: "Bearer other" }, { ...pickHeaders, "x-api-key": "conflict" }];
  for (const headers of invalid) {
    expect((await handleMetadata(request(pickQuery, { headers }))).status).toBe(401);
  }
  expect(fetches).toBe(0);
});

test("replica selection rejects malformed routing hints without a credentialed lookup", async () => {
  const calls: string[] = [];
  const { handleMetadata } = makeSealedGateway(pickConfig, async (url, init) => {
    if (url.pathname !== "/catalog" || new Headers(init.headers).has("authorization")) calls.push(url.pathname);
    return Response.json(pickCatalog);
  });
  for (const path of [pickPath, pickPath + "?nonce=01", pickQuery + "&nonce=" + nonce, pickQuery + "&target=elsewhere",
    pickQuery + "&exclude=", pickQuery + "&exclude=" + host + "&exclude=" + nextHost,
    ...[host + "," + host, [host, nextHost, thirdHost].join(","), host.replace("inf7", "inf6"), host + ":443"]
      .map(exclude => pickQuery + "&exclude=" + exclude)]) {
    expect((await handleMetadata(request(path, { headers: pickHeaders }))).status).toBe(400);
  }
  const invalid: Record<string, string>[] = [auth, { ...auth, "x-tinfoil-model": model + "-other" },
    { ...pickHeaders, "x-tinfoil-cache-prefix": prefix.toUpperCase() },
    { ...pickHeaders, "x-tinfoil-cache-prefix": prefix + ", " + prefix }];
  for (const headers of invalid) {
    expect((await handleMetadata(request(pickQuery, { headers }))).status).toBe(400);
  }
  expect(calls).toEqual([]);
});

test("only selection receives the dedicated credential and only approved evidence reaches the operator", async () => {
  const evidence = new Uint8Array([0x41, 0x00, 0xff]);
  const calls: { url: URL; init: RequestInit }[] = [];
  const { handleMetadata } = makeSealedGateway(pickConfig, async (url, init) => {
    calls.push({ url, init });
    if (url.pathname === "/catalog") return Response.json(pickCatalog);
    return new Response(evidence, { headers: {
      ...picked, "set-cookie": "secret", "x-tinfoil-repo": "untrusted", "x-private": "diagnostic",
    } });
  });
  const exclude = [nextHost, thirdHost].join(",");
  const res = await handleMetadata(request(pickQuery + "&exclude=" + exclude, { headers: {
    ...pickHeaders, "x-tinfoil-cache-prefix": prefix, cookie: "secret", "x-forwarded-for": "private",
  } }));
  expect(res.status).toBe(200);
  expect(await res.bytes()).toEqual(evidence);
  expect(Object.fromEntries(res.headers)).toEqual({
    ...picked, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/json",
  });
  const fresh = "be".repeat(32);
  expect((await handleMetadata(request(pickPath + "?nonce=" + fresh, { headers: pickHeaders }))).status).toBe(200);
  expect((await handleMetadata(request(proofQuery))).status).toBe(200);
  const picks = calls.filter(({ url }) => url.pathname === pickPath);
  expect(picks.map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([{ nonce, exclude }, { nonce: fresh }]);
  const expected = { authorization: "Bearer " + pickConfig.pickApiKey, "x-tinfoil-model": model };
  expect(picks.map(({ init }) => Object.fromEntries(new Headers(init.headers)))).toEqual([
    { ...expected, "x-tinfoil-cache-prefix": prefix }, expected,
  ]);
  for (const { url, init } of calls) {
    expect(url.origin).toBe(GATEWAY_ORIGIN);
    expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    if (url.pathname !== pickPath) expect(Array.from(new Headers(init.headers))).toEqual([]);
  }
});

test("invalid, excluded, redirected or oversized selections fail without disclosing provider diagnostics", async () => {
  for (const response of [
    new Response("private", { status: 302, headers: { ...picked, location: "https://other.invalid" } }),
    new Response(null, { headers: picked }),
    new Response("private", { headers: { ...picked, "content-length": String((32 << 20) + 1) } }),
    new Response("private", { headers: { "x-tinfoil-seal": host } }),
    new Response("private", { headers: { "x-tinfoil-project": project } }),
    new Response("private", { headers: { ...picked, "x-tinfoil-project": project + "-other" } }),
    ...[nextHost, host.replace("inf7", "inf6"), host + ".evil", host + ", " + host]
      .map(seal => new Response("private", { headers: { ...picked, "x-tinfoil-seal": seal } })),
  ]) {
    const { handleMetadata } = makeSealedGateway(pickConfig, async url =>
      url.pathname === "/catalog" ? Response.json(pickCatalog) : response);
    const res = await handleMetadata(request(pickQuery + "&exclude=" + nextHost, { headers: pickHeaders }));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("private");
    expect(res.headers.has("location")).toBeFalse();
    expect(res.headers.has("x-tinfoil-seal")).toBeFalse();
  }
});

test.each([false, true])("a canceled pick stops after the shared catalog refresh (exclusions: %p)", async exclude => {
  const started = Promise.withResolvers<void>();
  const catalog = Promise.withResolvers<Response>();
  let picks = 0;
  const { handleMetadata } = makeSealedGateway(pickConfig, async url => {
    if (url.pathname === "/catalog") { started.resolve(); return catalog.promise; }
    picks++;
    return new Response("proof", { headers: picked });
  });
  const stop = new AbortController();
  const pending = handleMetadata(request(pickQuery + (exclude ? "&exclude=" + nextHost : ""),
    { headers: pickHeaders, signal: stop.signal }));
  await started.promise;
  stop.abort();
  catalog.resolve(Response.json(pickCatalog));
  expect((await pending).status).toBe(502);
  expect(picks).toBe(exclude ? 0 : 1);
});

test("replica selection and attestation share proof slots and release them after cancellation", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  let proofs = 0;
  const { handleMetadata } = makeSealedGateway(pickConfig, async (url, init) => {
    if (url.pathname === "/catalog") return Response.json(catalogBody);
    proofs++;
    if (proofs === 1) return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    if (proofs === 2) { entered.resolve(); return release.promise; }
    return new Response("over limit", { headers: { "content-length": String((32 << 20) + 1) } });
  });
  const first = new AbortController();
  const a = handleMetadata(request(pickQuery, { headers: pickHeaders, signal: first.signal }));
  const b = handleMetadata(request(proofQuery));
  await entered.promise;
  expect((await handleMetadata(request(proofQuery))).status).toBe(503);
  expect((await handleMetadata(request(pickQuery, { headers: pickHeaders }))).status).toBe(503);
  first.abort();
  expect((await a).status).toBe(502);
  expect((await handleMetadata(request(proofQuery))).status).toBe(502);
  release.resolve(new Response("{}"));
  expect((await b).status).toBe(200);
  expect(proofs).toBe(3);
});

const label = "R" + "a1".repeat(16);
const pickRequest = (exclude?: string) => request(pickQuery + (exclude ? "&exclude=" + exclude : ""), { headers: pickHeaders });
const selection = (name: string) => new Response("proof", { headers: { ...picked, "x-tinfoil-seal": name } });

test("only issued labels work for proof and exclusions, without DNS or catalog lookup", async () => {
  const calls: string[] = [];
  const gateway = makeSealedGateway(pickConfig, async (url, init) => {
    calls.push(url.href);
    if (url.pathname === proofPath) {
      expect(Array.from(new Headers(init.headers))).toEqual([]);
      return new Response("fresh");
    }
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + pickConfig.pickApiKey);
    return selection(url.searchParams.has("exclude") ? "replacement" : label);
  });
  const proof = request(proofQuery.replace(host, label));
  expect((await gateway.handleMetadata(proof)).status).toBe(400);
  expect((await gateway.handleMetadata(pickRequest(label))).status).toBe(400);
  expect(calls).toEqual([]);
  const pick = await gateway.handleMetadata(pickRequest());
  expect(pick.status).toBe(200);
  expect(pick.headers.get("x-tinfoil-seal")).toBe(label);
  expect(await gateway.isReplica(label.toLowerCase())).toBeFalse();
  expect((await gateway.handleMetadata(proof)).status).toBe(200);
  expect((await gateway.handleMetadata(pickRequest(label))).status).toBe(200);
  expect((await gateway.handleMetadata(pickRequest(label + ",replacement"))).status).toBe(502);
  expect(calls).toEqual([pickQuery, proofQuery.replace(host, label), pickQuery + "&exclude=" + label,
    pickQuery + "&exclude=" + label + "%2Creplacement"].map(path => GATEWAY_ORIGIN + path));
  for (const other of [config, pickConfig, { ...pickConfig, operatorKeyHash: hashToken("other") }]) {
    const isolated = makeSealedGateway(other, async () => selection(label));
    expect(await isolated.isReplica(label)).toBeFalse();
    expect(await isolated.prepareReroute(label, "another")).toBeUndefined();
  }
});

test("labels expire from issuance, survive reissue and evict the oldest at capacity", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1_000);
  try {
    let name = label;
    const gateway = makeSealedGateway(pickConfig, async () => selection(name));
    async function issue(value: string) {
      name = value;
      expect((await gateway.handleMetadata(pickRequest())).status).toBe(200);
    }
    await issue(label);
    for (let i = 0; i < 63; i++) await issue("node" + i);
    clock.mockReturnValue(2_000);
    await issue(label);
    await issue("last");
    expect(await gateway.isReplica("node0")).toBeFalse();
    expect(await gateway.isReplica("node1")).toBeTrue();
    clock.mockReturnValue(301_999);
    expect(await gateway.isReplica(label)).toBeTrue();
    clock.mockReturnValue(302_000);
    expect(await gateway.isReplica(label)).toBeFalse();
    expect((await gateway.handleMetadata(pickRequest(label))).status).toBe(400);
    expect((await gateway.handleMetadata(request(proofQuery.replace(host, label)))).status).toBe(400);
  } finally { clock.mockRestore(); }
});

test("malformed, canceled and wrong-project picks cannot issue labels", async () => {
  for (const name of ["a,b", "a:80", "-a", "a-", "a/b", "a".repeat(64), "a.example", "a b"]) {
    const gateway = makeSealedGateway(pickConfig, async () => selection(name));
    expect((await gateway.handleMetadata(pickRequest())).status).toBe(502);
    expect(await gateway.isReplica(name)).toBeFalse();
  }
  for (const abort of [false, true]) {
    const controller = new AbortController();
    const gateway = makeSealedGateway(pickConfig, async () => {
      const reply = selection(label);
      if (abort) controller.abort();
      else reply.headers.set("x-tinfoil-project", "another");
      return reply;
    });
    expect((await gateway.handleMetadata(request(pickQuery, { signal: controller.signal, headers: pickHeaders }))).status).toBe(502);
    expect(await gateway.isReplica(label)).toBeFalse();
  }
});
