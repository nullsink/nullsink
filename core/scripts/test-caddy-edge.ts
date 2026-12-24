// Runtime contract test for the production Caddyfile. The static deploy-wiring test catches accidental
// route/port edits; this one starts the real adapter and proxy against body-consuming loopback upstreams,
// because handle_errors semantics (notably request_body 413 vs reverse_proxy 5xx) cannot be proved by regex.
// Invoked by scripts/lint.sh after Caddy validate/fmt, in the Caddy-equipped CI lint job.
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as http2Connect } from "node:http2";
import { openDb, hashToken } from "../src/ledger/db";
import { serveLedgerSocket } from "../src/ledger/server";

const CORE_ROOT = resolve(import.meta.dir, "..");
const EDGE_PORT = Number(process.env.NULLSINK_EDGE_TEST_PORT ?? 18_080);
if (!Number.isInteger(EDGE_PORT) || EDGE_PORT < 1 || EDGE_PORT > 65_533) {
  throw new Error(`invalid NULLSINK_EDGE_TEST_PORT: ${process.env.NULLSINK_EDGE_TEST_PORT}`);
}
if (!Bun.which("caddy")) throw new Error("test-caddy-edge: caddy is required on PATH");

const BASE = `http://127.0.0.1:${EDGE_PORT}`;
const sealedChat = "/sealed/v1/chat/completions";
const sealedDisconnect = Promise.withResolvers<void>();
const work = mkdtempSync(join(tmpdir(), "nullsink-caddy-edge-"));
const logPath = join(work, "caddy.log");
const sensitiveMarkers = [
  "synthetic-api-key-log-marker",
  "synthetic-bearer-log-marker",
  "synthetic-cookie-log-marker",
  "synthetic-query-log-marker",
] as const;
const webRoot = join(work, "web");
mkdirSync(webRoot);
mkdirSync(join(webRoot, "fund"));
mkdirSync(join(webRoot, "assets"));
mkdirSync(join(webRoot, "_assets"));
writeFileSync(join(webRoot, "index.html"), "edge test ready\n");
writeFileSync(join(webRoot, "fund/index.html"), "fund edge test ready\n");
writeFileSync(join(webRoot, "assets/legacy.A1b2C3d4.js"), "legacy asset\n");
writeFileSync(join(webRoot, "_assets/fund.A1b2C3d4.js"), "canonical asset\n");
writeFileSync(join(webRoot, "404.html"), "not found\n");

type Observed = { response: Response; body: string };

function fail(label: string, detail: string): never {
  throw new Error(`${label}: ${detail}`);
}

function expectResponse(got: Observed, status: number, body: string, label: string): void {
  expectStatus(got, status, label);
  if (got.body !== body) fail(label, `expected body ${body}, got ${got.body}`);
}

function expectStatus(got: Observed, status: number, label: string): void {
  if (got.response.status !== status) fail(label, `expected HTTP ${status}, got ${got.response.status}: ${got.body}`);
  // Every checked response must carry the same policy, including redirects, upstream replies and edge errors.
  expectSecurityHeaders(got, label);
}

function expectHeader(got: Observed, name: string, value: string, label: string): void {
  const actual = got.response.headers.get(name);
  if (actual !== value) fail(label, `expected ${name}: ${value}, got ${actual ?? "<absent>"}`);
}

function expectJson(got: Observed, label: string): void {
  const actual = got.response.headers.get("content-type");
  if (!actual?.toLowerCase().startsWith("application/json")) {
    fail(label, `expected JSON content-type, got ${actual ?? "<absent>"}`);
  }
}

function expectHeaderAbsent(got: Observed, name: string, label: string): void {
  const actual = got.response.headers.get(name);
  if (actual !== null) fail(label, `expected no ${name} header, got ${actual}`);
}

function expectSecurityHeaders(got: Observed, label: string): void {
  expectHeader(
    got,
    "content-security-policy",
    "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
    label,
  );
  expectHeader(got, "strict-transport-security", "max-age=31536000; includeSubDomains", label);
  expectHeader(got, "x-content-type-options", "nosniff", label);
  expectHeader(got, "referrer-policy", "no-referrer", label);
  expectHeader(got, "x-frame-options", "DENY", label);
  expectHeader(
    got,
    "permissions-policy",
    "geolocation=(), camera=(), microphone=(), payment=(), usb=()",
    label,
  );
  expectHeaderAbsent(got, "server", label);
}

async function request(path: string, init: RequestInit = {}): Promise<Observed> {
  const response = await fetch(`${BASE}${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
  return { response, body: await response.text() };
}

function streamedBytes(length: number): ReadableStream<Uint8Array> {
  let remaining = length;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining === 0) {
        controller.close();
        return;
      }
      const chunk = new Uint8Array(Math.min(1024, remaining)).fill(0x61);
      remaining -= chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
}

function startStub(world: "proxy" | "payments") {
  const firstPort = 20_000 + (process.pid % 20_000);
  let lastError: unknown;
  for (let offset = 0; offset < 100; offset += 1) {
    try {
      return Bun.serve({
        hostname: "127.0.0.1",
        port: firstPort + offset,
        maxRequestBodySize: 64 * 1024 * 1024,
        async fetch(req) {
          // Consume the complete forwarded body. A respond-only stub can answer before reverse_proxy reads the
          // final byte, which would make a just-over-limit request an invalid test of request_body max_size.
          await req.arrayBuffer();
          if (req.headers.has("x-stub-quiet-stream")) {
            if (new URL(req.url).pathname === sealedChat) {
              req.signal.addEventListener("abort", () => sealedDisconnect.resolve(), { once: true });
            }
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: synthetic-stream\n\n"));
              },
            }), { headers: { "content-type": "text/event-stream" } });
          }
          const forced = req.headers.get("x-stub-status");
          const status = forced === null ? 200 : Number(forced);
          if (!Number.isInteger(status) || status < 200 || status > 599) return new Response("bad stub status", { status: 500 });

          const path = new URL(req.url).pathname;
          const body = status === 200
            ? JSON.stringify({ ok: world })
            : JSON.stringify({ error: `upstream_${status}` });
          const headers = new Headers({ "content-type": "application/json" });
          const forwardedFor = req.headers.get("x-forwarded-for");
          if (forwardedFor !== null) headers.set("x-stub-forwarded-for", forwardedFor);
          for (const name of ["authorization", "x-api-key"]) {
            if (req.headers.has(name)) headers.set(`x-stub-${name}`, "present");
          }
          if (path === "/balance" || world === "payments") headers.set("cache-control", "public, max-age=3600");
          if (status === 429) headers.set("retry-after", "7");
          const billingOutcome = req.headers.get("x-stub-billing-outcome");
          if (billingOutcome) {
            headers.set("nullsink-billing-outcome", billingOutcome);
            headers.set("x-should-retry", "true");
          }
          return new Response(body, { status, headers });
        },
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("stub startup failed without an error");
}

function startEdge(proxyPort: number, paymentsPort: number, base = BASE, name = "caddy") {
  // Exercise the production upstream overrides on unused loopback ports. Only disable the admin endpoint
  // in the temporary config; Caddy itself expands the committed domain, webroot, and upstream placeholders.
  const source = readFileSync(join(CORE_ROOT, "deploy/Caddyfile"), "utf8");
  const globalAnchor = "{\n\t# Slow-loris guard";
  if (!source.includes(globalAnchor)) fail("test config", "production global block was not found");
  // HTTPS cases use Caddy's temporary local CA without installing its root into the operator's trust store.
  const config = source.replace(globalAnchor,
    "{\n\tadmin off\n\tskip_install_trust\n\tauto_https disable_redirects\n\t# Slow-loris guard")
    .replace("{$NULLSINK_DOMAIN} {", "{$NULLSINK_DOMAIN} {\n\tbind 127.0.0.1");
  const configPath = join(work, name + ".Caddyfile");
  writeFileSync(configPath, config);

  const logFd = openSync(join(work, name + ".log"), "w");
  try {
    return Bun.spawn(["caddy", "run", "--adapter", "caddyfile", "--config", configPath], {
      cwd: CORE_ROOT,
      env: {
        ...process.env,
        HOME: work,
        XDG_CONFIG_HOME: join(work, name + "-config"),
        XDG_DATA_HOME: join(work, name + "-data"),
        NULLSINK_DOMAIN: base,
        NULLSINK_WEBROOT: webRoot,
        NULLSINK_PROXY_UPSTREAM: `127.0.0.1:${proxyPort}`,
        NULLSINK_PAYMENTS_UPSTREAM: `127.0.0.1:${paymentsPort}`,
      },
      stdout: logFd,
      stderr: logFd,
    });
  } finally {
    closeSync(logFd);
  }
}

async function waitForReady(child: ReturnType<typeof Bun.spawn>, url = BASE): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) fail("listener startup", `child exited with status ${child.exitCode}`);
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(500), tls: { rejectUnauthorized: false },
      });
      if (response.status === 200) return;
    } catch {
      // The listener is not ready yet.
    }
    await Bun.sleep(50);
  }
  fail("listener startup", `timed out waiting for ${url}`);
}

async function exerciseHealthyEdge(): Promise<void> {
  const smallBody = "{}";
  const revalidated = "no-cache, max-age=0, must-revalidate";
  const immutable = "public, max-age=31536000, immutable";

  let got = await request("/fund/");
  expectResponse(got, 200, "fund edge test ready\n", "static funding route");
  expectHeader(got, "cache-control", revalidated, "static funding route");

  got = await request("/");
  expectResponse(got, 200, "edge test ready\n", "static home route");
  expectHeader(got, "cache-control", revalidated, "static home route");

  got = await request("/fund", { redirect: "manual" });
  expectStatus(got, 308, "static canonical-path redirect");
  expectHeader(got, "cache-control", revalidated, "static canonical-path redirect");

  got = await request("/assets/legacy.A1b2C3d4.js");
  expectResponse(got, 200, "legacy asset\n", "legacy fingerprinted asset");
  expectHeader(got, "cache-control", immutable, "legacy fingerprinted asset");

  got = await request("/_assets/fund.A1b2C3d4.js");
  expectResponse(got, 200, "canonical asset\n", "canonical fingerprinted asset");
  expectHeader(got, "cache-control", immutable, "canonical fingerprinted asset");

  for (const path of ["/definitely-missing", "/_assets/missing.js", "/healthz", sealedChat]) {
    got = await request(path);
    expectResponse(got, 404, "not found\n", `${path} static 404 page`);
    expectHeader(got, "cache-control", revalidated, `${path} static 404 page`);
  }
  got = await request(sealedChat + "/extra", { method: "POST" });
  expectResponse(got, 404, "not found\n", "sealed chat subpath uses the static fallback");
  for (const [method, path] of [["GET", "catalog"], ["GET", ".well-known/tinfoil-attestation"],
    ["GET", "replica-attestation"], ["GET", "replica-attestation/timestamped"], ["POST", "v1/chat/completions"]] as const) {
    got = await request("/sealed-gateway/" + path, { method });
    expectResponse(got, 404, "not found\n", `private gateway ${method} ${path} stays off the public edge`);
  }

  // Every route must reach its configured trust domain without forwarding a client identity, including
  // a client-supplied XFF value and the address Caddy would otherwise add itself.
  for (const [path, method, world] of [
    ["/v1/messages", "POST", "proxy"],
    ["/v1/chat/completions", "POST", "proxy"],
    [sealedChat, "POST", "proxy"],
    ["/v1/responses", "POST", "proxy"],
    ["/v1/models", "GET", "proxy"],
    ["/balance", "GET", "proxy"],
    ["/buy", "POST", "payments"],
    ["/order-status", "POST", "payments"],
    ["/rails", "GET", "payments"],
  ] as const) {
    const label = `${path} configured upstream and client identity`;
    got = await request(path, {
      method,
      headers: {
        "x-forwarded-for": "192.0.2.1",
        ...(path === "/v1/models" ? {} : { authorization: "Bearer synthetic", "x-api-key": "synthetic" }),
      },
      ...(method === "POST" ? { body: smallBody } : {}),
    });
    expectResponse(got, 200, JSON.stringify({ ok: world }), label);
    expectHeaderAbsent(got, "x-stub-forwarded-for", label);
    for (const name of ["x-stub-authorization", "x-stub-x-api-key"]) {
      if (world === "proxy" && path !== "/v1/models") expectHeader(got, name, "present", label);
      else expectHeaderAbsent(got, name, label);
    }
    if (world === "payments" || path === "/balance") expectHeader(got, "cache-control", "no-store", label);
  }

  // Static cache rules live in the fallback handle and must never leak onto an ordinary API response.
  got = await request("/v1/models");
  expectResponse(got, 200, '{"ok":"proxy"}', "model catalog API");
  expectHeaderAbsent(got, "cache-control", "model catalog API");

  // reverse_proxy treats an upstream HTTP response as a successful exchange regardless of status. Pin that
  // boundary so status-aware handle_errors matchers cannot accidentally mask application responses.
  for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) {
    got = await request(path, { method: "POST", headers: { "x-stub-status": "413" }, body: smallBody });
    expectResponse(got, 413, '{"error":"upstream_413"}', `${path} genuine upstream 413 passthrough`);
    expectHeaderAbsent(got, "x-should-retry", `${path} genuine upstream 413 passthrough`);
  }
  got = await request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stub-status": "418" },
    body: smallBody,
  });
  expectResponse(got, 418, '{"error":"upstream_418"}', "Anthropic upstream 4xx passthrough");
  expectHeaderAbsent(got, "x-should-retry", "Anthropic upstream 4xx passthrough");

  got = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stub-status": "500" },
    body: smallBody,
  });
  expectResponse(got, 500, '{"error":"upstream_500"}', "OpenAI upstream 5xx passthrough");
  expectHeaderAbsent(got, "x-should-retry", "OpenAI upstream 5xx passthrough");

  got = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stub-status": "429" },
    body: smallBody,
  });
  expectResponse(got, 429, '{"error":"upstream_429"}', "OpenAI upstream 429 passthrough");
  expectHeader(got, "retry-after", "7", "OpenAI upstream 429 passthrough");
  expectHeaderAbsent(got, "x-should-retry", "OpenAI upstream 429 passthrough");

  // Confirmed billing metadata belongs to the proxy response. Caddy must preserve it on application
  // failures, while its own outage responses below cannot assert what happened in the ledger.
  for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) {
    for (const [status, outcome] of [[502, "not_charged"], [504, "charged"]] as const) {
      const label = `${path} confirmed billing ${outcome}`;
      got = await request(path, {
        method: "POST",
        headers: { "x-stub-status": String(status), "x-stub-billing-outcome": outcome },
        body: smallBody,
      });
      expectResponse(got, status, `{"error":"upstream_${status}"}`, label);
      expectHeader(got, "nullsink-billing-outcome", outcome, label);
      expectHeader(got, "x-should-retry", "true", label);
    }
  }

  // Override the stub's cache policy while preserving upstream errors and retry advice.
  for (const path of ["/balance", "/rails", "/buy", "/order-status"]) {
    for (const status of [401, 422, 429, 500]) {
      const label = `${path} upstream ${status}`;
      got = await request(path, {
        headers: { "x-stub-status": String(status) },
        ...(path === "/buy" || path === "/order-status" ? { method: "POST", body: smallBody } : {}),
      });
      expectResponse(got, status, `{"error":"upstream_${status}"}`, label);
      expectHeader(got, "cache-control", "no-store", label);
      if (status === 429) expectHeader(got, "retry-after", "7", label);
    }
  }

  const large = new Uint8Array(32 * 1024 * 1024 + 1).fill(0x61);
  got = await request("/v1/messages", { method: "POST", body: large });
  expectResponse(
    got,
    413,
    '{"type":"error","error":{"type":"request_too_large","message":"payload_too_large"}}',
    "Anthropic edge body cap",
  );
  expectHeader(got, "x-should-retry", "false", "Anthropic edge body cap");
  expectHeaderAbsent(got, "nullsink-billing-outcome", "Anthropic edge body cap");
  expectJson(got, "Anthropic edge body cap");

  for (const [path, body] of [
    ["/v1/chat/completions", large], ["/v1/responses", large],
    [sealedChat, large], [sealedChat, new Blob([large]).stream()],
  ] as const) {
    got = await request(path, { method: "POST", body });
    expectResponse(
      got,
      413,
      '{"error":{"message":"payload_too_large","type":"invalid_request_error","code":"payload_too_large"}}',
      `${path} edge body cap`,
    );
    expectHeader(got, "x-should-retry", "false", `${path} edge body cap`);
    expectHeaderAbsent(got, "nullsink-billing-outcome", `${path} edge body cap`);
    expectJson(got, `${path} edge body cap`);
  }

  const paymentAtLimit = new Uint8Array(4 * 1024).fill(0x61);
  got = await request("/buy", { method: "POST", body: paymentAtLimit });
  expectResponse(got, 200, '{"ok":"payments"}', "/buy exact 4 KiB body cap");

  const paymentBody = new Uint8Array(4 * 1024 + 1).fill(0x61);
  for (const path of ["/buy", "/order-status"]) {
    // Exercise both a fixed Content-Length body and an unknown-length stream. The latter pins the reason the
    // Caddy cap exists in addition to the app's header precheck: chunked requests have no declared length.
    const body = path === "/buy" ? paymentBody : streamedBytes(4 * 1024 + 1);
    got = await request(path, { method: "POST", body });
    expectResponse(got, 413, '{"error":"payload_too_large"}', `${path} edge body cap`);
    expectHeader(got, "cache-control", "no-store", `${path} edge body cap`);
    expectJson(got, `${path} edge body cap`);
  }
}

async function exerciseRefusedUpstreams(): Promise<void> {
  const smallBody = "{}";
  let got = await request("/v1/messages", { method: "POST", body: smallBody });
  expectResponse(
    got,
    503,
    '{"type":"error","error":{"type":"api_error","message":"service_unavailable"}}',
    "Anthropic edge outage",
  );
  expectHeader(got, "x-should-retry", "true", "Anthropic edge outage");
  expectHeaderAbsent(got, "nullsink-billing-outcome", "Anthropic edge outage");
  expectJson(got, "Anthropic edge outage");

  for (const path of ["/v1/chat/completions", "/v1/responses", sealedChat]) {
    got = await request(path, { method: "POST", body: smallBody });
    expectResponse(
      got,
      503,
      '{"error":{"message":"service_unavailable","type":"server_error","code":"service_unavailable"}}',
      `${path} edge outage`,
    );
    expectHeader(got, "x-should-retry", path === sealedChat ? "false" : "true", `${path} edge outage`);
    expectHeaderAbsent(got, "nullsink-billing-outcome", `${path} edge outage`);
    expectJson(got, `${path} edge outage`);
  }

  got = await request("/v1/models");
  expectResponse(got, 503, '{"error":"proxy_error"}', "/v1/models edge outage");
  expectJson(got, "/v1/models edge outage");
  expectHeader(got, "cache-control", "no-store", "/v1/models edge outage");

  got = await request("/balance");
  expectResponse(got, 503, '{"error":"proxy_error"}', "/balance edge outage");
  expectHeader(got, "cache-control", "no-store", "/balance edge outage");
  expectJson(got, "/balance edge outage");

  for (const path of ["/buy", "/order-status"]) {
    got = await request(path, { method: "POST", body: smallBody });
    expectResponse(got, 503, '{"error":"payments_error"}', `${path} edge outage`);
    expectHeader(got, "cache-control", "no-store", `${path} edge outage`);
    expectJson(got, `${path} edge outage`);
  }
  got = await request("/rails");
  expectResponse(got, 503, '{"error":"payments_error"}', "/rails edge outage");
  expectHeader(got, "cache-control", "no-store", "/rails edge outage");
  expectJson(got, "/rails edge outage");
}

async function exerciseSealedDisconnect(): Promise<void> {
  const requestTimeout = AbortSignal.timeout(30_000);
  const response = await fetch(BASE + sealedChat, {
    method: "POST", headers: { "x-stub-quiet-stream": "true" }, signal: requestTimeout,
  });
  const reader = response.body!.getReader();
  if ((await reader.read()).done) fail("sealed disconnect", "expected an open stream");
  await Promise.race([
    Promise.all([reader.cancel(), sealedDisconnect.promise]),
    Bun.sleep(2_000).then(() => fail("sealed disconnect", "reader cancellation did not reach the proxy in time")),
  ]);
  requestTimeout.throwIfAborted();
}

async function exercisePrivateRuntimeLogs(): Promise<void> {
  const response = await fetch(`${BASE}/v1/messages?private=${sensitiveMarkers[3]}`, {
    method: "POST",
    body: "{}",
    headers: {
      "x-stub-quiet-stream": "true",
      "x-api-key": sensitiveMarkers[0],
      authorization: `Bearer ${sensitiveMarkers[1]}`,
      cookie: `session=${sensitiveMarkers[2]}`,
    },
    signal: AbortSignal.timeout(5_000),
  });
  const reader = response.body!.getReader();
  if ((await reader.read()).done) fail("runtime log privacy", "expected an open stream before disconnecting");
  await reader.cancel();

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const log = readFileSync(logPath, "utf8");
    const events = log.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    if (events.some((event) => "request" in event) || sensitiveMarkers.some((marker) => log.includes(marker))) {
      fail("runtime log privacy", "request metadata or synthetic credentials appeared in Caddy logs");
    }
    // The error must still be observable: disabling logging entirely is not a privacy fix.
    if (events.some((event) => event.logger === "http.handlers.reverse_proxy"
      && (event.level === "warn" || event.level === "error") && event.msg === "aborting with incomplete response")) return;
    await Bun.sleep(20);
  }
  fail("runtime log privacy", "expected the interrupted stream to remain logged");
}

// Use protocol-specific Node-compatible HTTP APIs under Bun instead of its fetch upload path.
// HTTP/2 has DATA frames rather than chunked encoding; omitting Content-Length exercises its streaming case.
function upload(base: string, path: string, body: Buffer, fixed: boolean, protocol: "h1" | "h2", token: string): Promise<Observed> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-api-key": token };
  if (fixed) headers["content-length"] = String(body.length);
  else if (protocol === "h1") headers["transfer-encoding"] = "chunked";
  return new Promise((resolve, reject) => {
    function done(status: number, incoming: Record<string, unknown>, chunks: Buffer[]) {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(incoming)) {
        if (!name.startsWith(":") && value !== undefined) responseHeaders.set(name, String(value));
      }
      resolve({ response: new Response(null, { status, headers: responseHeaders }), body: Buffer.concat(chunks).toString() });
    }
    if (protocol === "h1") {
      const req = httpsRequest(base + path, { method: "POST", headers, rejectUnauthorized: false, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("error", reject);
        res.on("end", () => {
          if (!res.complete || res.httpVersion !== "1.1") return reject(new Error("incomplete HTTP/1.1 response"));
          done(res.statusCode!, res.headers, chunks);
        });
      });
      req.setTimeout(30_000, () => req.destroy(new Error("HTTP/1.1 upload timed out")));
      req.on("error", reject);
      req.end(body);
      return;
    }
    const session = http2Connect(base, { rejectUnauthorized: false });
    session.on("error", reject);
    const req = session.request({ ":method": "POST", ":path": path, ...headers });
    const chunks: Buffer[] = [];
    let incoming: Record<string, unknown> = {};
    req.on("response", (value) => { incoming = value; });
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("error", (error) => { session.destroy(); reject(error); });
    req.on("end", () => {
      session.close();
      done(Number(incoming[":status"]), incoming, chunks);
    });
    req.setTimeout(30_000, () => req.destroy(new Error("HTTP/2 upload timed out")));
    req.end(body);
  });
}

// Keep markers visible inside syntactically valid frames: a logger dumping either opaque body must fail
// this test. Cryptographic authentication/decryption are exercised by the reference Go client tests.
async function exerciseSealedLogPrivacy(publicBase: string, relayPort: number, socket: string, token: string): Promise<void> {
  const providerKey = "sealed-provider-credential-canary";
  const reportMarker = "sealed-private-billing-canary";
  const prompt = "sealed-prompt-content-canary";
  const reply = "sealed-reply-content-canary";
  const frame = (marker: string) => {
    const bytes = Buffer.from(marker);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  const requestBody = frame(prompt);
  const responseBody = frame(reply);
  const logs = [
    { name: "body-edge", offset: statSync(join(work, "body-edge.log")).size, witness: "aborting with incomplete response" },
    { name: "body-private", offset: statSync(join(work, "body-private.log")).size, witness: "aborting with incomplete response" },
    { name: "sealed-relay", offset: 0, witness: "sealed usage rejected reason=" },
  ];
  let attempts = 0;
  let interrupted: ServerResponse | undefined;
  const provider = createServer(async (req, res) => {
    attempts++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.headers.authorization !== `Bearer ${providerKey}` || !Buffer.concat(chunks).equals(requestBody)) {
      res.writeHead(400).end();
      return;
    }
    res.setHeader("ehbp-response-nonce", "a5".repeat(32));
    if (attempts === 1) {
      interrupted = res;
      res.setHeader("content-type", "text/event-stream");
      res.write(responseBody);
    } else {
      res.setHeader("x-tinfoil-usage-metrics", reportMarker);
      res.end(responseBody);
    }
  });
  let relay: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await new Promise<void>((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("loopback provider did not bind");
    const fd = openSync(join(work, "sealed-relay.log"), "w");
    try {
      relay = Bun.spawn([process.execPath, join(CORE_ROOT, "test/support/sealed-chaos-service.ts"), "relay",
        socket, String(address.port), token, String(relayPort), providerKey], {
        env: { PATH: process.env.PATH ?? "" }, stdout: fd, stderr: fd,
      });
    } finally {
      closeSync(fd);
    }
    await waitForReady(relay, `http://127.0.0.1:${relayPort}/healthz`);
    const send = () => fetch(publicBase + sealedChat, {
      method: "POST", body: requestBody, signal: AbortSignal.timeout(5_000),
      tls: { rejectUnauthorized: false }, // This disposable edge uses a local CA.
      headers: { authorization: `Bearer ${token}`, "ehbp-encapsulated-key": "d7".repeat(32),
        "x-tinfoil-enclave-url": "https://inference.tinfoil.sh" },
    });
    const first = await send();
    const reader = first.body!.getReader();
    const received = Buffer.alloc(responseBody.length);
    let length = 0;
    while (length < received.length) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length > received.length - length) fail("sealed log privacy", "unexpected response bytes");
      received.set(chunk.value, length);
      length += chunk.value.length;
    }
    if (first.status !== 200 || !interrupted || length !== responseBody.length || !received.equals(responseBody)) {
      fail("sealed log privacy", "the marked reply did not pass through both edges");
    }
    interrupted.destroy();
    if (await reader.read().then(() => true, () => false)) fail("sealed log privacy", "reset stream ended normally");

    const second = await send();
    if (second.status !== 200 || !Buffer.from(await second.arrayBuffer()).equals(responseBody)) {
      fail("sealed log privacy", "marked billing failure did not reach the relay");
    }
    const paused = await send();
    await paused.arrayBuffer();
    if (paused.status !== 503 || attempts !== 2) fail("sealed log privacy", "expected two dispatched calls and a paused relay");

    const markers = [prompt, reply, token, providerKey, reportMarker];
    for (const { name, offset, witness } of logs) {
      const log = readFileSync(join(work, name + ".log")).subarray(offset).toString("utf8");
      if (!log.includes(witness)) fail("sealed log privacy", `missing positive control in ${name}`);
      if (markers.some(marker => log.includes(marker))) fail("sealed log privacy", `sensitive test marker in ${name}`);
    }
    console.log("sealed log privacy: interrupted reply and billing error observable; both edges and relay passed");
  } finally {
    if (relay) { relay.kill(); await relay.exited; }
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}

async function exerciseRuntimeBodies(): Promise<void> {
  // The old 64MiB body-consuming stub missed Bun's production 32MiB pre-handler rejection. Boot the real
  // composition root, with an in-memory ledger and local-only provider endpoints, behind both Caddy hops.
  const socketDir = mkdtempSync("/tmp/nsk-caddy-"); // Unix socket paths must stay short on macOS.
  const token = "synthetic-body-limit-token";
  const hash = hashToken(token);
  const privateBase = `http://127.0.0.1:${EDGE_PORT + 1}`;
  const publicBase = `https://127.0.0.1:${EDGE_PORT + 2}`;
  let balances: ReturnType<typeof openDb> | undefined;
  let ledger: ReturnType<typeof serveLedgerSocket> | undefined;
  let reservation: ReturnType<typeof Bun.serve> | undefined;
  let proxy: ReturnType<typeof Bun.spawn> | undefined;
  let privateProxy: ReturnType<typeof startEdge> | undefined;
  let publicProxy: ReturnType<typeof startEdge> | undefined;
  try {
    balances = openDb(":memory:");
    balances.credit(hash, 2_000_000);
    ledger = serveLedgerSocket({ path: join(socketDir, "ledger.sock"), balances });
    reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port!;
    await reservation.stop(true);
    reservation = undefined;
    const runtimeLog = openSync(join(work, "body-proxy.log"), "w");
    try {
      proxy = Bun.spawn([process.execPath, join(CORE_ROOT, "src/proxy.ts")], {
        env: {
          PATH: process.env.PATH ?? "", HOST: "127.0.0.1", PORT: String(port),
          LEDGER_SOCK: join(socketDir, "ledger.sock"), HOLD_ESTIMATOR: "byte",
          ANTHROPIC_API_KEY: "synthetic-provider-key", OPENAI_API_KEY: "synthetic-provider-key",
          ANTHROPIC_BASE_URL: "http://127.0.0.1:1", OPENAI_BASE_URL: "http://127.0.0.1:1",
        },
        stdout: runtimeLog, stderr: runtimeLog,
      });
    } finally {
      closeSync(runtimeLog);
    }
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (proxy.exitCode !== null) fail("runtime startup", "proxy exited before health check");
      try {
        ready = (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) })).ok;
        if (ready) break;
      } catch { /* startup */ }
      await Bun.sleep(50);
    }
    if (!ready) fail("runtime startup", "proxy health check timed out");
    // Both hops import the production route policy. Peer/firewall restrictions have separate Ansible tests.
    privateProxy = startEdge(port, port, privateBase, "body-private");
    await waitForReady(privateProxy, privateBase);
    publicProxy = startEdge(EDGE_PORT + 1, EDGE_PORT + 1, publicBase, "body-edge");
    await waitForReady(publicProxy, publicBase);
    const sealed = await upload(publicBase, sealedChat, Buffer.from([0, 255]), true, "h2", token);
    expectStatus(sealed, 404, "sealed chat disabled by default over both hops");
    const limit = 32 * 1024 * 1024;
    for (const size of [limit, limit + 1, 2 * limit + 1]) {
      const body = Buffer.alloc(size, 0x20);
      body.write("{}"); // Valid JSON padded to the exact byte boundary; no priced model or upstream call.
      for (const protocol of ["h1", "h2"] as const) {
        for (const fixed of [true, false]) {
          for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) {
            const label = `${protocol} ${fixed ? "fixed" : "streamed"} ${size} ${path} real runtime/two hops`;
            const got = await upload(publicBase, path, body, fixed, protocol, token)
              .catch((error) => fail(label, `transport failed: ${String(error)}`));
            const oversized = size > limit;
            expectStatus(got, oversized ? 413 : 400, label);
            // Verify the actual TLS response for each supported protocol.
            expectHeaderAbsent(got, "alt-svc", label);
            expectJson(got, label);
            expectHeader(got, "x-should-retry", "false", label);
            expectHeaderAbsent(got, "nullsink-billing-outcome", label);
            const error = JSON.parse(got.body).error;
            if (error.message !== (oversized ? "payload_too_large" : "unsupported_model")) fail(label, "wrong JSON error");
            if (error.type !== (path === "/v1/messages" && oversized ? "request_too_large" : "invalid_request_error")) fail(label, "wrong provider envelope");
          }
        }
      }
    }
    if (balances.getBalance(hash) !== 2_000_000 || balances.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM holds").get()?.n !== 0) {
      fail("runtime body limit", "body rejection changed financial state");
    }
    console.log("caddy actual-runtime TLS: HTTP/1.1 + HTTP/2, no HTTP/3 advertisement; fixed + streamed, exact + over body limits: OK");
    // Keep the same funded ledger, public TLS edge, and private edge. Replace the production process
    // with the same sealed handler wired exclusively to the fault-injecting loopback provider.
    proxy.kill();
    await proxy.exited;
    proxy = undefined;
    await exerciseSealedLogPrivacy(publicBase, port, join(socketDir, "ledger.sock"), token);
  } catch (error) {
    for (const name of ["body-proxy", "body-private", "body-edge"]) {
      try { console.error(readFileSync(join(work, name + ".log"), "utf8")); } catch { /* not started */ }
    }
    throw error;
  } finally {
    for (const child of [publicProxy, privateProxy, proxy]) {
      if (child) {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    }
    if (reservation) await reservation.stop(true);
    ledger?.stop();
    balances?.db.close();
    rmSync(socketDir, { recursive: true, force: true });
  }
}

let proxyStub: ReturnType<typeof startStub> | undefined;
let paymentsStub: ReturnType<typeof startStub> | undefined;
let edge: ReturnType<typeof startEdge> | undefined;
try {
  proxyStub = startStub("proxy");
  paymentsStub = startStub("payments");
  const proxyPort = proxyStub.port;
  const paymentsPort = paymentsStub.port;
  if (proxyPort === undefined || paymentsPort === undefined) fail("stub startup", "Bun did not assign loopback ports");
  edge = startEdge(proxyPort, paymentsPort);
  await waitForReady(edge);
  await exerciseHealthyEdge();
  await exercisePrivateRuntimeLogs();
  await exerciseSealedDisconnect();

  await proxyStub.stop(true);
  proxyStub = undefined;
  await paymentsStub.stop(true);
  paymentsStub = undefined;
  await exerciseRefusedUpstreams();
  await exerciseRuntimeBodies();
  console.log("caddy edge contract: OK");
} catch (error) {
  // Preserve startup and runtime diagnostics when a contract assertion fails. All inputs are synthetic.
  try {
    console.error(readFileSync(logPath, "utf8"));
  } catch {
    // Caddy may not have started.
  }
  throw error;
} finally {
  if (proxyStub) await proxyStub.stop(true);
  if (paymentsStub) await paymentsStub.stop(true);
  if (edge) {
    if (edge.exitCode === null) edge.kill();
    await edge.exited;
  }
  rmSync(work, { recursive: true, force: true });
}
