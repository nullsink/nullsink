import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import type { RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { priceUsage } from "../src/cost";
import { openDb } from "../src/ledger/db";
import { hashToken } from "../src/ledger/hash";
import { makeLedgerSocketClient } from "../src/ledger/client";
import type { GatewayLedgerPort, MeteringLedgerPort } from "../src/ledger/port";
import { createLedgerHandler } from "../src/ledger/server";
import * as metrics from "../src/metrics";
import { makeSealedGateway } from "../src/sealed-gateway";
import { sealedHoldMicros } from "../src/sealed-pricing";
import { makeSealedChat } from "../src/sealed-tinfoil";
import { drainInflight } from "../src/shutdown";

const operatorKey = "operator-test-only";
const router = "https://inference.tinfoil.sh";
const path = "/v1/chat/completions";
const keyHeader = "ehbp-encapsulated-key";
const nonceHeader = "ehbp-response-nonce";
const x25519Key = "a1".repeat(32);
const hybridKey = "c3".repeat(1120);
const cachePrefix = "d4".repeat(32);
const nonce = "b2".repeat(32);
const outputHeader = "x-nullsink-max-output-tokens";
const usageHeader = "x-tinfoil-usage-metrics";
const gatewayReport = "prompt=40,completion=10,total=50";
const taggedReport = gatewayReport + ",model=gpt-oss-120b";
const report = taggedReport + ",cost_usd=0.000012";
const actual = priceUsage("gpt-oss-120b", { input_tokens: 40, output_tokens: 10 });
const config = { operatorKeyHash: hashToken(operatorKey), apiKey: "provider-test-only", maxBodyBytes: 64, timeoutMs: 5_000 };

function sealedUsageSince(before: metrics.MetricsSnapshot) {
  const current = metrics.snapshot().sealedUsage;
  return {
    dispatched: current.dispatched - before.sealedUsage.dispatched,
    reports: current.reported.count - before.sealedUsage.reported.count,
    micros: current.reported.micros - before.sealedUsage.reported.micros,
  };
}

// Syntactically framed test bytes, deliberately invalid as UTF-8. The SDK, not the relay, authenticates frames.
const frame = Uint8Array.from([0, 0, 0, 18, 0xff, 0x80, ...new Uint8Array(16)]);
const tagOnly = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.alloc(16)]);

function input(overrides: { headers?: Record<string, string | null>; body?: RequestInit["body"]; signal?: AbortSignal } = {}) {
  const headers = new Headers({
    authorization: `Bearer ${operatorKey}`,
    "content-type": "application/json",
    "x-tinfoil-enclave-url": router,
    [keyHeader]: x25519Key,
  });
  for (const [name, value] of Object.entries(overrides.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Request("https://nullsink.invalid/sealed" + path, {
    method: "POST", headers, body: overrides.body ?? frame, signal: overrides.signal,
  });
}

const servers: http.Server[] = [];
const stores: ReturnType<typeof openDb>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  for (const store of stores.splice(0)) store.db.close();
});

function loopbackCert() {
  const dir = mkdtempSync(join(tmpdir(), "sealed-test-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: dir, stdio: "ignore" });
    return { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type FixtureLedger = MeteringLedgerPort & GatewayLedgerPort;
async function fixture(serve: http.RequestListener, options: {
  credit?: number;
  ledger?: (local: FixtureLedger) => FixtureLedger;
  ceiling?: number;
  timeoutMs?: number;
  shutdownSignal?: AbortSignal;
  isReplica?: (host: string) => Promise<boolean>;
  prepareReroute?: ReturnType<typeof makeSealedGateway>["prepareReroute"];
  observeResponse?: (res: http.IncomingMessage) => void;
  tls?: ReturnType<typeof loopbackCert>;
} = {}) {
  const server = options.tls ? https.createServer(options.tls, serve) : http.createServer(serve);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind to TCP");
  const origin = `${options.tls ? "https" : "http"}://127.0.0.1:${address.port}`;
  const destinations: string[] = [];
  function dial(url: URL, requestOptions: RequestOptions, callback: (response: http.IncomingMessage) => void) {
    destinations.push(url.href);
    const local = new URL(url.pathname, origin);
    const transport = { ...requestOptions, protocol: local.protocol, agent: false as const };
    function received(res: http.IncomingMessage) {
      options.observeResponse?.(res);
      callback(res);
    }
    if (options.tls) return https.request(local, { ...transport, ca: options.tls.cert }, received);
    return http.request(local, transport, received);
  }
  const store = openDb(":memory:");
  stores.push(store);
  const hold = sealedHoldMicros();
  store.credit(config.operatorKeyHash, options.credit ?? hold);
  if (options.isReplica) store.db.run("INSERT INTO gateway_allowance (singleton, ceiling) VALUES (1, ?)", [options.ceiling ?? 2]);
  const handleLedger = createLedgerHandler(store);
  const local = makeLedgerSocketClient({
    path: "/unused", sessionId: crypto.randomUUID(), gateway: Boolean(options.isReplica),
    fetch: (url, init) => handleLedger(new Request(url, init)),
  });
  await local.startSession();
  const balances = options.ledger?.(local) ?? local;
  const inflight = new Set<(reason?: "drain") => Promise<void>>();
  return {
    handle: makeSealedChat({ ...config, timeoutMs: options.timeoutMs ?? config.timeoutMs, balances, inflight,
      ...(options.isReplica ? { route: "gateway" as const, isReplica: options.isReplica,
        prepareReroute: options.prepareReroute ?? testGateway().prepareReroute } : { route: "router" as const }),
      shutdownSignal: options.shutdownSignal }, dial),
    destinations, hold, inflight, balance: () => store.getBalance(config.operatorKeyHash),
    allowance: () => store.db.query("SELECT * FROM gateway_allowance_status").get(),
    openHolds: () => store.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM holds").get()?.count,
  };
}

const replicas = ["gpt-oss-120b-0.tinfoil.containers.tinfoil.dev", "gpt-oss-120b-1.tinfoil.containers.tinfoil.dev"];
const isReplica = async (host: string) => replicas.includes(host);
const model = "gpt-oss-120b";
const project = "tinfoil-inference/" + model;
const labelA = "A" + "a1".repeat(16);
const labelB = "B" + "b2".repeat(16);
function testGateway() {
  return makeSealedGateway({ operatorKeyHash: config.operatorKeyHash, pickApiKey: config.apiKey }, async url => {
    if (url.pathname === "/catalog") return Response.json({ [model]: { project, hosts: replicas } });
    if (url.pathname === "/replica-attestation") {
      return new Response("proof", { headers: { "x-tinfoil-seal": labelA, "x-tinfoil-project": project } });
    }
    return new Response("fresh proof");
  });
}

function metadata(path: string) {
  return new Request("https://nullsink.invalid/sealed-gateway/" + path + "?nonce=" + nonce, {
    headers: { authorization: "Bearer " + operatorKey, "x-tinfoil-model": model },
  });
}
function gatewayInput(replica: string, headers: Record<string, string | null> = {}, signal?: AbortSignal) {
  return input({ signal, headers: {
    [outputHeader]: "1024", "x-tinfoil-seal": replica, "x-tinfoil-enclave-url": `https://${replica}`, "x-tinfoil-model": "gpt-oss-120b", ...headers,
  } });
}

for (const route of ["router", "gateway"] as const) {
  test(`${route} admits only X25519 and MLKEM768-X25519 encapsulations before reserving credit`, async () => {
    let holds = 0;
    const received: (string | string[] | undefined)[] = [];
    const f = await fixture((req, res) => {
      received.push(req.headers[keyHeader]);
      res.writeHead(200, { [nonceHeader]: nonce, [usageHeader]: report });
      res.end(frame);
    }, {
      credit: 2 * sealedHoldMicros(), isReplica: route === "gateway" ? isReplica : undefined,
      ledger: local => ({ ...local,
        openHold: (...args) => { holds++; return local.openHold(...args); },
        openGatewayHold: (...args) => { holds++; return local.openGatewayHold(...args); },
      }),
    });
    const send = (key: string) => f.handle(route === "gateway"
      ? gatewayInput(replicas[0], { [keyHeader]: key }) : input({ headers: { [keyHeader]: key } }));
    for (const key of [
      x25519Key.slice(1), x25519Key + "0", x25519Key.toUpperCase(), x25519Key + ", " + x25519Key,
      hybridKey.slice(1), hybridKey + "0", hybridKey.toUpperCase(), hybridKey.slice(1) + "g",
      "ab".repeat(1216), // The hybrid public key is longer than the request encapsulation.
    ]) expect((await send(key)).status).toBe(400);
    expect(holds).toBe(0);
    expect(f.destinations).toEqual([]);
    for (const key of [x25519Key, hybridKey]) {
      const res = await send(key);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(frame);
    }
    expect(received).toEqual([x25519Key, hybridKey]);
    expect(holds).toBe(2);
    expect(f.balance()).toBe(2 * (f.hold - actual));
  });
}

test("gateway admission authenticates, binds both routing headers to the pilot catalog, and fails closed before a hold", async () => {
  let lookups = 0;
  let holds = 0;
  const f = await fixture((_req, res) => res.end(), {
    isReplica: async host => {
      lookups++;
      if (host === "catalog-down.example") throw new Error("unavailable");
      return isReplica(host);
    },
    ledger: local => ({ ...local,
      openGatewayHold: (...args) => { holds++; return local.openGatewayHold(...args); },
    }),
  });
  expect((await f.handle(gatewayInput(replicas[0], { authorization: null }))).status).toBe(401);
  expect(lookups).toBe(0);
  const invalidHeaders: Record<string, string | null>[] = [
    { "x-tinfoil-model": "another-model" }, { "x-tinfoil-model": null }, { "x-tinfoil-seal": null },
    { "x-tinfoil-enclave-url": `https://${replicas[1]}` }, { "x-tinfoil-cache-prefix": "plain-text" },
    { "x-tinfoil-cache-prefix": hybridKey },
    ...[null, "", "0", "01", "-1", "+1", "1.0", "1e2", "1025", "9999999", "2, 2", "2, 3"].map(value => ({ [outputHeader]: value })),
    { "x-tinfoil-max-output-tokens": "10" }, { "x-tinfoil-completion-count": "5" },
    { "x-tinfoil-request-usage-metrics": "false" }, { [usageHeader]: report }, { [usageHeader]: "" },
  ];
  for (const headers of invalidHeaders) expect((await f.handle(gatewayInput(replicas[0], headers))).status).toBe(400);
  expect(lookups).toBe(0);
  expect((await f.handle(gatewayInput("off-catalog.example"))).status).toBe(400);
  expect((await f.handle(gatewayInput("catalog-down.example"))).status).toBe(503);
  expect(holds).toBe(0);
  expect(f.destinations).toEqual([]);
});

for (const [receipt, replyType] of [
  ["header", "stream"], ["trailer", "stream"], ["absent", "stream"], ["absent", "buffered"],
] as const) {
  test(`gateway settles the 412 with ${receipt} receipt before a separately funded ${replyType} retry`, async () => {
    const zero = "prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0";
    const before = metrics.snapshot();
    const attempts: string[] = [];
    const settled: [string, number][] = [];
    const received: http.IncomingHttpHeaders[] = [];
    const f = await fixture((req, res) => {
      received.push(req.headers);
      if (req.headers["x-tinfoil-seal"] === replicas[0]) {
        res.writeHead(412, {
          "x-tinfoil-seal": replicas[1], "location": "https://ignored.example", "set-cookie": "canary",
          ...(receipt === "header" ? { [usageHeader]: zero } : receipt === "trailer" ? { trailer: usageHeader } : {}),
        });
        if (receipt === "trailer") res.addTrailers({ [usageHeader]: zero });
        res.end("private provider diagnostic");
      } else if (replyType === "buffered") {
        res.writeHead(200, { [nonceHeader]: nonce, "content-type": "application/json", [usageHeader]: gatewayReport });
        res.end(frame);
      } else {
        res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream", trailer: usageHeader });
        res.write(frame);
        res.addTrailers({ [usageHeader]: gatewayReport + ",cached_prompt_tokens=35,uncached_prompt_tokens=5" });
        res.end();
      }
    }, { isReplica, ledger: local => ({ ...local,
      openGatewayHold: (hash, amount, id) => { attempts.push(id); expect(amount).toBe(sealedHoldMicros()); return local.openGatewayHold(hash, amount, id); },
      settleGatewayHold: (id, debit, outcome) => { settled.push([id, debit]); return local.settleGatewayHold(id, debit, outcome); },
    }) });
    const reroute = await f.handle(gatewayInput(replicas[0], {
      [outputHeader]: "256",
      "x-tinfoil-cache-prefix": cachePrefix, cookie: "caller-cookie", "x-forwarded-host": "unused.example",
    }));
    expect(reroute.status).toBe(412);
    expect(reroute.headers.get("x-tinfoil-seal")).toBe(replicas[1]);
    for (const h of [usageHeader, nonceHeader, "location", "set-cookie"]) expect(reroute.headers.get(h)).toBeNull();
    expect(await reroute.text()).toBe("");
    expect(f.openHolds()).toBe(0);
    expect(f.balance()).toEqual(f.hold);
    expect(settled).toEqual([[attempts[0], 0]]);
    expect(received[0]).toMatchObject({
      authorization: `Bearer ${config.apiKey}`, "x-tinfoil-model": "gpt-oss-120b", "x-tinfoil-completion-count": "1",
      "x-tinfoil-max-output-tokens": "256", "x-tinfoil-request-usage-metrics": "true", "x-tinfoil-cache-prefix": cachePrefix,
      "x-tinfoil-enclave-url": `https://${replicas[0]}`, "x-tinfoil-seal": replicas[0],
    });
    expect(received[0].cookie).toBeUndefined();
    expect(received[0]["x-forwarded-host"]).toBeUndefined();
    const reply = await f.handle(gatewayInput(replicas[1], { [outputHeader]: "256" }));
    expect(received[1]["x-tinfoil-max-output-tokens"]).toBe("256");
    for (const headers of received) expect(headers[outputHeader]).toBeUndefined();
    expect(reply.status).toBe(200);
    expect(Buffer.from(await reply.arrayBuffer())).toEqual(Buffer.from(frame));
    expect(new Set(attempts).size).toBe(2);
    expect(settled).toEqual([[attempts[0], 0], [attempts[1], actual]]);
    expect(f.allowance()).toMatchObject({ active: 0, unresolved: Number(receipt === "absent"), fault: 0 });
    expect(f.balance()).toBe(f.hold - actual);
    expect(f.openHolds()).toEqual(0);
    expect(f.destinations).toEqual(Array(2).fill("https://inference-gateway.tinfoil.sh" + path));
    expect(sealedUsageSince(before)).toEqual({ dispatched: 2, reports: receipt === "absent" ? 1 : 2, micros: actual });
    expect((metrics.snapshot().sealedRefunds.gateway_reroute ?? 0) - (before.sealedRefunds.gateway_reroute ?? 0)).toBe(Number(receipt === "absent"));
  });
}

test("two receipt-free reroutes consume both units even with enough credit for the next attempt", async () => {
  const f = await fixture((req, res) => {
    const next = req.headers["x-tinfoil-seal"] === replicas[0] ? replicas[1] : replicas[0];
    res.writeHead(412, { "x-tinfoil-seal": next });
    res.end();
  }, { isReplica, ceiling: 2 });
  for (const replica of replicas) {
    expect((await f.handle(gatewayInput(replica))).status).toBe(412);
    expect(f.balance()).toBe(f.hold);
    expect(f.openHolds()).toBe(0);
  }
  const denied = await f.handle(gatewayInput(replicas[0]));
  expect(denied.status).toBe(503);
  expect(denied.headers.get("x-should-retry")).toBe("false");
  expect(denied.headers.has("x-tinfoil-seal")).toBe(false);
  expect(f.allowance()).toEqual({ ceiling: 2, remaining: 0, active: 0, unresolved: 2, fault: 0, rejected: 1 });
  expect(f.balance()).toBe(f.hold);
  expect(f.inflight.size).toBe(0);
  expect(f.destinations).toHaveLength(2);
});

test("drain during admission settles only a confirmed hold and returns an unsent unit", async () => {
  for (const blocked of [false, true]) {
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const shutdown = new AbortController();
    const settlements: string[] = [];
    const f = await fixture((_req, res) => res.end(), {
      isReplica, shutdownSignal: shutdown.signal,
      ledger: local => ({ ...local,
        async openGatewayHold(...args) {
          const result = blocked ? "blocked" : await local.openGatewayHold(...args);
          pending.resolve();
          await release.promise;
          return result;
        },
        settleGatewayHold(id, amount, disposition) {
          settlements.push(disposition);
          return local.settleGatewayHold(id, amount, disposition);
        },
      }),
    });
    const result = f.handle(gatewayInput(replicas[0]));
    await pending.promise;
    shutdown.abort();
    const drain = Promise.all([...f.inflight].map(fn => fn()));
    release.resolve();
    expect((await result).status).toBe(503);
    await drain;
    expect(settlements).toEqual(blocked ? [] : ["unsent"]);
    expect(f.allowance()).toMatchObject({ remaining: 2, active: 0, unresolved: 0, fault: 0 });
    expect(f.inflight.size).toBe(0);
    expect(f.balance()).toBe(f.hold);
    expect(f.destinations).toHaveLength(0);
  }
});

test("concurrent gateway calls keep independent limits and reserve the full hold even at one token", async () => {
  const before = metrics.snapshot();
  const seen: string[] = [];
  const holds: number[] = [];
  const f = await fixture((req, res) => {
    const limit = String(req.headers["x-tinfoil-max-output-tokens"]);
    seen.push(limit);
    // A one-token prompt and one-token reply round to zero, still a valid report.
    const prompt = limit === "1" ? 1 : 40;
    res.writeHead(200, { [nonceHeader]: nonce, "content-type": "application/json",
      [usageHeader]: `prompt=${prompt},completion=${limit},total=${prompt + Number(limit)}` });
    res.end(frame);
  }, { isReplica, credit: 2 * sealedHoldMicros(), ledger: local => ({ ...local,
    openGatewayHold: (hash, amount, id) => { holds.push(amount); return local.openGatewayHold(hash, amount, id); },
  }) });
  await Promise.all(["1", "1024"].map(async limit => {
    const reply = await f.handle(gatewayInput(replicas[0], { [outputHeader]: limit }));
    expect(reply.status).toBe(200);
    await reply.arrayBuffer();
  }));
  expect(seen.sort()).toEqual(["1", "1024"]);
  expect(holds).toEqual([20_275, 20_275]);
  expect(f.openHolds()).toBe(0);
  expect(f.balance()).toBe(2 * f.hold - 620);
  expect(f.allowance()).toMatchObject({ remaining: 2, active: 0, unresolved: 0 });
  expect(sealedUsageSince(before)).toEqual({ dispatched: 2, reports: 2, micros: 620 });
  expect(metrics.snapshot().sealedRefunds).toEqual(before.sealedRefunds);
});

test("gateway masks oversized, same-host, off-catalog and conflicting-receipt reroutes", async () => {
  const zero = "prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0";
  for (const [next, size, conflicting] of [
    [replicas[1], 65_537, false], [replicas[0], 0, false], ["off-catalog.example", 0, false], [replicas[1], 0, true],
  ] as const) {
    const f = await fixture((_req, res) => {
      res.writeHead(412, { "x-tinfoil-seal": next, ...(conflicting ? { [usageHeader]: zero, trailer: usageHeader } : {}) });
      if (conflicting) res.addTrailers({ [usageHeader]: report });
      res.end(Buffer.alloc(size));
    }, { isReplica });
    const reply = await f.handle(gatewayInput(replicas[0]));
    expect(reply.status).toBe(conflicting ? 503 : 502);
    expect(reply.headers.has("x-tinfoil-seal")).toBe(false);
    expect(f.balance()).toBe(f.hold);
    expect(f.openHolds()).toBe(0);
    if (conflicting) expect((await f.handle(gatewayInput(replicas[1]))).status).toBe(503);
    expect(f.destinations).toHaveLength(1);
  }
});

test("a buffered gateway reply settles its header receipt and strips provider headers", async () => {
  const before = metrics.snapshot();
  const f = await fixture((req, res) => {
    expect(req.headers[usageHeader]).toBeUndefined();
    res.writeHead(200, {
      [nonceHeader]: nonce, [usageHeader]: "prompt=74,completion=53,total=127", "content-type": "application/json; charset=utf-8",
      "x-tinfoil-seal": replicas[1], "set-cookie": "canary",
    });
    res.end(frame);
  }, { isReplica });
  const reply = await f.handle(gatewayInput(replicas[0], { [outputHeader]: "53" }));
  expect(reply.status).toBe(200);
  expect(reply.headers.get(nonceHeader)).toBe(nonce);
  for (const name of [usageHeader, "x-tinfoil-seal", "set-cookie"]) expect(reply.headers.has(name)).toBe(false);
  expect(Buffer.from(await reply.arrayBuffer())).toEqual(Buffer.from(frame));
  expect(f.openHolds()).toBe(0);
  expect(f.balance()).toBe(f.hold - 42);
  expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 1, micros: 42 });
});

test("gateway settles once and pauses on conflicting, misplaced or over-limit receipts", async () => {
  const split = gatewayReport + ",cached_prompt_tokens=35,uncached_prompt_tokens=5";
  for (const [type, header, trailers, debit, limit = "10"] of [
    ["application/json", gatewayReport, [], actual],
    ["application/json", taggedReport, [], actual],
    ["text/event-stream", undefined, [split], actual],
    ["text/event-stream", undefined, [split + ",model=gpt-oss-120b"], actual],
    ["application/json", gatewayReport + ",model=other", [], 0],
    ["application/json", taggedReport + ",other_cost_usd=0", [], 0],
    ["application/json", [taggedReport, taggedReport], [], 0],
    ["text/event-stream", taggedReport, [taggedReport], 0],
    ["text/event-stream", undefined, [taggedReport, gatewayReport], 0],
    ["text/event-stream", undefined, [taggedReport, taggedReport], 0],
    ["text/event-stream", taggedReport, [], 0],
    ["application/json", undefined, [taggedReport], 0],
    // All these receipts report 10 output tokens. A full quote must obey the cap
    // even where a counts-only report would be ineligible (e.g. an SSE header).
    ["application/json", gatewayReport, [], 0, "9"],
    ["application/json", report, [], 0, "9"],
    ["text/event-stream", report, [], 0, "9"],
    ["text/event-stream", undefined, [gatewayReport, gatewayReport], 0, "9"],
    ["text/event-stream", undefined, [report], 0, "9"],
    ["application/json", "prompt=131072,completion=1,total=131073,model=gpt-oss-120b,cost_usd=0.0196614", [], 0],
    ["Text/Event-Stream; charset=utf-8", undefined, [gatewayReport, gatewayReport], actual],
    ["text/event-stream", undefined, [gatewayReport, "prompt=11,completion=3,total=14"], 0],
    ["text/event-stream", report, [gatewayReport], 0],
    ["text/event-stream", gatewayReport, [], 0],
    ["application/json", undefined, [gatewayReport], 0],
    ["text/plain", gatewayReport, [], 0],
    [undefined, gatewayReport, [], 0],
  ] as const) {
    const settled: number[] = [];
    const before = metrics.snapshot();
    const f = await fixture((_req, res) => {
      res.writeHead(200, { [nonceHeader]: nonce, ...(type ? { "content-type": type } : {}),
        ...(header ? { [usageHeader]: typeof header === "string" ? header : [...header] } : {}),
        ...(trailers.length ? { trailer: usageHeader } : {}) });
      res.write(frame);
      if (trailers.length) res.addTrailers({ [usageHeader]: [...trailers] });
      res.end();
    }, { isReplica, ledger: local => ({ ...local,
      settleGatewayHold: (id, amount, outcome) => { settled.push(amount); return local.settleGatewayHold(id, amount, outcome); },
    }) });
    const reply = await f.handle(gatewayInput(replicas[0], { [outputHeader]: limit }));
    const body = new Uint8Array(await reply.arrayBuffer());
    expect(settled).toEqual([debit]);
    expect(f.balance()).toBe(f.hold - debit);
    expect(f.openHolds()).toBe(0);
    expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: Number(debit > 0), micros: debit });
    if (debit) {
      expect(reply.status).toBe(200);
      expect(body).toEqual(frame);
      expect(reply.headers.has(usageHeader)).toBe(false);
      expect(f.allowance()).toMatchObject({ remaining: 2, active: 0, unresolved: 0, fault: 0 });
      // A paused relay would reject this before validation with HTTP 503.
      expect((await f.handle(gatewayInput(replicas[1], { [keyHeader]: null }))).status).toBe(400);
    } else {
      expect(f.allowance()).toMatchObject({ active: 0, unresolved: 1, fault: 1 });
      expect(metrics.snapshot().sealedRefunds.invalid_report).toBe((before.sealedRefunds.invalid_report ?? 0) + 1);
      expect((await f.handle(gatewayInput(replicas[1]))).status).toBe(503);
    }
    expect(f.destinations).toHaveLength(1);
  }
});

test.each([gatewayReport, taggedReport])("ineligible responses refund and pause for %s", async receipt => {
  for (const [route, status, responseNonce, encoding] of [
    ["router", 200, nonce], ["gateway", 200, ""], ["gateway", 200, nonce, "gzip"],
    ["gateway", 400, nonce], ["gateway", 412, ""],
  ] as const) {
    const before = metrics.snapshot();
    const f = await fixture((_req, res) => {
      res.writeHead(status, { [usageHeader]: receipt, "content-type": "application/json", "x-tinfoil-seal": replicas[1],
        ...(responseNonce ? { [nonceHeader]: responseNonce } : {}), ...(encoding ? { "content-encoding": encoding } : {}) });
      res.end(frame);
    }, { isReplica: route === "gateway" ? isReplica : undefined });
    const request = () => route === "gateway" ? gatewayInput(replicas[0]) : input();
    await (await f.handle(request())).arrayBuffer();
    expect(f.balance()).toBe(f.hold);
    expect(f.openHolds()).toBe(0);
    expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 0, micros: 0 });
    expect(metrics.snapshot().sealedRefunds.invalid_report).toBe((before.sealedRefunds.invalid_report ?? 0) + 1);
    expect((await f.handle(request())).status).toBe(503);
    expect(f.destinations).toHaveLength(1);
  }
});

test("canceling a gateway response charges only a valid buffered receipt within the selected limit", async () => {
  for (const [streaming, limit, debit] of [[true, "10", 0], [false, "10", actual], [false, "9", 0]] as const) {
    const f = await fixture((_req, res) => {
      res.writeHead(200, { [nonceHeader]: nonce, ...(streaming
        ? { "content-type": "text/event-stream", trailer: usageHeader }
        : { "content-type": "application/json", [usageHeader]: gatewayReport }) });
      res.write(frame);
    }, { isReplica });
    const reader = (await f.handle(gatewayInput(replicas[0], { [outputHeader]: limit }))).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(f.openHolds()).toBe(0);
    expect(f.allowance()).toMatchObject({ unresolved: Number(debit === 0), fault: Number(limit === "9") });
    expect(f.balance()).toBe(f.hold - debit);
  }
});

for (const reason of ["client_cancel", "timeout"] as const) {
  test(`an interrupted gateway reroute refunds once on ${reason} without exposing a retry target`, async () => {
    const gotHeaders = Promise.withResolvers<void>();
    const before = metrics.snapshot().sealedRefunds;
    const caller = new AbortController();
    const settlements: number[] = [];
    const f = await fixture((_req, res) => {
      res.writeHead(412, { "x-tinfoil-seal": replicas[1], trailer: usageHeader });
      res.write("still waiting for the receipt");
    }, { isReplica, timeoutMs: reason === "timeout" ? 150 : 5_000, observeResponse: () => gotHeaders.resolve(),
      ledger: local => ({ ...local, settleGatewayHold: (id, debit, outcome) => { settlements.push(debit); return local.settleGatewayHold(id, debit, outcome); } }),
    });
    const pending = f.handle(gatewayInput(replicas[0], {}, caller.signal));
    await gotHeaders.promise;
    if (reason === "client_cancel") caller.abort();
    const reply = await pending;
    expect(reply.status).toBeGreaterThanOrEqual(500);
    expect(reply.headers.has("x-tinfoil-seal")).toBe(false);
    expect(settlements).toEqual([0]);
    expect(f.openHolds()).toBe(0);
    expect(f.balance()).toBe(f.hold);
    expect(metrics.snapshot().sealedRefunds[reason]).toBe((before[reason] ?? 0) + 1);
  });
}

test("sealed chat forwards binary data, injects the provider key and owns upstream controls", async () => {
  let received: http.IncomingHttpHeaders = {};
  const chunks: Buffer[] = [];
  const { handle, destinations, hold, balance, inflight } = await fixture((req, res) => {
    received = req.headers;
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", [nonceHeader]: nonce, [usageHeader]: report,
        "set-cookie": "private=1", "x-debug": "private" });
      res.end(frame);
    });
  });
  const res = await handle(input({ headers: {
    "x-api-key": operatorKey, cookie: "private=1", "x-debug": "private", "x-forwarded-for": "192.0.2.10",
    [outputHeader]: "1", "x-tinfoil-model": "untrusted-model", "x-tinfoil-max-output-tokens": "10", "x-tinfoil-completion-count": "2",
    "x-tinfoil-request-usage-metrics": "false", [usageHeader]: "untrusted-provider-report",
  } }));
  expect(destinations).toEqual([router + path]);
  expect(received.authorization).toBe("Bearer " + config.apiKey);
  expect(received[keyHeader]).toBe(x25519Key);
  expect(received["content-type"]).toStartWith("application/json");
  expect(received["x-tinfoil-model"]).toBe("gpt-oss-120b");
  expect(received["x-tinfoil-max-output-tokens"]).toBe("1024");
  expect(received["x-tinfoil-completion-count"]).toBe("1");
  expect(received["x-tinfoil-request-usage-metrics"]).toBe("true");
  for (const h of ["x-api-key", "cookie", "x-debug", "x-forwarded-for", usageHeader, outputHeader]) expect(received[h]).toBeUndefined();
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(frame));
  expect(res.status).toBe(200);
  expect(res.headers.get(nonceHeader)).toBe(nonce);
  expect(res.headers.has("set-cookie")).toBe(false);
  expect(res.headers.has("x-debug")).toBe(false);
  expect(res.headers.has(usageHeader)).toBe(false);
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(frame);
  expect(balance()).toBe(hold - actual);
  expect(inflight.size).toBe(0);
});

test("sealed admission rejects wrong credentials, destination or key before dialing", async () => {
  const before = metrics.snapshot().sealedUsage;
  const { handle, destinations } = await fixture((_req, res) => res.end());
  const cases: Record<string, string | null>[] = [
    { authorization: null }, { authorization: "Bearer another-key" }, { "x-api-key": "conflicting-key" },
    { "x-tinfoil-enclave-url": "https://unapproved.invalid" }, { "x-tinfoil-enclave-url": null },
    { [keyHeader]: null }, { [keyHeader]: "not-hex" }, { "content-encoding": "gzip" },
  ];
  for (const headers of cases) expect((await handle(input({ headers }))).ok).toBe(false);
  expect(destinations).toEqual([]);
  expect(metrics.snapshot().sealedUsage).toEqual(before);
});

test("size guard rejects both declared oversize and chunked oversize before dialing", async () => {
  const { handle, destinations } = await fixture((_req, res) => res.end());
  expect((await handle(input({ headers: { "content-length": "999" } }))).status).toBe(413);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(50));
      controller.enqueue(new Uint8Array(50));
    },
    cancel() {
      cancelled = true;
      return new Promise<void>(() => {}); // A stalled upload must not hold the 413 open.
    },
  });
  expect((await handle(input({ body }))).status).toBe(413);
  expect(cancelled).toBe(true);
  expect(destinations).toEqual([]);
});

test("empty, plaintext and malformed framed uploads are rejected before dialing", async () => {
  const { handle, destinations } = await fixture((_req, res) => res.end());
  const cases = [
    new Uint8Array(), new Uint8Array(8), '{"messages":[]}', tagOnly, Buffer.concat([tagOnly, Buffer.alloc(4), tagOnly]),
    frame.subarray(0, 3), frame.subarray(0, -1),
    Buffer.concat([frame, Buffer.from([0])]), // truncated next length
    Buffer.concat([frame, Buffer.from([0, 0, 0, 15]), Buffer.alloc(15)]), // too small for an AEAD tag
  ];
  for (const body of cases) expect((await handle(input({ body }))).status).toBe(400);
  expect(destinations).toEqual([]);
});

test("multiple ciphertext frames and empty writes pass through unchanged", async () => {
  const { handle, destinations } = await fixture((req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce });
    req.pipe(res);
  });
  const empty = Buffer.alloc(4);
  const body = Buffer.concat([empty, frame, empty, tagOnly, empty]);
  const res = await handle(input({ body }));
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(body);
  expect(destinations).toEqual([router + path]);
});

test("plaintext successes and errors are masked, and redirects are never followed", async () => {
  let status = 200;
  let responseNonce = "";
  const { handle, destinations } = await fixture((_req, res) => {
    const headers: Record<string, string> = { "content-type": "text/plain", location: "/elsewhere", "x-debug": "canary" };
    if (responseNonce) headers[nonceHeader] = responseNonce;
    res.writeHead(status, headers);
    res.end("provider-diagnostic-canary");
  });
  const cases: [number, string][] = [[200, ""], [200, "bad"], [200, hybridKey], [422, ""], [500, ""], [302, nonce]];
  for ([status, responseNonce] of cases) {
    const res = await handle(input());
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.has("location")).toBe(false);
    expect(res.headers.has("x-debug")).toBe(false);
    expect(res.headers.has(nonceHeader)).toBe(false);
    expect(await res.text()).not.toContain("provider-diagnostic-canary");
  }
  expect(destinations).toEqual(Array(cases.length).fill(router + path));
});

test("a sealed provider error forwards its status, response nonce and body bytes", async () => {
  const { handle } = await fixture((_req, res) => {
    res.writeHead(500, { [nonceHeader]: nonce, "content-type": "application/json" });
    res.end(frame);
  });
  const res = await handle(input());
  expect(res.status).toBe(500);
  expect(res.headers.get("x-should-retry")).toBe("false");
  expect(res.headers.get(nonceHeader)).toBe(nonce);
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(frame);
});

test("operator cancellation before response headers closes the upstream connection", async () => {
  const before = metrics.snapshot();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const { handle, balance, hold, inflight } = await fixture((_req, res) => {
    res.on("close", closed.resolve);
    started.resolve();
  });
  const controller = new AbortController();
  const result = handle(input({ signal: controller.signal })).then(res => res.ok, () => false);
  await started.promise;
  expect(balance()).toBe(0);
  expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 0, micros: 0 });
  controller.abort();
  await closed.promise;
  expect(await result).toBe(false);
  expect(balance()).toBe(hold);
  expect(inflight.size).toBe(0);
  expect((await handle(input({ headers: { [keyHeader]: null } }))).status).toBe(400);
});

test("streaming exposes the first sealed bytes immediately and cancellation terminates upstream", async () => {
  const closed = Promise.withResolvers<void>();
  const { handle } = await fixture((_req, res) => {
    res.on("close", closed.resolve);
    res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream" });
    res.write(frame);
  });
  const response = await handle(input());
  const reader = response.body!.getReader();
  expect(response.headers.get(nonceHeader)).toBe(nonce);
  expect((await reader.read()).value).toEqual(frame);
  await reader.cancel();
  await closed.promise;
});

test("one funded reservation admits one concurrent call and an HTTPS trailer settles it", async () => {
  const end = Promise.withResolvers<void>();
  const { handle, hold, balance, inflight, destinations } = await fixture(async (_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream", trailer: usageHeader });
    res.write(frame);
    await end.promise;
    res.addTrailers({ [usageHeader]: report });
    res.end(frame);
  }, { tls: loopbackCert() });
  const first = await handle(input());
  const reader = first.body!.getReader();
  expect((await reader.read()).value).toEqual(frame);
  expect(balance()).toBe(0);
  expect(inflight.size).toBe(1);
  expect((await handle(input())).status).toBe(402);
  expect(destinations).toEqual([router + path]);
  end.resolve();
  expect((await reader.read()).value).toEqual(frame);
  expect((await reader.read()).done).toBe(true);
  expect(balance()).toBe(hold - actual);
  expect(inflight.size).toBe(0);
});

test("a rejection at the prepaid gate cannot open an upstream connection", async () => {
  const before = metrics.snapshot().sealedUsage;
  const { handle, balance, destinations } = await fixture((_req, res) => res.end(), { credit: 1 });
  expect((await handle(input())).status).toBe(402);
  expect(balance()).toBe(1);
  expect(destinations).toEqual([]);
  expect(metrics.snapshot().sealedUsage).toEqual(before);
});

test("Stop during admission releases the successful reservation without dialing", async () => {
  const before = metrics.snapshot().sealedUsage;
  const opened = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { handle, hold, balance, destinations, inflight } = await fixture((_req, res) => res.end(), {
    ledger: local => ({
      ...local,
      async openHold(...args) {
        const ok = await local.openHold(...args);
        opened.resolve();
        await resume.promise;
        return ok;
      },
    }),
  });
  const controller = new AbortController();
  const result = handle(input({ signal: controller.signal }));
  await opened.promise;
  controller.abort();
  resume.resolve();
  expect((await result).ok).toBe(false);
  expect(destinations).toEqual([]);
  expect(balance()).toBe(hold);
  expect(inflight.size).toBe(0);
  expect(metrics.snapshot().sealedUsage).toEqual(before);
});

test("Stop and graceful drain preserve a received report and settle exactly once", async () => {
  const calls: number[] = [];
  const { handle, balance, hold, inflight } = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream", [usageHeader]: report });
    res.write(frame);
  }, {
    ledger: local => ({
      ...local,
      async settleHold(id, amount) {
        calls.push(amount);
        return local.settleHold(id, amount);
      },
    }),
  });
  const stream = (await handle(input())).body!.getReader();
  await stream.read();
  const [drain] = inflight;
  await Promise.all([stream.cancel(), drain!("drain")]);
  expect(calls).toEqual([actual]);
  expect(balance()).toBe(hold - actual);
  expect(inflight.size).toBe(0);
});

test("shutdown closes admission and drains a reservation acknowledged after the deadline", async () => {
  const shutdown = new AbortController();
  const reserved = Promise.withResolvers<void>();
  const acknowledgeReservation = Promise.withResolvers<void>();
  const settling = Promise.withResolvers<void>();
  const acknowledgeSettlement = Promise.withResolvers<void>();
  const opened: string[] = [];
  const settled: [string, number][] = [];
  const f = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, [usageHeader]: report });
    res.write(frame);
  }, {
    credit: 2 * sealedHoldMicros(),
    shutdownSignal: shutdown.signal,
    ledger: local => ({
      ...local,
      async openHold(hash, amount, id) {
        opened.push(id);
        const ok = await local.openHold(hash, amount, id);
        if (opened.length === 2) {
          reserved.resolve();
          await acknowledgeReservation.promise;
        }
        return ok;
      },
      async settleHold(id, debit) {
        settled.push([id, debit]);
        if (id === opened[0]) {
          settling.resolve();
          await acknowledgeSettlement.promise;
        }
        return local.settleHold(id, debit);
      },
    }),
  });
  const first = await f.handle(input());
  expect(first.status).toBe(200);
  const late = f.handle(input());
  await reserved.promise;
  expect(f.balance()).toBe(0);
  shutdown.abort();
  const draining = drainInflight({ inflight: f.inflight, handlersReturned: Promise.resolve(), graceMs: 0,
    now: Date.now, sleep: Bun.sleep });
  try {
    await settling.promise;
    expect((await f.handle(input())).status).toBe(503);
    expect(opened).toHaveLength(2);
    acknowledgeReservation.resolve();
    expect((await late).status).toBe(503);
    expect(f.balance()).toBe(f.hold);
    expect(f.destinations).toEqual([router + path]);
    expect(settled).toEqual([[opened[0], actual], [opened[1], 0]]);
  } finally {
    acknowledgeReservation.resolve();
    acknowledgeSettlement.resolve();
  }
  expect(await draining).toEqual({ forceSettled: 2 });
  expect(f.inflight.size).toBe(0);
  expect(f.balance()).toBe(2 * f.hold - actual);
});

test("a backpressured stream without a report is released at the timeout", async () => {
  const closed = Promise.withResolvers<void>();
  const { handle, balance, hold, inflight } = await fixture((_req, res) => {
    res.once("close", closed.resolve);
    res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream" });
    res.write(frame);
  }, { timeoutMs: 150 });
  const response = await handle(input());
  expect(response.ok).toBe(true);
  await closed.promise;
  // The timeout works even when nobody reads or cancels the response body.
  for (let i = 0; i < 100 && inflight.size > 0; i++) await Bun.sleep(5);
  expect(inflight.size).toBe(0);
  expect(balance()).toBe(hold);
  expect((await handle(input({ headers: { [keyHeader]: null } }))).status).toBe(400);
});

test("a rejected settlement retains the same amount for drain to retry", async () => {
  const before = metrics.snapshot();
  const attempts: number[] = [];
  const { handle, balance, hold, inflight } = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, trailer: usageHeader });
    res.write(frame);
    res.addTrailers({ [usageHeader]: report });
    res.end();
  }, {
    ledger: local => ({
      ...local,
      async settleHold(id, amount) {
        attempts.push(amount);
        if (attempts.length === 1) throw new Error("test ledger temporarily unavailable");
        return local.settleHold(id, amount);
      },
    }),
  });
  const response = await handle(input());
  await expect(response.arrayBuffer()).rejects.toThrow();
  expect(inflight.size).toBe(1);
  expect(attempts).toEqual([actual]);
  expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 0, micros: 0 });
  await [...inflight][0]!("drain");
  expect(attempts).toEqual([actual, actual]);
  expect(balance()).toBe(hold - actual);
  expect(inflight.size).toBe(0);
  expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 1, micros: actual });
});

test("zero usage and unbilled rejections keep admission open, while missing or invalid success receipts pause it", async () => {
  const zero = "prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0";
  const cases = [
    { status: 200, usage: zero, reason: null, paused: false },
    { status: 400, usage: zero, reason: null, paused: false },
    { status: 200, usage: "", reason: "missing_report", paused: true },
    { status: 400, usage: "", reason: null, paused: false },
    { status: 200, usage: "malformed-report", reason: "invalid_report", paused: true },
    { status: 400, usage: report, reason: "invalid_report", paused: true },
  ] as const;
  for (const { status, usage, reason, paused } of cases) {
    const f = await fixture((_req, res) => {
      res.writeHead(status, { [nonceHeader]: nonce, ...(usage ? { [usageHeader]: usage } : {}) });
      res.end(frame);
    });
    const before = metrics.snapshot();
    const response = await f.handle(input());
    await response.arrayBuffer();
    const after = metrics.snapshot();
    const expectedRefunds = { ...before.sealedRefunds };
    if (reason) expectedRefunds[reason] = (expectedRefunds[reason] ?? 0) + 1;
    expect(after.sealedRefunds).toEqual(expectedRefunds);
    expect(after.billingEvidence.reported.count - before.billingEvidence.reported.count).toBe(usage === zero ? 1 : 0);
    expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: Number(usage === zero), micros: 0 });
    expect(f.balance()).toBe(f.hold);
    const next = await f.handle(input());
    expect(next.status).toBe(paused ? 503 : status);
    await next.arrayBuffer();
    expect(f.destinations.length).toBe(paused ? 1 : 2);
    if (paused) expect(metrics.snapshot().sealedUsage).toEqual(after.sealedUsage);
  }
});

test("a socket reset before the final trailer releases the hold once", async () => {
  const sever = Promise.withResolvers<void>();
  const before = metrics.snapshot().sealedRefunds.upstream_error ?? 0;
  const { handle, balance, hold, inflight } = await fixture(async (_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, trailer: usageHeader });
    res.write(frame);
    await sever.promise;
    res.destroy();
  });
  const reader = (await handle(input())).body!.getReader();
  expect((await reader.read()).value).toEqual(frame);
  sever.resolve();
  expect(await reader.read().then(() => false, () => true)).toBe(true);
  expect(balance()).toBe(hold);
  expect(inflight.size).toBe(0);
  expect(metrics.snapshot().sealedRefunds.upstream_error).toBe(before + 1);
  expect((await handle(input({ headers: { [keyHeader]: null } }))).status).toBe(400);
});

for (const parsedTrailer of [true, false]) {
  const scenario = parsedTrailer ? "with a parsed receipt trailer" : "after a partial frame stream without a receipt";
  test.each(["router", "gateway"])(`%s cancellation before EOF ${scenario} settles once`, async route => {
    const gateway = route === "gateway";
    const before = metrics.snapshot();
    const closed = Promise.withResolvers<void>();
    const settlements: { debit: number; confirmed: boolean }[] = [];
    let provider!: http.ServerResponse;
    let incoming!: http.IncomingMessage;
    const f = await fixture((_req, res) => {
      provider = res;
      res.once("close", closed.resolve);
      res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream", trailer: usageHeader });
      res.write(frame);
    }, {
      isReplica: gateway ? isReplica : undefined,
      observeResponse: res => { incoming = res; },
      ledger: local => ({
        ...local,
        async settleGatewayHold(id, debit, disposition) {
          const confirmed = await local.settleGatewayHold(id, debit, disposition);
          settlements.push({ debit, confirmed });
          return confirmed;
        },
        async settleHold(id, debit) {
          const confirmed = await local.settleHold(id, debit);
          settlements.push({ debit, confirmed });
          return confirmed;
        },
      }),
    });
    const response = await f.handle(gateway ? gatewayInput(replicas[0]) : input());
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    if (parsedTrailer) {
      const parsed = Promise.withResolvers<void>();
      incoming.on("readable", () => { if (incoming.complete) parsed.resolve(); });
      provider.addTrailers({ [usageHeader]: report });
      provider.end(frame);
      await parsed.promise;
      expect(incoming.trailers[usageHeader]).toBe(report);
    } else {
      expect((await reader.read()).value).toEqual(frame);
      expect(incoming.trailers[usageHeader]).toBeUndefined();
    }
    expect(incoming.complete).toBe(parsedTrailer);
    expect(settlements).toHaveLength(0);
    expect(f.balance()).toBe(0);
    expect(f.openHolds()).toBe(1);
    await reader.cancel();
    await closed.promise;

    const debit = parsedTrailer ? actual : 0;
    expect(settlements).toEqual([{ debit, confirmed: true }]);
    expect(f.balance()).toBe(f.hold - debit);
    expect(f.openHolds()).toBe(0);
    expect(f.inflight.size).toBe(0);
    expect(f.destinations).toHaveLength(1);
    if (gateway) expect(f.allowance()).toMatchObject({ active: 0, unresolved: Number(!parsedTrailer), fault: 0 });
    else expect(f.destinations).toEqual([router + path]);
    const after = metrics.snapshot();
    expect(after.billingEvidence.reported).toEqual({
      count: before.billingEvidence.reported.count + Number(parsedTrailer),
      micros: before.billingEvidence.reported.micros + debit,
    });
    const refunds = { ...before.sealedRefunds };
    if (!parsedTrailer) refunds.client_cancel = (refunds.client_cancel ?? 0) + 1;
    expect(after.sealedRefunds).toEqual(refunds);
  });
}

test.each(["router", "gateway"])("a slow %s reader cancelling after a receipt-free success pauses admission", async route => {
  const gateway = route === "gateway";
  const request = () => gateway ? gatewayInput(replicas[0]) : input();
  let provider!: http.ServerResponse;
  let incoming!: http.IncomingMessage;
  const f = await fixture((_req, res) => {
    provider = res;
    res.writeHead(200, { [nonceHeader]: nonce });
    res.write(frame);
  }, { isReplica: gateway ? isReplica : undefined, observeResponse: res => { incoming = res; } });
  const before = metrics.snapshot().sealedRefunds;
  const response = await f.handle(request());
  const received = Promise.withResolvers<void>();
  incoming.on("readable", () => { if (incoming.complete) received.resolve(); });
  provider.end(frame);
  await received.promise;
  expect(incoming.complete).toBe(true);
  expect(f.inflight.size).toBe(1);
  await response.body!.cancel();
  expect(metrics.snapshot().sealedRefunds).toEqual({ ...before, missing_report: (before.missing_report ?? 0) + 1 });
  expect(f.balance()).toBe(f.hold);
  expect(f.inflight.size).toBe(0);
  expect((await f.handle(request())).status).toBe(503);
  expect(f.destinations).toHaveLength(1);
  if (gateway) expect(f.allowance()).toMatchObject({ active: 0, unresolved: 1, fault: 1 });
  else expect(f.destinations).toEqual([router + path]);
});

test("cancellation between a complete gateway response and the awaiting handler still records a fault", async () => {
  const caller = new AbortController();
  const f = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, "content-length": "0" });
    res.end();
  }, {
    isReplica,
    observeResponse: incoming => {
      // Model the parser completing in this turn, then abort ahead of the response promise continuation.
      incoming.complete = true;
      queueMicrotask(() => caller.abort());
    },
  });
  const response = await f.handle(gatewayInput(replicas[0], {}, caller.signal));
  await response.arrayBuffer().catch(() => {});
  await Promise.all([...f.inflight].map(fn => fn()));
  expect(f.balance()).toBe(f.hold);
  expect(f.allowance()).toMatchObject({ active: 0, unresolved: 1, fault: 1 });
});

test("a failed drain refund stays registered until a confirmed retry; counters record it once", async () => {
  let calls = 0;
  const before = metrics.snapshot().sealedRefunds.shutdown ?? 0;
  const { handle, balance, hold, inflight } = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, trailer: usageHeader });
    res.write(frame);
  }, {
    ledger: local => ({
      ...local,
      async settleHold(id, debit) {
        expect(debit).toBe(0);
        calls++;
        return calls === 1 ? false : local.settleHold(id, debit);
      },
    }),
  });
  const reader = (await handle(input())).body!.getReader();
  await reader.read();
  const [drain] = inflight;
  await expect(drain!("drain")).rejects.toThrow();
  expect(inflight.size).toBe(1);
  expect(balance()).toBe(0);
  expect(metrics.snapshot().sealedRefunds.shutdown ?? 0).toBe(before);
  await drain!("drain");
  expect(inflight.size).toBe(0);
  expect(balance()).toBe(hold);
  expect(metrics.snapshot().sealedRefunds.shutdown).toBe(before + 1);
  expect(calls).toBe(2);
});

test("a header and a distinct trailer on the same exchange refund and pause", async () => {
  const before = metrics.snapshot().sealedRefunds.invalid_report ?? 0;
  const f = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, [usageHeader]: report, trailer: usageHeader });
    res.write(frame);
    res.addTrailers({ [usageHeader]: "prompt=100,completion=10,total=110,model=gpt-oss-120b,cost_usd=0.000021" });
    res.end();
  });
  const warnings = spyOn(console, "error").mockImplementation(() => {});
  try {
    await (await f.handle(input())).arrayBuffer();
    const rejected = warnings.mock.calls.map(([message]) => String(message))
      .filter(message => message.includes("sealed usage rejected"));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toContain("shape=distinct");
    expect(rejected[0]).toContain("headers=1 trailers=1");
    expect(rejected[0]).not.toContain(report);
  } finally {
    warnings.mockRestore();
  }
  expect(f.balance()).toBe(f.hold);
  expect(metrics.snapshot().sealedRefunds.invalid_report).toBe(before + 1);
  expect((await f.handle(input())).status).toBe(503);
  expect(f.destinations.length).toBe(1);
});

const otherReport = "prompt=100,completion=10,total=110,model=gpt-oss-120b,cost_usd=0.000021";
const wrongPrice = report.replace("0.000012", "0.000013");
const receiptCases: [string, string[], string[], number][] = [
  ["two identical valid trailers", [], [report, report], actual],
  ["two distinct valid trailers", [], [report, otherReport], 0],
  ["the same fields in different order", [], [report, report.split(",").reverse().join(",")], 0],
  ["two empty trailers", [], ["", ""], 0],
  ["one header and one identical trailer", [report], [report], 0],
  ["one header and two identical trailers", [report], [report, report], 0],
  ["two identical headers", [report, report], [], 0],
  ["three identical trailers", [], [report, report, report], 0],
  ["two identically mispriced trailers", [], [wrongPrice, wrongPrice], 0],
  ["one report split across two trailers", [], ["prompt=40", report.slice("prompt=40,".length)], 0],
];
for (const [name, headers, trailers, debit] of receiptCases) {
  test(`sealed usage on the wire: ${name}`, async () => {
    const before = metrics.snapshot();
    const settlements: number[] = [];
    const f = await fixture((_req, res) => {
      res.writeHead(200, { [nonceHeader]: nonce, "content-type": "text/event-stream",
        ...(headers.length ? { [usageHeader]: headers } : {}), ...(trailers.length ? { trailer: usageHeader } : {}) });
      res.write(frame);
      if (trailers.length) res.addTrailers({ [usageHeader]: trailers });
      res.end();
    }, {
      ledger: local => ({
        ...local,
        settleHold(id, amount) {
          settlements.push(amount);
          return local.settleHold(id, amount);
        },
      }),
    });
    const response = await f.handle(input());
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(frame);
    expect(settlements).toEqual([debit]);
    expect(f.balance()).toBe(f.hold - debit);
    expect(f.inflight.size).toBe(0);
    expect(metrics.snapshot().sealedDuplicateTrailerPairs - before.sealedDuplicateTrailerPairs).toBe(debit === actual ? 1 : 0);
    expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: Number(debit === actual), micros: debit });
    // A malformed operator request checks whether admission paused without dispatching more work.
    expect((await f.handle(input({ headers: { [keyHeader]: null } }))).status).toBe(debit === actual ? 400 : 503);
    expect(f.destinations).toEqual([router + path]);
  });
}

test("valid usage beyond the full reservation caps the debit and pauses further paid work", async () => {
  const before = metrics.snapshot();
  const excessive = "prompt=200000,completion=100,total=200100,model=gpt-oss-120b,cost_usd=0.03006";
  const credit = 2 * sealedHoldMicros();
  const f = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, [usageHeader]: excessive });
    res.end(frame);
  }, { credit });
  await (await f.handle(input())).arrayBuffer();
  expect(f.balance()).toBe(credit - f.hold);
  expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 1, micros: f.hold });
  expect((await f.handle(input())).status).toBe(503);
  expect(f.destinations.length).toBe(1);
});

test("a valid 2xx usage header survives masking an unusable encrypted reply", async () => {
  const f = await fixture((_req, res) => {
    res.writeHead(200, { [usageHeader]: report }); // no response nonce
    res.end("private provider diagnostic");
  });
  const response = await f.handle(input());
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private provider diagnostic");
  expect(f.balance()).toBe(f.hold - actual);
  expect(f.inflight.size).toBe(0);
});

// Each event wins once per receipt placement. Hold the ledger acknowledgement until the other events fire.
const terminalOrders = [
  { winner: "eof",           header: ["shutdown", "client_cancel", "timeout"], trailer: ["shutdown", "timeout", "client_cancel"] },
  { winner: "client_cancel", header: ["timeout", "shutdown", "eof"],           trailer: ["timeout", "shutdown", "eof"] },
  { winner: "timeout",       header: ["shutdown", "client_cancel", "eof"],     trailer: ["shutdown", "eof", "client_cancel"] },
  { winner: "shutdown",      header: ["client_cancel", "eof", "timeout"],      trailer: ["eof", "client_cancel", "timeout"] },
] as const;
for (const { winner, ...tails } of terminalOrders) {
  for (const placement of ["header", "trailer"] as const) {
    const schedule = [winner, ...tails[placement]];
    test(`sealed ${placement} settlement with a slow reader: ${schedule.join(" → ")}`, async () => {
      const before = metrics.snapshot();
      const committed = Promise.withResolvers<void>();
      const acknowledge = Promise.withResolvers<void>();
      const opened: string[] = [];
      const settlements: [string, number][] = [];
      let provider!: http.ServerResponse;
      const f = await fixture((_req, res) => {
        provider = res;
        res.writeHead(200, { [nonceHeader]: nonce, ...(placement === "header" ? { [usageHeader]: report } : { trailer: usageHeader }) });
        res.write(frame);
      }, {
        ledger: local => ({
          ...local,
          openHold(hash, amount, id) {
            opened.push(id);
            return local.openHold(hash, amount, id);
          },
          async settleHold(id, debit) {
            settlements.push([id, debit]);
            const confirmed = await local.settleHold(id, debit);
            committed.resolve();
            await acknowledge.promise;
            return confirmed;
          },
        }),
      });
      jest.useFakeTimers();
      try {
        const caller = new AbortController();
        const response = await f.handle(input({ signal: caller.signal }));
        expect(response.status).toBe(200);
        expect(f.balance()).toBe(0);
        const [drain] = f.inflight;
        let delivered: Promise<ArrayBuffer | undefined> | undefined;
        let draining: Promise<void> | undefined;
        for (const event of schedule) {
          switch (event) {
            case "eof":
              if (!provider.destroyed) {
                if (placement === "trailer") provider.addTrailers({ [usageHeader]: report });
                provider.end();
              }
              // The caller only starts reading here. If another signal won, the body may be interrupted.
              delivered = response.arrayBuffer().catch(() => undefined);
              break;
            case "client_cancel": caller.abort(); break;
            case "shutdown": draining = drain!("drain"); break;
            case "timeout": jest.advanceTimersByTime(config.timeoutMs); break;
          }
          if (event === winner) await committed.promise;
        }
        expect(f.inflight.size).toBe(1);
        expect(metrics.snapshot().sealedRefunds).toEqual(before.sealedRefunds);
        expect(metrics.snapshot().billingEvidence.reported).toEqual(before.billingEvidence.reported);
        expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: 0, micros: 0 });
        acknowledge.resolve();
        await draining;
        const body = await delivered;
        if (winner === "eof") expect(new Uint8Array(body!)).toEqual(frame);

        const reported = placement === "header" || winner === "eof";
        const debit = reported ? actual : 0;
        const refunds = { ...before.sealedRefunds };
        if (!reported) refunds[winner] = (refunds[winner] ?? 0) + 1;
        expect(opened).toHaveLength(1);
        expect(settlements).toEqual([[opened[0], debit]]);
        expect(f.destinations).toEqual([router + path]);
        expect(f.inflight.size).toBe(0);
        expect(f.balance()).toBe(f.hold - debit);
        expect(metrics.snapshot().sealedRefunds).toEqual(refunds);
        expect(sealedUsageSince(before)).toEqual({ dispatched: 1, reports: Number(reported), micros: debit });
        expect(metrics.snapshot().billingEvidence.reported).toEqual({
          count: before.billingEvidence.reported.count + Number(reported),
          micros: before.billingEvidence.reported.micros + debit,
        });
      } finally {
        acknowledge.resolve();
        jest.useRealTimers();
      }
    });
  }
}

test("a settled label reroute permits proof and a separately funded retry only on the fixed gateway", async () => {
  const gateway = testGateway();
  const held: string[] = [];
  const seen: string[] = [];
  const f = await fixture((req, res) => {
    const name = String(req.headers["x-tinfoil-seal"]);
    seen.push(name);
    expect(req.headers["x-tinfoil-enclave-url"]).toBe("https://" + name);
    if (name === labelA) res.writeHead(412, { "x-tinfoil-seal": labelB }).end();
    else res.writeHead(200, { [nonceHeader]: nonce, "content-type": "application/json", [usageHeader]: gatewayReport }).end(frame);
  }, { ...gateway, ledger: local => ({ ...local,
    openGatewayHold: (...args) => { held.push(args[2]); return local.openGatewayHold(...args); },
    settleGatewayHold: async (...args) => {
      if (held.length === 1) expect(await gateway.isReplica(labelB)).toBeFalse();
      return local.settleGatewayHold(...args);
    },
  }) });
  expect((await f.handle(gatewayInput(labelA))).status).toBe(400);
  expect((await gateway.handleMetadata(metadata("replica-attestation"))).status).toBe(200);
  expect((await f.handle(gatewayInput(labelA.toLowerCase()))).status).toBe(400);
  expect((await f.handle(gatewayInput(labelB))).status).toBe(400);
  expect(held).toEqual([]);
  const reroute = await f.handle(gatewayInput(labelA));
  expect(reroute.status).toBe(412);
  expect(reroute.headers.get("x-tinfoil-seal")).toBe(labelB);
  expect(f.openHolds()).toBe(0);
  const proof = metadata(".well-known/tinfoil-attestation");
  expect((await gateway.handleMetadata(new Request(proof.url + "&enclave=" + labelB, proof))).status).toBe(200);
  const retry = await f.handle(gatewayInput(labelB));
  expect(retry.status).toBe(200);
  await retry.arrayBuffer();
  expect(new Set(held).size).toBe(2);
  expect(seen).toEqual([labelA, labelB]);
  expect(f.destinations).toEqual(Array(2).fill("https://inference-gateway.tinfoil.sh" + path));
  expect(f.allowance()).toMatchObject({ active: 0, remaining: 1, unresolved: 1, fault: 0 });
  expect(f.balance()).toBe(f.hold - actual);
  expect(f.openHolds()).toBe(0);
});

test("a 412 cannot publish a label across modes, after cancellation or on a billing fault", async () => {
  for (const reason of ["catalog", "label", "project", "nonce", "duplicate", "oversized", "cancel", "fault", "settlement"]) {
    const gateway = testGateway();
    await gateway.handleMetadata(metadata("replica-attestation"));
    const caller = new AbortController();
    const f = await fixture((_req, res) => {
      const next = reason === "label" ? replicas[1] : reason === "duplicate" ? [labelB, labelB] : labelB;
      res.writeHead(412, { "x-tinfoil-seal": next,
        ...(reason === "nonce" ? { [nonceHeader]: nonce } : {}),
        ...(reason === "project" ? { "x-tinfoil-project": "another" } : {}),
        ...(reason === "fault" ? { [usageHeader]: "invalid" } : {}),
      });
      res.end(reason === "oversized" ? Buffer.alloc(65_537) : "");
    }, { ...gateway, ledger: local => ({ ...local, settleGatewayHold: async (...args) => {
      if (reason === "cancel") caller.abort();
      if (reason === "settlement") return false;
      return local.settleGatewayHold(...args);
    } }) });
    const response = f.handle(gatewayInput(reason === "catalog" ? replicas[0] : labelA, {}, caller.signal));
    if (reason === "settlement") await expect(response).rejects.toThrow("settlement unconfirmed");
    else {
      const reply = await response;
      expect(reply.status).toBe(reason === "cancel" || reason === "fault" ? 503 : 502);
      expect(reply.headers.has("x-tinfoil-seal")).toBeFalse();
      expect(f.openHolds()).toBe(0);
    }
    expect(await gateway.isReplica(labelB)).toBeFalse();
  }
});

test("a label expiring during upload is rejected before a hold", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1_000);
  try {
    const gateway = testGateway();
    await gateway.handleMetadata(metadata("replica-attestation"));
    let holds = 0;
    const f = await fixture((_req, res) => res.end(), { ...gateway, ledger: local => ({ ...local,
      openGatewayHold: (...args) => { holds++; return local.openGatewayHold(...args); },
    }) });
    const req = gatewayInput(labelA);
    const stream = new ReadableStream({
      pull(controller) {
        clock.mockReturnValue(301_000);
        controller.enqueue(frame);
        controller.close();
      },
    }, { highWaterMark: 0 });
    const response = await f.handle(new Request(req.url, { method: "POST", headers: req.headers, body: stream }));
    expect(response.status).toBe(400);
    expect(holds).toBe(0);
    expect(f.destinations).toEqual([]);
  } finally { clock.mockRestore(); }
});
