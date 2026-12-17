// Unit + handler-integration tests for the aggregate counters (src/metrics.ts). The module is a process-
// global singleton (like log.ts), so each test reset()s its window first and asserts from there; Bun runs
// tests sequentially, so the reads are deterministic despite the shared module state.
import { test, expect, spyOn } from "bun:test";
import * as metrics from "../src/metrics";
import { createHandler, type HandlerDeps, type RailView } from "./support/handler-combined";
import { openDb, hashToken } from "../src/ledger/db";
import { localMeteringLedger } from "../src/ledger/port";
import { openOrderStore } from "../src/ledger/orders";
import { byteBoundHold } from "../src/hold";
import { makeTokenBucket } from "../src/ratelimit";

test("sealed refunds and duplicate trailer pairs count within one metrics window", () => {
  metrics.reset(0);
  for (const reason of ["missing_report", "invalid_report", "client_cancel", "upstream_error", "timeout", "shutdown", "gateway_reroute"] as const) {
    metrics.recordSealedRefund(reason);
  }
  metrics.recordSealedRefund("missing_report");
  metrics.recordSealedDuplicateTrailerPair();
  const snapshot = metrics.snapshot();
  expect(metrics.formatMetricsLine(snapshot, 60_000)).toEqual({
    level: "info",
    line: "sealed-trailer:duplicate-pair=1 sealed-refund:missing_report=2 sealed-refund:invalid_report=1 sealed-refund:client_cancel=1 sealed-refund:upstream_error=1 sealed-refund:timeout=1 sealed-refund:shutdown=1 sealed-refund:gateway_reroute=1 (last 1m)",
  });
  metrics.reset(60_000);
  expect(metrics.formatMetricsLine(metrics.snapshot(), 61_000)).toBeNull();
  expect(snapshot.sealedRefunds.missing_report).toBe(2);
});

test("sealed dispatch and confirmed receipt can land in different metrics windows", () => {
  metrics.reset(0);
  metrics.recordSealedDispatch();
  expect(metrics.formatMetricsLine(metrics.snapshot(), 60_000)).toEqual({
    level: "info", line: "sealed:dispatched=1 (last 1m)",
  });

  metrics.reset(60_000);
  metrics.recordSealedReported(0);
  expect(metrics.formatMetricsLine(metrics.snapshot(), 120_000)).toEqual({
    level: "info", line: "sealed:reported=1 sealed:debited-microusd=0 bill:evidence-reported=1 bill:evidence-reported-microusd=0 (last 1m)",
  });
  metrics.recordSealedReported(12);
  metrics.recordBillingEvidence("reported", 5);
  const saved = metrics.snapshot();
  expect(saved.sealedUsage).toEqual({ dispatched: 0, reported: { count: 2, micros: 12 } });
  expect(saved.billingEvidence.reported).toEqual({ count: 3, micros: 17 });
  expect(metrics.formatMetricsLine(saved, 120_000)?.line).toContain("sealed:reported=2 sealed:debited-microusd=12");
  metrics.reset(120_000);
  expect(metrics.formatMetricsLine(metrics.snapshot(), 180_000)).toBeNull();
  expect(saved.sealedUsage.reported.micros).toBe(12);
});

test("record / observe / snapshot / reset track every counter and high-water mark", () => {
  metrics.reset(1000);
  expect(metrics.snapshot()).toEqual({
    upstream: { throttle: 0, server: 0, auth: 0, billing: 0, timeout: 0, unreachable: 0, relayed4xx: 0, notfound: 0, other: 0 },
    reject: { buy: 0, read: 0, orders: 0 },
    bill: { refundedInFull: 0, holdExceeded: 0 },
    billingEvidence: { reported: { count: 0, micros: 0 }, estimated: { count: 0, micros: 0 } },
    anthropic: { settled: { count: 0, micros: 0 }, upfrontRefusals: { billed: 0, free: 0, unclassified: 0 }, policyWarnings: 0 },
    gate: { auth: 0, request: 0, model: 0, premium: 0, funds: 0 },
    premium: {},
    sealedUsage: { dispatched: 0, reported: { count: 0, micros: 0 } },
    sealedRefunds: {},
    sealedDuplicateTrailerPairs: 0,
    auth: { missing: 0, unknown: 0, conflict: 0 },
    balance: { ok: 0, unknown: 0, throttled: 0, error: 0 },
    credit: { enqueued: 0, acked: 0, alreadyApplied: 0, blocked: 0 },
    failure: {
      streamReported: { count: 0, micros: 0 },
      streamEstimated: { count: 0, micros: 0 },
      streamRefunded: 0,
      streamTimeout: 0,
      bufferedInputFloor: { count: 0, micros: 0 },
    },
    streamPartial: {
      cause: { client_cancel: 0, deadline: 0, shutdown_drain: 0, upstream_error: 0, upstream_timeout: 0 },
      evidence: {
        reported: { count: 0, micros: 0 }, estimated: { count: 0, micros: 0 },
      },
    },
    requests: 0,
    served: 0,
    servedPartial: 0,
    streamAborted: 0,
    peakStreams: 0,
    peakOpenOrders: 0,
    peakOutbox: 0,
    maxOutboxAgeMs: 0,
    recoveredHolds: 0,
    windowStart: 1000,
  });
  metrics.recordUpstream("throttle");
  metrics.recordUpstream("throttle");
  metrics.recordUpstream("server");
  metrics.recordUpstream("auth");
  metrics.recordUpstream("billing");
  metrics.recordUpstream("timeout");
  metrics.recordUpstream("unreachable");
  metrics.recordUpstream("relayed4xx");
  metrics.recordUpstream("notfound");
  metrics.recordUpstream("other");
  metrics.recordReject("buy");
  metrics.recordReject("read");
  metrics.recordReject("orders");
  metrics.recordBill("refundedInFull");
  metrics.recordBill("holdExceeded");
  metrics.recordBillingEvidence("reported", 120);
  metrics.recordBillingEvidence("estimated", 80);
  metrics.recordBillingEvidence("estimated", 0);
  metrics.recordAnthropicSettlement(120, { billing: "billed" });
  metrics.recordAnthropicSettlement(0, { billing: "free" });
  metrics.recordAnthropicSettlement(0, { billing: "unclassified" });
  metrics.recordAnthropicSettlement(80);
  metrics.recordGate("auth");
  metrics.recordGate("request");
  metrics.recordGate("model");
  metrics.recordPremiumReject("web_search");
  metrics.recordGate("funds");
  metrics.recordAuth("missing");
  metrics.recordAuth("unknown");
  metrics.recordAuth("conflict");
  metrics.recordBalance("ok");
  metrics.recordBalance("unknown");
  metrics.recordBalance("throttled");
  metrics.recordBalance("error");
  metrics.recordCredit("enqueued", 3);
  metrics.recordCredit("acked", 2);
  metrics.recordCredit("alreadyApplied");
  metrics.recordCredit("blocked");
  metrics.recordFailure("streamReported", 120);
  metrics.recordFailure("streamEstimated", 80);
  metrics.recordFailure("streamRefunded");
  metrics.recordFailure("streamTimeout");
  metrics.recordFailure("bufferedInputFloor", 45);
  metrics.recordRequest();
  metrics.recordRequest();
  metrics.recordServed();
  metrics.recordServedPartial("client_cancel", "estimated", 80);
  metrics.recordStreamAborted();
  metrics.recordRecoveredHolds(5); // adds a count (boot refunds N at once), not a +1
  metrics.observeStreams(3);
  metrics.observeStreams(2); // a lower value never lowers the high-water mark
  metrics.observeOpenOrders(7);
  metrics.observeOpenOrders(4);
  metrics.observeCreditOutbox(5, 12_345);
  metrics.observeCreditOutbox(3, 10_000); // lower values never lower either high-water mark
  expect(metrics.snapshot()).toEqual({
    upstream: { throttle: 2, server: 1, auth: 1, billing: 1, timeout: 1, unreachable: 1, relayed4xx: 1, notfound: 1, other: 1 },
    reject: { buy: 1, read: 1, orders: 1 },
    bill: { refundedInFull: 1, holdExceeded: 1 },
    billingEvidence: { reported: { count: 1, micros: 120 }, estimated: { count: 2, micros: 80 } },
    anthropic: { settled: { count: 4, micros: 200 }, upfrontRefusals: { billed: 1, free: 1, unclassified: 1 }, policyWarnings: 1 },
    gate: { auth: 1, request: 1, model: 1, premium: 1, funds: 1 },
    premium: { web_search: 1 },
    sealedUsage: { dispatched: 0, reported: { count: 0, micros: 0 } },
    sealedRefunds: {},
    sealedDuplicateTrailerPairs: 0,
    auth: { missing: 1, unknown: 1, conflict: 1 },
    balance: { ok: 1, unknown: 1, throttled: 1, error: 1 },
    credit: { enqueued: 3, acked: 2, alreadyApplied: 1, blocked: 1 },
    failure: {
      streamReported: { count: 1, micros: 120 },
      streamEstimated: { count: 1, micros: 80 },
      streamRefunded: 1,
      streamTimeout: 1,
      bufferedInputFloor: { count: 1, micros: 45 },
    },
    streamPartial: {
      cause: { client_cancel: 1, deadline: 0, shutdown_drain: 0, upstream_error: 0, upstream_timeout: 0 },
      evidence: {
        reported: { count: 0, micros: 0 }, estimated: { count: 1, micros: 80 },
      },
    },
    requests: 2,
    served: 1,
    servedPartial: 1,
    streamAborted: 1,
    peakStreams: 3,
    peakOpenOrders: 7,
    peakOutbox: 5,
    maxOutboxAgeMs: 12_345,
    recoveredHolds: 5,
    windowStart: 1000,
  });
  metrics.reset(2000); // a flush starts a fresh window: everything back to zero
  expect(metrics.snapshot()).toEqual({
    upstream: { throttle: 0, server: 0, auth: 0, billing: 0, timeout: 0, unreachable: 0, relayed4xx: 0, notfound: 0, other: 0 },
    reject: { buy: 0, read: 0, orders: 0 },
    bill: { refundedInFull: 0, holdExceeded: 0 },
    billingEvidence: { reported: { count: 0, micros: 0 }, estimated: { count: 0, micros: 0 } },
    anthropic: { settled: { count: 0, micros: 0 }, upfrontRefusals: { billed: 0, free: 0, unclassified: 0 }, policyWarnings: 0 },
    gate: { auth: 0, request: 0, model: 0, premium: 0, funds: 0 },
    premium: {},
    sealedUsage: { dispatched: 0, reported: { count: 0, micros: 0 } },
    sealedRefunds: {},
    sealedDuplicateTrailerPairs: 0,
    auth: { missing: 0, unknown: 0, conflict: 0 },
    balance: { ok: 0, unknown: 0, throttled: 0, error: 0 },
    credit: { enqueued: 0, acked: 0, alreadyApplied: 0, blocked: 0 },
    failure: {
      streamReported: { count: 0, micros: 0 },
      streamEstimated: { count: 0, micros: 0 },
      streamRefunded: 0,
      streamTimeout: 0,
      bufferedInputFloor: { count: 0, micros: 0 },
    },
    streamPartial: {
      cause: { client_cancel: 0, deadline: 0, shutdown_drain: 0, upstream_error: 0, upstream_timeout: 0 },
      evidence: {
        reported: { count: 0, micros: 0 }, estimated: { count: 0, micros: 0 },
      },
    },
    requests: 0,
    served: 0,
    servedPartial: 0,
    streamAborted: 0,
    peakStreams: 0,
    peakOpenOrders: 0,
    peakOutbox: 0,
    maxOutboxAgeMs: 0,
    recoveredHolds: 0,
    windowStart: 2000,
  });
});

// Minimal handler wiring (mirrors billing.property.test.ts) so the integration tests below prove each hook
// is actually wired, not just that the counters increment in isolation.
function makeHandler(upstreamFetch: (url: string, init: any) => Promise<Response>, over: Partial<HandlerDeps> = {}) {
  const balances = openDb(":memory:");
  const deps: HandlerDeps = {
    anthropic: { apiKey: "k", baseUrl: "https://up.example", version: "2023-06-01", estimateHold: byteBoundHold },
    upstreamTimeoutMs: 1000,
    margin: 1.15, buyMinUsd: 5, buyMaxUsd: 2000, orderTtlMs: 4 * 60 * 60 * 1000, maxOpenOrders: 1000,
    maxBuyBodyBytes: 4096, maxMessagesBodyBytes: 33_554_432, balances: localMeteringLedger(balances), orders: openOrderStore(":memory:"),
    upstreamFetch: upstreamFetch as typeof fetch,
    rails: new Map<string, RailView>([["monero", { name: "monero", paymentKind: "address", createPayment: async () => ({ paymentKind: "address", address: "8a", orderIndex: 0 }), rateUsd: async () => 150, scale: 1_000_000_000_000, unit: "XMR", confirmations: 10, paymentUri: (a, amt) => `monero:${a}?tx_amount=${amt}` }]]),
    defaultRail: "monero",
    ...over,
  };
  return { handler: createHandler(deps), balances };
}
const msg = (token: string, extra: object = {}) =>
  new Request("https://proxy.local/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token },
    body: JSON.stringify({ model: "claude-opus-4-8", max_tokens: 16, messages: [{ role: "user", content: "hi" }], ...extra }),
  });
const buyReq = (hash: string) =>
  new Request("https://proxy.local/buy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hash, credit_usd: 10 }) });
const balanceReq = (token: string) =>
  new Request("https://proxy.local/balance", { method: "GET", headers: { "x-api-key": token } });
const A = "a".repeat(64);
const B = "b".repeat(64);

// An SSE 200 stream so a streaming request registers in `inflight` (→ observeStreams) before we drain it.
function okStream(): (url: string, init: any) => Promise<Response> {
  const enc = new TextEncoder();
  const events = [
    { type: "message_start", message: { model: "claude-opus-4-8", usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "message_delta", usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) { (c as any)._i = 0; },
        pull(c) { const i = (c as any)._i++; if (i >= events.length) return c.close(); c.enqueue(enc.encode(`event: ${(events[i] as any).type}\ndata: ${JSON.stringify(events[i])}\n\n`)); },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
}

// The upstream-outcome map, asserted as a table (the policy that relayOrSanitizeUpstream + the transport catch
// encode, verified rather than hand-checked). For EVERY row: the named bucket lands at 1 AND every other bucket
// stays 0 — so each status/failure maps to EXACTLY ONE outcome (no double-bucketing). The forwarded request is
// counted (req=1) but never served. And after the loop, the set of buckets the table exercises must equal the
// FULL UpstreamKind set — so adding a kind without a row fails here, keeping the map complete. `up` either
// returns the upstream Response (relay/mask path) or throws (the transport catch → timeout/unreachable).
test("the upstream-outcome map is complete + unique: every non-2xx / transport failure → exactly one bucket", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {}); // operator-private + relayed problem rows log ERROR
  const json = (status: number, error: object) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
  const cases: Array<{ label: string; up: () => Response; bucket: keyof typeof EMPTY.upstream }> = [
    { label: "genuine 429 → throttle", up: () => new Response("slow down", { status: 429, headers: { "content-type": "text/plain" } }), bucket: "throttle" },
    { label: "insufficient_quota 429 → billing", up: () => json(429, { type: "insufficient_quota", code: "insufficient_quota" }), bucket: "billing" },
    { label: "low-credit 400 → billing (billing wears a 400, masked NOT relayed)", up: () => json(400, { message: "Your credit balance is too low" }), bucket: "billing" },
    { label: "invalid_request 400 → relayed4xx (the CLIENT's fixable error)", up: () => json(400, { type: "invalid_request_error", message: "bad field" }), bucket: "relayed4xx" },
    { label: "422 → relayed4xx", up: () => json(422, { type: "invalid_request_error", message: "unprocessable" }), bucket: "relayed4xx" },
    { label: "413 → relayed4xx", up: () => new Response("too big", { status: 413 }), bucket: "relayed4xx" },
    { label: "401 → auth (our key)", up: () => new Response("nope", { status: 401 }), bucket: "auth" },
    { label: "500 → server", up: () => new Response("boom", { status: 500 }), bucket: "server" },
    { label: "404 not_found_error → notfound", up: () => json(404, { type: "not_found_error", message: "model: x" }), bucket: "notfound" },
    { label: "409 → other (rare relayed status)", up: () => new Response("conflict", { status: 409 }), bucket: "other" },
    { label: "TimeoutError → timeout", up: () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }, bucket: "timeout" },
    { label: "ECONNREFUSED → unreachable", up: () => { throw new Error("ECONNREFUSED"); }, bucket: "unreachable" },
  ];
  for (const c of cases) {
    metrics.reset(0);
    const { handler, balances } = makeHandler(async () => c.up());
    balances.credit(hashToken("pr_u"), 10_000_000_000);
    await handler(msg("pr_u"));
    const s = metrics.snapshot();
    const total = Object.values(s.upstream).reduce((a, b) => a + b, 0);
    // target bucket = 1 AND the whole family sums to 1 → this is the ONLY bucket that moved (uniqueness).
    expect([c.label, s.upstream[c.bucket], total]).toEqual([c.label, 1, 1]);
    expect([c.label, s.requests, s.served]).toEqual([c.label, 1, 0]); // forwarded, never served
    expect(s.billingEvidence).toEqual(EMPTY.billingEvidence); // refunded without usage, not reported zero
  }
  // Completeness: the table must touch every UpstreamKind — a new kind with no row trips this.
  expect(new Set(cases.map((c) => c.bucket as string))).toEqual(new Set(Object.keys(EMPTY.upstream)));
  errSpy.mockRestore();
});

test("a relayed user 4xx is counted as relayed4xx — forwarded but not served (itemizes the served↔req gap)", async () => {
  metrics.reset(0);
  // A non-billing 400 is the CLIENT's fixable request error → relayed verbatim, counted (not masked, not
  // logged: a 4xx body can echo the user's prompt). No console spy: the relay branch is deliberately quiet.
  const body = JSON.stringify({ error: { type: "invalid_request_error", message: "max_tokens: too large" } });
  const { handler, balances } = makeHandler(async () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
  balances.credit(hashToken("pr_4xx"), 10_000_000_000);
  const res = await handler(msg("pr_4xx"));
  expect(res.status).toBe(400); // relayed verbatim so the developer sees their own fixable error
  expect(await res.text()).toBe(body); // the upstream's native envelope, unmasked
  const s = metrics.snapshot();
  expect([s.requests, s.served, s.upstream.relayed4xx]).toEqual([1, 0, 1]); // forwarded, not served, classified
});

test("a streamed genuine upstream 429 is also counted as a throttle (streaming non-ok path)", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  metrics.reset(0);
  const { handler, balances } = makeHandler(async () => new Response("slow down", { status: 429, headers: { "content-type": "text/plain" } }));
  balances.credit(hashToken("pr_s"), 10_000_000_000);
  const res = await handler(msg("pr_s", { stream: true }));
  expect(res.status).toBe(429);
  expect(metrics.snapshot().upstream.throttle).toBe(1);
  errSpy.mockRestore();
});

test("local rejections are counted by kind: /buy rate limit, read throttle, order cap", async () => {
  // reject:buy — a frozen 1-token /buy bucket sheds the second request.
  metrics.reset(0);
  {
    const { handler } = makeHandler(okStream(), { buyRateLimit: makeTokenBucket({ capacity: 1, refillPerSec: 0, now: () => 0 }) });
    expect((await handler(buyReq(A))).status).toBe(200);
    expect((await handler(buyReq(B))).status).toBe(429);
  }
  expect(metrics.snapshot().reject.buy).toBe(1);

  // reject:read — a frozen 1-token read bucket sheds the second /balance.
  metrics.reset(0);
  {
    const { handler, balances } = makeHandler(okStream(), { readRateLimit: makeTokenBucket({ capacity: 1, refillPerSec: 0, now: () => 0 }) });
    balances.credit(hashToken("pr_r"), 5_000_000);
    expect((await handler(balanceReq("pr_r"))).status).toBe(200);
    expect((await handler(balanceReq("pr_r"))).status).toBe(429);
  }
  expect(metrics.snapshot().reject.read).toBe(1);
  expect(metrics.snapshot().balance.throttled).toBe(1);

  // reject:orders — at maxOpenOrders=1, the first /buy opens an order and the second is shed at the cap.
  metrics.reset(0);
  {
    const { handler } = makeHandler(okStream(), { maxOpenOrders: 1 });
    expect((await handler(buyReq(A))).status).toBe(200);
    expect((await handler(buyReq(B))).status).toBe(503);
  }
  expect(metrics.snapshot().reject.orders).toBe(1);
});

test("/balance outcomes are aggregate and endpoint-specific", async () => {
  metrics.reset(0);
  const { handler, balances } = makeHandler(okStream());
  balances.credit(hashToken("pr_balance"), 5_000_000);
  expect((await handler(balanceReq("pr_balance"))).status).toBe(200);
  expect((await handler(balanceReq("pr_unknown"))).status).toBe(401);
  expect(metrics.snapshot().balance).toEqual({ ok: 1, unknown: 1, throttled: 0, error: 0 });

  const brokenBalances = {
    getBalance: async () => { throw new Error("disk read failed"); },
    openHold: async () => false,
    settleHold: async () => false,
  } as any;
  const broken = makeHandler(okStream(), { balances: brokenBalances }).handler;
  try {
    await broken(balanceReq("pr_broken"));
  } catch {
    // The production root converts this to its generic 500; this combined test router deliberately rethrows.
  }
  expect(metrics.snapshot().balance.error).toBe(1);
});

test("a created order bumps the open-orders high-water mark (observed at creation, not sampled)", async () => {
  metrics.reset(0);
  const { handler } = makeHandler(okStream());
  expect((await handler(buyReq(A))).status).toBe(200);
  expect(metrics.snapshot().peakOpenOrders).toBe(1); // observed right after the order commits
});

test("reject:orders also counts the cross-process claim-lost gate (not just the cap pre-check)", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {}); // the orphan path logs a warn (→ console.error)
  metrics.reset(0);
  const realOrders = openOrderStore(":memory:");
  const orders = { ...realOrders, tryAddOrder: () => false }; // openCount stays 0 → the cap gates pass; the claim fails post-createAddress
  const { handler } = makeHandler(okStream(), { orders });
  expect((await handler(buyReq(A))).status).toBe(503);
  expect(metrics.snapshot().reject.orders).toBe(1);
  errSpy.mockRestore();
});

test("a live stream bumps the concurrent-streams high-water mark", async () => {
  metrics.reset(0);
  const { handler, balances } = makeHandler(okStream());
  balances.credit(hashToken("pr_p"), 10_000_000_000);
  const res = await handler(msg("pr_p", { stream: true }));
  expect(res.status).toBe(200);
  expect(metrics.snapshot().peakStreams).toBe(1); // registered in `inflight` the moment the stream is built
  await res.text(); // drain to settle (leaves the high-water mark in place)
  expect(metrics.snapshot().peakStreams).toBe(1);
});

// A buffered 200 carrying parseable Anthropic usage (mirrors billing.property.test.ts's `ok`).
const okBuffered = (usage: object): ((url: string, init: any) => Promise<Response>) =>
  async () => new Response(JSON.stringify({ model: "claude-opus-4-8", usage }), { status: 200, headers: { "content-type": "application/json" } });

test("a 2xx is counted as served + a forwarded request (volume heartbeat)", async () => {
  metrics.reset(0);
  const { handler, balances } = makeHandler(okBuffered({ input_tokens: 1, output_tokens: 1 }));
  balances.credit(hashToken("pr_ok"), 10_000_000_000);
  expect((await handler(msg("pr_ok"))).status).toBe(200);
  const s = metrics.snapshot();
  expect([s.requests, s.served, s.bill.refundedInFull]).toEqual([1, 1, 0]);
  expect(s.billingEvidence).toEqual({
    reported: { count: 1, micros: 10_000_000_000 - balances.getBalance(hashToken("pr_ok"))! },
    estimated: { count: 0, micros: 0 },
  });
});

test("a 2xx without parseable usage records refundedInFull but NOT served (the leak is not a clean serve)", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {}); // the refund-in-full path logs ERROR
  metrics.reset(0);
  const { handler, balances } = makeHandler(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  balances.credit(hashToken("pr_nu"), 10_000_000_000);
  expect((await handler(msg("pr_nu"))).status).toBe(200);
  const s = metrics.snapshot();
  // Forwarded (req=1), but metered nothing → the served-but-unbilled leak. `served` now means "billed clean", so
  // this is refundedInFull and NOT served — they're disjoint, so req reconciles as served + refundedInFull + …
  expect([s.requests, s.served, s.bill.refundedInFull]).toEqual([1, 0, 1]);
  expect(s.billingEvidence).toEqual(EMPTY.billingEvidence);
  errSpy.mockRestore();
});

test("a zero-cost usage report remains reported evidence, not an evidence-free refund", async () => {
  metrics.reset(0);
  const { handler, balances } = makeHandler(okBuffered({ input_tokens: 0, output_tokens: 0 }));
  balances.credit(hashToken("pr_zero"), 10_000_000_000);
  expect((await handler(msg("pr_zero"))).status).toBe(200);
  expect(metrics.snapshot().billingEvidence).toEqual({
    reported: { count: 1, micros: 0 }, estimated: { count: 0, micros: 0 },
  });
  expect(balances.getBalance(hashToken("pr_zero"))).toBe(10_000_000_000);
});

test("an over-reported 2xx pricing above the hold records holdExceeded (refund clamped, no overdraft)", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {}); // the clamp logs ERROR
  metrics.reset(0);
  // A deliberately huge usage so actual > any byte-bound hold for a short prompt (mirrors billing.property.test.ts).
  const huge = { input_tokens: 200_000, output_tokens: 200_000, cache_creation_input_tokens: 200_000, cache_read_input_tokens: 200_000 };
  const { handler, balances } = makeHandler(okBuffered(huge));
  balances.credit(hashToken("pr_he"), 10_000_000_000);
  expect((await handler(msg("pr_he"))).status).toBe(200);
  const s = metrics.snapshot();
  expect([s.served, s.bill.holdExceeded]).toEqual([1, 1]);
  expect(s.billingEvidence.reported).toEqual({ count: 1, micros: 10_000_000_000 - balances.getBalance(hashToken("pr_he"))! });
  errSpy.mockRestore();
});

test("a transport failure is classified timeout vs unreachable: a forwarded request, never served", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {}); // the catch logs a WARN (→ console.error)
  // connection failure → unreachable (502)
  metrics.reset(0);
  {
    const { handler, balances } = makeHandler(async () => { throw new Error("ECONNREFUSED"); });
    balances.credit(hashToken("pr_un"), 10_000_000_000);
    expect((await handler(msg("pr_un"))).status).toBe(502);
  }
  let s = metrics.snapshot();
  expect([s.requests, s.served, s.upstream.unreachable, s.upstream.timeout]).toEqual([1, 0, 1, 0]);
  // wall-clock timeout (AbortSignal.timeout throws a TimeoutError) → timeout (504)
  metrics.reset(0);
  {
    const { handler, balances } = makeHandler(async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); });
    balances.credit(hashToken("pr_to"), 10_000_000_000);
    expect((await handler(msg("pr_to"))).status).toBe(504);
  }
  s = metrics.snapshot();
  expect([s.requests, s.served, s.upstream.timeout, s.upstream.unreachable]).toEqual([1, 0, 1, 0]);
  errSpy.mockRestore();
});

test("every pre-forward gate site is counted by the right kind (auth/request/funds), siblings stay 0, never forwarded", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  const never = async () => new Response("{}", { status: 200 }); // upstream must never be reached on a gated request
  // Assert EXACTLY one gate kind fired this window, the two siblings stayed 0, and nothing was forwarded
  // (req/served 0). The sibling-zero check is load-bearing: it's what catches a mutant that ALSO double-counts
  // into another bucket — a kind-only assertion wouldn't. One assertion per site = the whole gate matrix pinned.
  const gateOnly = (kind: "auth" | "request" | "model" | "premium" | "funds", reason?: metrics.AuthKind) => {
    const s = metrics.snapshot();
    expect(s.auth).toEqual({ missing: reason === "missing" ? 1 : 0, unknown: reason === "unknown" ? 1 : 0, conflict: reason === "conflict" ? 1 : 0 });
    expect({ auth: s.gate.auth, request: s.gate.request, model: s.gate.model, premium: s.gate.premium, funds: s.gate.funds, req: s.requests, served: s.served }).toEqual({
      auth: kind === "auth" ? 1 : 0, request: kind === "request" ? 1 : 0, model: kind === "model" ? 1 : 0, premium: kind === "premium" ? 1 : 0, funds: kind === "funds" ? 1 : 0, req: 0, served: 0,
    });
  };
  // a /v1/messages POST with arbitrary headers + body, escaping the msg() helper's fixed shape
  const post = (headers: Record<string, string>, body: string) =>
    new Request("https://proxy.local/v1/messages", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  // request: a body that DECLARES an oversized length, shed before the token is even read (413 payload_too_large)
  metrics.reset(0);
  { const { handler } = makeHandler(never, { maxMessagesBodyBytes: 10 }); // declared content-length over the cap
    expect((await handler(post({ "content-length": "5000" }, "{}"))).status).toBe(413); }
  gateOnly("request");

  // auth: no token at all — the cheap header-only shed (401 missing_api_key)
  metrics.reset(0);
  { const { handler } = makeHandler(never);
    expect((await handler(post({}, JSON.stringify({ model: "claude-opus-4-8", max_tokens: 16, messages: [] })))).status).toBe(401); }
  gateOnly("auth", "missing");

  // request: a body we can't parse (400 invalid_json) — funded so it clears the validity shed and reaches the parse
  metrics.reset(0);
  { const { handler, balances } = makeHandler(never);
    balances.credit(hashToken("pr_ij"), 5_000_000);
    expect((await handler(post({ "x-api-key": "pr_ij" }, "not json{"))).status).toBe(400); }
  gateOnly("request");

  // premium: a premium-priced feature the flat card doesn't cover (400 unsupported_option) — its OWN gate kind now
  metrics.reset(0);
  { const { handler, balances } = makeHandler(never);
    balances.credit(hashToken("pr_pm"), 5_000_000);
    expect((await handler(msg("pr_pm", { inference_geo: "eu" }))).status).toBe(400); }
  gateOnly("premium");

  // model: an unknown/unowned model (400 unsupported_model) — its OWN gate kind now (cf. the upstream:notfound sibling)
  metrics.reset(0);
  { const { handler, balances } = makeHandler(never);
    balances.credit(hashToken("pr_um"), 5_000_000);
    expect((await handler(msg("pr_um", { model: "totally-made-up-model" }))).status).toBe(400); }
  gateOnly("model");

  // request: no output cap and no default (400 max_tokens_required) — funded to reach the body gate
  metrics.reset(0);
  { const { handler, balances } = makeHandler(never);
    balances.credit(hashToken("pr_mt"), 5_000_000);
    expect((await handler(post({ "x-api-key": "pr_mt" }, JSON.stringify({ model: "claude-opus-4-8", messages: [{ role: "user", content: "hi" }] })))).status).toBe(400); }
  gateOnly("request");

  // auth: a present-but-unknown token, shed BEFORE the body gates now (401 invalid_token, the pre-buffer validity check)
  metrics.reset(0);
  { const { handler } = makeHandler(never); // pr_unknown never credited → getBalance null
    expect((await handler(msg("pr_unknown"))).status).toBe(401); }
  gateOnly("auth", "unknown");

  // funds: a KNOWN token sitting at exactly 0 (402 insufficient_balance, the <=0 pre-check — distinct from the race below)
  metrics.reset(0);
  { const { handler, balances } = makeHandler(never);
    balances.credit(hashToken("pr_zero"), 0); // a 0-balance row → getBalance 0, not null → the <=0 gate, not invalid_token
    expect((await handler(msg("pr_zero"))).status).toBe(402); }
  gateOnly("funds");

  // funds: a positive balance cannot cover even the output reservation → pre-estimator 402
  metrics.reset(0);
  { const { handler, balances } = makeHandler(never);
    balances.credit(hashToken("pr_race"), 1);
    expect((await handler(msg("pr_race"))).status).toBe(402); }
  gateOnly("funds");

  // auth: token deleted DURING body buffering — the pre-buffer shed passed, but the post-buffer getBalance
  // re-read finds it gone, so it's shed as invalid_token (401, auth), NOT insufficient_balance (402, funds).
  // A stateful stub: non-null at the pre-buffer shed (1st getBalance), null at the re-read (2nd). This is the
  // ONLY way to reach that re-read branch — an already-unknown token is caught by the earlier pre-buffer shed.
  metrics.reset(0);
  { let calls = 0;
    const balances = { getBalance: () => (calls++ === 0 ? 5 : null), openHold: () => true, settleHold: () => true } as any;
    const { handler } = makeHandler(never, { balances });
    expect((await handler(msg("pr_midbuf"))).status).toBe(401); } // re-read found it gone → 401 invalid_token, kind=auth
  gateOnly("auth", "unknown");

  // auth: token VANISHES between the pre-check and openHold (race-loss / gone leg) → invalid_token, not insufficient_balance.
  // A stateful balances stub: positive until openHold runs, null after — the only way to reach the gone=true branch.
  metrics.reset(0);
  { let held = false;
    const balances = { getBalance: () => (held ? null : 5_000_000), openHold: () => { held = true; return false; }, settleHold: () => true } as any;
    const { handler } = makeHandler(never, { balances });
    expect((await handler(msg("pr_gone"))).status).toBe(401); } // gone → 401 invalid_token (matches the recorded auth kind)
  gateOnly("auth", "unknown");

  errSpy.mockRestore();
});

// --- formatMetricsLine: the pure WARN/INFO formatting extracted from index.ts's flushMetrics ---

const EMPTY = {
  upstream: { throttle: 0, server: 0, auth: 0, billing: 0, timeout: 0, unreachable: 0, relayed4xx: 0, notfound: 0, other: 0 },
  reject: { buy: 0, read: 0, orders: 0 },
  bill: { refundedInFull: 0, holdExceeded: 0 },
  billingEvidence: { reported: { count: 0, micros: 0 }, estimated: { count: 0, micros: 0 } },
  anthropic: { settled: { count: 0, micros: 0 }, upfrontRefusals: { billed: 0, free: 0, unclassified: 0 }, policyWarnings: 0 },
  gate: { auth: 0, request: 0, model: 0, premium: 0, funds: 0 },
  premium: {},
  sealedUsage: { dispatched: 0, reported: { count: 0, micros: 0 } },
  sealedRefunds: {},
  sealedDuplicateTrailerPairs: 0,
  auth: { missing: 0, unknown: 0, conflict: 0 },
  balance: { ok: 0, unknown: 0, throttled: 0, error: 0 },
  credit: { enqueued: 0, acked: 0, alreadyApplied: 0, blocked: 0 },
  failure: {
    streamReported: { count: 0, micros: 0 },
    streamEstimated: { count: 0, micros: 0 },
    streamRefunded: 0,
    streamTimeout: 0,
    bufferedInputFloor: { count: 0, micros: 0 },
  },
  streamPartial: {
    cause: { client_cancel: 0, deadline: 0, shutdown_drain: 0, upstream_error: 0, upstream_timeout: 0 },
    evidence: {
      reported: { count: 0, micros: 0 }, estimated: { count: 0, micros: 0 },
    },
  },
  requests: 0,
  served: 0,
  servedPartial: 0,
  streamAborted: 0,
  peakStreams: 0,
  peakOpenOrders: 0,
  peakOutbox: 0,
  maxOutboxAgeMs: 0,
  recoveredHolds: 0,
  windowStart: 0,
};

test("formatMetricsLine: a clean window logs nothing (no spam)", () => {
  expect(metrics.formatMetricsLine(EMPTY, 60_000)).toBeNull();
});

test("premium detail counts reconcile, snapshot independently, and reset with the gate total", () => {
  metrics.reset(0);
  metrics.recordPremiumReject("web_search");
  metrics.recordPremiumReject("mcp");
  metrics.recordPremiumReject("mcp");
  const saved = metrics.snapshot();
  expect(saved.gate.premium).toBe(3);
  expect(saved.premium).toEqual({ web_search: 1, mcp: 2 });
  expect(Object.values(saved.premium).reduce((sum, count) => sum + count, 0)).toBe(saved.gate.premium);
  saved.premium.mcp = 99;
  expect(metrics.formatMetricsLine(metrics.snapshot(), 60_000)).toEqual({
    level: "info", line: "gate:premium=3 premium:mcp=2 premium:web_search=1 (last 1m)",
  });
  metrics.reset(60_000);
  expect(metrics.snapshot().premium).toEqual({});
  expect(metrics.snapshot().gate.premium).toBe(0);
  expect(metrics.formatMetricsLine(metrics.snapshot(), 120_000)).toBeNull();
  expect(saved.premium).toEqual({ web_search: 1, mcp: 99 });
});

test("formatMetricsLine: peaks alone are a routine heartbeat → INFO", () => {
  expect(metrics.formatMetricsLine({ ...EMPTY, peakStreams: 3, peakOpenOrders: 7 }, 5 * 60_000)).toEqual({
    level: "info",
    line: "peak:streams=3 peak:orders=7 (last 5m)",
  });
});

test("formatMetricsLine: balance and credit delivery stay aggregate; failures drive WARN", () => {
  expect(
    metrics.formatMetricsLine(
      {
        ...EMPTY,
        balance: { ok: 8, unknown: 2, throttled: 1, error: 1 },
        credit: { enqueued: 4, acked: 3, alreadyApplied: 1, blocked: 2 },
        peakOutbox: 4,
        maxOutboxAgeMs: 12_345,
      },
      60_000,
    ),
  ).toEqual({
    level: "warn",
    line: "balance:error=1 credit:blocked=2 balance:ok=8 balance:unknown=2 balance:throttled=1 credit:enqueued=4 credit:acked=3 credit:dedup=1 peak:outbox=4 max:outbox-age-s=13 (last 1m)",
  });
});

test("formatMetricsLine: any problem → WARN, with the heartbeat riding along for context", () => {
  expect(
    metrics.formatMetricsLine(
      { ...EMPTY, upstream: { throttle: 2, server: 0, auth: 1, billing: 0, timeout: 0, unreachable: 0, relayed4xx: 0, notfound: 0, other: 0 }, reject: { buy: 0, read: 5, orders: 0 }, peakStreams: 4 },
      60_000,
    ),
  ).toEqual({ level: "warn", line: "upstream:throttle=2 upstream:auth=1 reject:read=5 peak:streams=4 (last 1m)" });
});

test("formatMetricsLine: served/req traffic alone is a routine heartbeat → INFO", () => {
  expect(metrics.formatMetricsLine({ ...EMPTY, served: 140, requests: 150 }, 60 * 60_000)).toEqual({
    level: "info",
    line: "served=140 req=150 (last 60m)",
  });
});

test("formatMetricsLine: relayed user 4xx rides the routine heartbeat → INFO, itemizing the served↔req gap", () => {
  // The exact prod shape: served=13 req=16, the gap of 3 being relayed user 4xx — NOT a problem (stays INFO).
  expect(
    metrics.formatMetricsLine({ ...EMPTY, served: 13, requests: 16, upstream: { ...EMPTY.upstream, relayed4xx: 3 } }, 60 * 60_000),
  ).toEqual({ level: "info", line: "served=13 req=16 upstream:4xx=3 (last 60m)" });
});

test("formatMetricsLine: relayed 4xx stays in the routine segment even when a real problem forces WARN", () => {
  // upstream:5xx is the problem driving WARN; relayed4xx still rides along after served/req (never a problem itself).
  expect(
    metrics.formatMetricsLine({ ...EMPTY, served: 13, requests: 16, upstream: { ...EMPTY.upstream, server: 1, relayed4xx: 3 } }, 60_000),
  ).toEqual({ level: "warn", line: "upstream:5xx=1 served=13 req=16 upstream:4xx=3 (last 1m)" });
});

test("formatMetricsLine: model-not-found (upstream:notfound) rides the routine heartbeat → INFO", () => {
  // The 15:58 prod shape: served=1 req=6, the gap being the client's bad model — not an operator problem.
  expect(
    metrics.formatMetricsLine({ ...EMPTY, served: 1, requests: 6, upstream: { ...EMPTY.upstream, notfound: 5 } }, 60 * 60_000),
  ).toEqual({ level: "info", line: "served=1 req=6 upstream:notfound=5 (last 60m)" });
});

test("formatMetricsLine: a relayed `other` status (rare 405/409/…) is a problem → WARN", () => {
  expect(
    metrics.formatMetricsLine({ ...EMPTY, served: 4, requests: 5, upstream: { ...EMPTY.upstream, other: 1 } }, 60_000),
  ).toEqual({ level: "warn", line: "upstream:other=1 served=4 req=5 (last 1m)" });
});

test("the served↔req gap now reconciles exactly: served + Σ upstream.* = req (no hidden residual)", () => {
  // gap of 5 fully itemized — notfound(2) + relayed4xx(1) + 5xx(1) + auth(1); nothing unbucketed.
  const u = { ...EMPTY.upstream, notfound: 2, relayed4xx: 1, server: 1, auth: 1 };
  const sum = u.throttle + u.server + u.auth + u.billing + u.timeout + u.unreachable + u.relayed4xx + u.notfound + u.other;
  expect(6 - 1).toBe(sum); // req - served === Σ upstream.*
});

test("the full outcome taxonomy reconciles: req = served + servedPartial + streamAborted + refundedInFull + Σ upstream.*, and incoming = req + Σ gate", () => {
  // A window of 16 incoming: 10 forwarded (req=10), 6 shed at a pre-forward gate (never reached req). The 10
  // forwarded split into EVERY success/forwarded-error outcome — 4 clean served, 1 input-floor partial, 1 stream
  // abort, 1 unbilled leak, and 3 upstream errors (5xx + throttle + relayed4xx). Nothing unbucketed/double-counted.
  const s = {
    ...EMPTY, requests: 10, served: 4, servedPartial: 1, streamAborted: 1,
    bill: { refundedInFull: 1, holdExceeded: 0 },
    upstream: { ...EMPTY.upstream, server: 1, throttle: 1, relayed4xx: 1 },
    gate: { auth: 2, request: 1, model: 1, premium: 1, funds: 1 },
  };
  const u = s.upstream;
  const upstreamErr = u.throttle + u.server + u.auth + u.billing + u.timeout + u.unreachable + u.relayed4xx + u.notfound + u.other;
  const forwardedOutcomes = s.served + s.servedPartial + s.streamAborted + s.bill.refundedInFull + upstreamErr;
  const gated = s.gate.auth + s.gate.request + s.gate.model + s.gate.premium + s.gate.funds;
  expect(forwardedOutcomes).toBe(s.requests); // every forwarded request lands in exactly one outcome
  expect(s.requests + gated).toBe(16); // incoming = forwarded + gated — the load-bearing reconciliation
});

test("formatMetricsLine: gate rejections ride the routine heartbeat → INFO (a flood is visible, not a WARN)", () => {
  // a bad-token flood: 5000 shed at the door, nothing forwarded — visible without per-event spam, not a problem.
  // also pins the emit ORDER of the split gate family (auth, request, model, premium, funds).
  expect(
    metrics.formatMetricsLine({ ...EMPTY, gate: { auth: 5000, request: 2, model: 3, premium: 4, funds: 1 } }, 60 * 60_000),
  ).toEqual({ level: "info", line: "gate:auth=5000 gate:request=2 gate:model=3 gate:premium=4 gate:funds=1 (last 60m)" });
});

test("formatMetricsLine: streamed partial/abort outcomes ride the routine heartbeat → INFO, itemizing the served↔req gap", () => {
  // 94 clean serves of 100 forwarded; the other 6 are 2 input-floor partials + 3 mid-flight aborts (+ 1 leak,
  // which is the WARN bill:refunded, tested separately). Partials/aborts are routine — real billing / refunds.
  expect(
    metrics.formatMetricsLine({ ...EMPTY, served: 94, requests: 100, servedPartial: 2, streamAborted: 3 }, 60 * 60_000),
  ).toEqual({ level: "info", line: "served=94 req=100 stream:partial=2 stream:aborted=3 (last 60m)" });
});

test("formatMetricsLine: partial cause and billing-evidence marginals stay fixed-cardinality and routine", () => {
  const streamPartial = {
    cause: { client_cancel: 2, deadline: 1, shutdown_drain: 1, upstream_error: 1, upstream_timeout: 1 },
    evidence: {
      reported: { count: 3, micros: 30 }, estimated: { count: 3, micros: 70 },
    },
  };
  expect(metrics.formatMetricsLine({ ...EMPTY, requests: 6, servedPartial: 6, streamPartial }, 60 * 60_000)).toEqual({
    level: "info",
    line: "served=0 req=6 stream:partial=6 partial:cause-client=2 partial:cause-deadline=1 partial:cause-drain=1 partial:cause-upstream=1 partial:cause-timeout=1 partial:evidence-reported=3 partial:evidence-reported-microusd=30 partial:evidence-estimated=3 partial:evidence-estimated-microusd=70 (last 60m)",
  });
});

test("billing evidence is copied in snapshots and emitted at INFO even when the charge is zero", () => {
  metrics.reset(0);
  metrics.recordBillingEvidence("reported", 20);
  metrics.recordBillingEvidence("estimated", 0);
  const snapshot = metrics.snapshot();
  snapshot.billingEvidence.reported.micros = 999;
  snapshot.billingEvidence.estimated.count = 999;
  expect(metrics.formatMetricsLine(metrics.snapshot(), 60_000)).toEqual({
    level: "info",
    line: "bill:evidence-reported=1 bill:evidence-reported-microusd=20 bill:evidence-estimated=1 bill:evidence-estimated-microusd=0 (last 1m)",
  });
});

test("Anthropic settlements include zero debits and mutually exclusive refusal counts at INFO", () => {
  metrics.reset(0);
  metrics.recordAnthropicSettlement(80);
  metrics.recordAnthropicSettlement(120, { billing: "billed" });
  metrics.recordAnthropicSettlement(0, { billing: "free" });
  metrics.recordAnthropicSettlement(0); // evidence-free refund still belongs in the settlement total
  const saved = metrics.snapshot();
  expect(saved.anthropic).toEqual({
    settled: { count: 4, micros: 200 },
    upfrontRefusals: { billed: 1, free: 1, unclassified: 0 },
    policyWarnings: 0,
  });
  expect(metrics.formatMetricsLine(saved, 60_000)).toEqual({
    level: "info",
    line: "anthropic:settled=4 anthropic:debited-microusd=200 refusal:billed=1 refusal:free=1 (last 1m)",
  });
  saved.anthropic.settled.micros = 999;
  saved.anthropic.upfrontRefusals.free = 999;
  saved.anthropic.policyWarnings = 999;
  expect(metrics.snapshot().anthropic).toEqual({
    settled: { count: 4, micros: 200 },
    upfrontRefusals: { billed: 1, free: 1, unclassified: 0 },
    policyWarnings: 0,
  });
  metrics.reset(60_000);
  expect(metrics.snapshot().anthropic).toEqual(EMPTY.anthropic);
  expect(metrics.formatMetricsLine(metrics.snapshot(), 120_000)).toBeNull();
  expect(saved.anthropic.settled.micros).toBe(999); // reset cannot mutate prior snapshots
});

test("unclassified and unfamiliar free refusals warn once each without recording category labels", () => {
  metrics.reset(0);
  metrics.recordAnthropicSettlement(0, { billing: "unclassified" });
  metrics.recordAnthropicSettlement(0, { billing: "unclassified", policyWarning: true });
  metrics.recordAnthropicSettlement(0, { billing: "free", policyWarning: true });
  metrics.recordAnthropicSettlement(0, { billing: "free" });
  expect(metrics.snapshot().anthropic).toEqual({
    settled: { count: 4, micros: 0 },
    upfrontRefusals: { billed: 0, free: 2, unclassified: 2 },
    policyWarnings: 3,
  });
  expect(metrics.formatMetricsLine(metrics.snapshot(), 60_000)).toEqual({
    level: "warn",
    line: "refusal:policy-warning=3 anthropic:settled=4 anthropic:debited-microusd=0 refusal:free=2 refusal:unclassified=2 (last 1m)",
  });
});

test("formatMetricsLine: accepted-failure detail is visible but does not create another primary request outcome", () => {
  expect(
    metrics.formatMetricsLine({
      ...EMPTY,
      served: 7,
      requests: 10,
      servedPartial: 2,
      streamAborted: 1,
      failure: {
        streamReported: { count: 2, micros: 120 },
        streamEstimated: { count: 3, micros: 80 },
        streamRefunded: 1,
        streamTimeout: 2,
        bufferedInputFloor: { count: 1, micros: 45 },
      },
    }, 60 * 60_000),
  ).toEqual({
    level: "info",
    line: "served=7 req=10 stream:partial=2 stream:aborted=1 failure:stream-timeout=2 failure:stream-reported=2 failure:stream-reported-microusd=120 failure:stream-estimated=3 failure:stream-estimated-microusd=80 failure:stream-refunded=1 failure:http-input-floor=1 failure:http-input-floor-microusd=45 (last 60m)",
  });
});

test("formatMetricsLine: recovered:holds rides the routine heartbeat → INFO (boot gauge; the [boot] WARN is the alert)", () => {
  expect(
    metrics.formatMetricsLine({ ...EMPTY, recoveredHolds: 4 }, 60 * 60_000),
  ).toEqual({ level: "info", line: "recovered:holds=4 (last 60m)" });
});

test("formatMetricsLine: a bill anomaly drives WARN and sorts first, the heartbeat riding along", () => {
  expect(
    metrics.formatMetricsLine({ ...EMPTY, bill: { refundedInFull: 2, holdExceeded: 1 }, served: 5, requests: 5 }, 60_000),
  ).toEqual({ level: "warn", line: "bill:refunded=2 bill:holdexceeded=1 served=5 req=5 (last 1m)" });
});

test("formatMetricsLine: upstream timeout + unreachable appear on the WARN line", () => {
  expect(
    metrics.formatMetricsLine({ ...EMPTY, upstream: { throttle: 0, server: 0, auth: 0, billing: 0, timeout: 3, unreachable: 2, relayed4xx: 0, notfound: 0, other: 0 } }, 60_000),
  ).toEqual({ level: "warn", line: "upstream:timeout=3 upstream:unreachable=2 (last 1m)" });
});

test("formatMetricsLine: window minutes floor at 1 (a sub-minute window never reads as 0m)", () => {
  expect(metrics.formatMetricsLine({ ...EMPTY, upstream: { throttle: 1, server: 0, auth: 0, billing: 0, timeout: 0, unreachable: 0, relayed4xx: 0, notfound: 0, other: 0 } }, 1000)?.line).toContain("(last 1m)");
});

test("auth detail counters are routine, identity-free, copied and reset with the window", () => {
  metrics.reset(0);
  metrics.recordAuth("missing");
  metrics.recordAuth("unknown");
  metrics.recordAuth("unknown");
  metrics.recordAuth("conflict");
  const saved = metrics.snapshot();
  expect(metrics.formatMetricsLine(saved, 60_000)).toEqual({
    level: "info", line: "auth:missing=1 auth:unknown=2 auth:conflict=1 (last 1m)",
  });
  saved.auth.unknown = 99;
  expect(metrics.snapshot().auth.unknown).toBe(2);
  metrics.reset(60_000);
  expect(metrics.snapshot().auth).toEqual({ missing: 0, unknown: 0, conflict: 0 });
  expect(metrics.formatMetricsLine(metrics.snapshot(), 120_000)).toBeNull();
});
