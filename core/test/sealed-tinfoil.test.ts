import { afterEach, expect, test } from "bun:test";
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
import { localMeteringLedger, type MeteringLedgerPort } from "../src/ledger/port";
import * as metrics from "../src/metrics";
import { sealedHoldMicros } from "../src/sealed-pricing";
import { makeSealedChat } from "../src/sealed-tinfoil";

const operatorKey = "operator-test-only";
const router = "https://inference.tinfoil.sh";
const path = "/v1/chat/completions";
const keyHeader = "ehbp-encapsulated-key";
const nonceHeader = "ehbp-response-nonce";
const publicKey = "a1".repeat(32);
const nonce = "b2".repeat(32);
const usageHeader = "x-tinfoil-usage-metrics";
const report = "prompt=40,completion=10,total=50,model=gpt-oss-120b,cost_usd=0.000012";
const actual = priceUsage("gpt-oss-120b", { input_tokens: 40, output_tokens: 10 });
const config = { operatorKeyHash: hashToken(operatorKey), apiKey: "provider-test-only", maxBodyBytes: 64, timeoutMs: 5_000 };

// Syntactically framed test bytes, deliberately invalid as UTF-8. The SDK, not the relay, authenticates frames.
const frame = Uint8Array.from([0, 0, 0, 18, 0xff, 0x80, ...new Uint8Array(16)]);

function input(overrides: { headers?: Record<string, string | null>; body?: RequestInit["body"]; signal?: AbortSignal } = {}) {
  const headers = new Headers({
    authorization: `Bearer ${operatorKey}`,
    "content-type": "application/json",
    "x-tinfoil-enclave-url": router,
    [keyHeader]: publicKey,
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

async function fixture(serve: http.RequestListener, options: {
  credit?: number;
  ledger?: (local: MeteringLedgerPort) => MeteringLedgerPort;
  timeoutMs?: number;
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
    if (options.tls) return https.request(local, { ...transport, ca: options.tls.cert }, callback);
    return http.request(local, transport, callback);
  }
  const store = openDb(":memory:");
  stores.push(store);
  const hold = sealedHoldMicros();
  store.credit(config.operatorKeyHash, options.credit ?? hold);
  const local = localMeteringLedger(store);
  const balances = options.ledger?.(local) ?? local;
  const inflight = new Set<(reason?: "drain") => Promise<void>>();
  return {
    handle: makeSealedChat({ ...config, timeoutMs: options.timeoutMs ?? config.timeoutMs, balances, inflight }, dial),
    destinations, hold, inflight, balance: () => store.getBalance(config.operatorKeyHash),
  };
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
    "x-tinfoil-model": "untrusted-model", "x-tinfoil-max-output-tokens": "10", "x-tinfoil-completion-count": "2",
    "x-tinfoil-request-usage-metrics": "false", [usageHeader]: "untrusted-provider-report",
  } }));
  expect(destinations).toEqual([router + path]);
  expect(received.authorization).toBe("Bearer " + config.apiKey);
  expect(received[keyHeader]).toBe(publicKey);
  expect(received["content-type"]).toStartWith("application/json");
  expect(received["x-tinfoil-model"]).toBe("gpt-oss-120b");
  expect(received["x-tinfoil-max-output-tokens"]).toBe("1024");
  expect(received["x-tinfoil-completion-count"]).toBe("1");
  expect(received["x-tinfoil-request-usage-metrics"]).toBe("true");
  for (const h of ["x-api-key", "cookie", "x-debug", "x-forwarded-for", usageHeader]) expect(received[h]).toBeUndefined();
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
  const { handle, destinations } = await fixture((_req, res) => res.end());
  const cases: Record<string, string | null>[] = [
    { authorization: null }, { authorization: "Bearer another-key" }, { "x-api-key": "conflicting-key" },
    { "x-tinfoil-enclave-url": "https://unapproved.invalid" }, { "x-tinfoil-enclave-url": null },
    { [keyHeader]: null }, { [keyHeader]: "not-hex" }, { "content-encoding": "gzip" },
  ];
  for (const headers of cases) expect((await handle(input({ headers }))).ok).toBe(false);
  expect(destinations).toEqual([]);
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
    new Uint8Array(), new Uint8Array(8), '{"messages":[]}',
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
  const tagOnly = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.alloc(16)]);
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
  const cases: [number, string][] = [[200, ""], [200, "bad"], [422, ""], [500, ""], [302, nonce]];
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

test("a sealed provider error remains decryptable by the client", async () => {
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
  controller.abort();
  await closed.promise;
  expect(await result).toBe(false);
  expect(balance()).toBe(hold);
  expect(inflight.size).toBe(0);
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
  const { handle, balance, destinations } = await fixture((_req, res) => res.end(), { credit: 1 });
  expect((await handle(input())).status).toBe(402);
  expect(balance()).toBe(1);
  expect(destinations).toEqual([]);
});

test("Stop during admission releases the successful reservation without dialing", async () => {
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
});

test("a rejected settlement retains the same amount for drain to retry", async () => {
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
  await [...inflight][0]!("drain");
  expect(attempts).toEqual([actual, actual]);
  expect(balance()).toBe(hold - actual);
  expect(inflight.size).toBe(0);
});

test("zero usage is reported; absence refunds; malformed or contradictory evidence pauses the route", async () => {
  const zero = "prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0";
  const cases = [
    { status: 200, usage: zero, reason: null, paused: false },
    { status: 200, usage: "", reason: "missing_report", paused: false },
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
    expect(f.balance()).toBe(f.hold);
    const next = await f.handle(input());
    expect(next.status).toBe(paused ? 503 : status);
    await next.arrayBuffer();
    expect(f.destinations.length).toBe(paused ? 1 : 2);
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
  await (await f.handle(input())).arrayBuffer();
  expect(f.balance()).toBe(f.hold);
  expect(metrics.snapshot().sealedRefunds.invalid_report).toBe(before + 1);
  expect((await f.handle(input())).status).toBe(503);
  expect(f.destinations.length).toBe(1);
});

test("valid usage beyond the full reservation caps the debit and pauses further paid work", async () => {
  const excessive = "prompt=200000,completion=100,total=200100,model=gpt-oss-120b,cost_usd=0.03006";
  const credit = 2 * sealedHoldMicros();
  const f = await fixture((_req, res) => {
    res.writeHead(200, { [nonceHeader]: nonce, [usageHeader]: excessive });
    res.end(frame);
  }, { credit });
  await (await f.handle(input())).arrayBuffer();
  expect(f.balance()).toBe(credit - f.hold);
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
