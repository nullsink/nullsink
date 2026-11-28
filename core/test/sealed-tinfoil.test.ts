import { afterEach, expect, test } from "bun:test";
import * as http from "node:http";
import type { RequestOptions } from "node:https";
import { hashToken } from "../src/ledger/hash";
import { makeSealedChat } from "../src/sealed-tinfoil";

const operatorKey = "operator-test-only";
const router = "https://inference.tinfoil.sh";
const path = "/v1/chat/completions";
const keyHeader = "ehbp-encapsulated-key";
const nonceHeader = "ehbp-response-nonce";
const publicKey = "a1".repeat(32);
const nonce = "b2".repeat(32);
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
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function fixture(serve: http.RequestListener) {
  const server = http.createServer(serve);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind to TCP");
  const origin = `http://127.0.0.1:${address.port}`;
  const destinations: string[] = [];
  function dial(url: URL, options: RequestOptions, callback: (response: http.IncomingMessage) => void) {
    destinations.push(url.href);
    const local = new URL(url.pathname, origin);
    return http.request(local, { ...options, protocol: "http:", agent: false }, callback);
  }
  return { handle: makeSealedChat(config, dial), destinations };
}

test("sealed chat forwards binary data, injects the provider key and owns upstream controls", async () => {
  let received: http.IncomingHttpHeaders = {};
  const chunks: Buffer[] = [];
  const { handle, destinations } = await fixture((req, res) => {
    received = req.headers;
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", [nonceHeader]: nonce, "set-cookie": "private=1", "x-debug": "private" });
      res.end(frame);
    });
  });
  const res = await handle(input({ headers: {
    "x-api-key": operatorKey, cookie: "private=1", "x-debug": "private", "x-forwarded-for": "192.0.2.10",
    "x-tinfoil-model": "untrusted-model", "x-tinfoil-max-output-tokens": "10", "x-tinfoil-completion-count": "2",
  } }));
  expect(destinations).toEqual([router + path]);
  expect(received.authorization).toBe("Bearer " + config.apiKey);
  expect(received[keyHeader]).toBe(publicKey);
  expect(received["content-type"]).toStartWith("application/json");
  expect(received["x-tinfoil-model"]).toBe("gpt-oss-120b");
  expect(received["x-tinfoil-max-output-tokens"]).toBe("1024");
  expect(received["x-tinfoil-completion-count"]).toBe("1");
  for (const h of ["x-api-key", "cookie", "x-debug", "x-forwarded-for"]) expect(received[h]).toBeUndefined();
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(frame));
  expect(res.status).toBe(200);
  expect(res.headers.get(nonceHeader)).toBe(nonce);
  expect(res.headers.has("set-cookie")).toBe(false);
  expect(res.headers.has("x-debug")).toBe(false);
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(frame);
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
  const { handle } = await fixture((_req, res) => {
    res.on("close", closed.resolve);
    started.resolve();
  });
  const controller = new AbortController();
  const result = handle(input({ signal: controller.signal })).then(res => res.ok, () => false);
  await started.promise;
  controller.abort();
  await closed.promise;
  expect(await result).toBe(false);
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
