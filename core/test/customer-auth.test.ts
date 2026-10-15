import { expect, test } from "bun:test";
import { createProxyHandler, type ProxyHandlerDeps } from "../src/handler";
import { hashToken } from "../src/ledger/hash";
import { byteBoundHold } from "../src/hold";
import { makeTokenBucket } from "../src/ratelimit";
import * as metrics from "../src/metrics";
import { requiredPricedModel } from "./support/priced-model";

const KEY = "legacy-customer-key";
const OTHER = "another-funded-key";
const cases = [
  { provider: "anthropic", path: "/balance" },
  { provider: "anthropic", path: "/v1/messages" },
  { provider: "openai", path: "/v1/chat/completions" },
  { provider: "openai", path: "/v1/responses" },
  { provider: "tinfoil", path: "/v1/chat/completions" },
] as const;
type ApiCase = typeof cases[number];

function harness(api: ApiCase, overrides: Partial<ProxyHandlerDeps> = {}) {
  const calls = { hashes: [] as string[], estimates: 0, holds: 0, upstream: 0 };
  const model = requiredPricedModel(api.provider);
  const config = {
    apiKey: "operator-key", baseUrl: "https://upstream.invalid", version: "2023-06-01",
    estimateHold: (...args: Parameters<typeof byteBoundHold>) => {
      calls.estimates++;
      return byteBoundHold(...args);
    },
  };
  const handler = createProxyHandler({
    [api.provider]: config,
    upstreamTimeoutMs: 1000, maxMessagesBodyBytes: 1_000_000,
    balances: {
      getBalance: async (hash) => {
        calls.hashes.push(hash);
        return hash === hashToken(KEY) || hash === hashToken(OTHER) ? 10_000_000 : null;
      },
      openHold: async () => { calls.holds++; return true; },
      settleHold: async () => true,
    },
    upstreamFetch: (async () => {
      calls.upstream++;
      return Response.json({ model, usage: { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch,
    ...overrides,
  });
  const request = (headers: Record<string, string>, body?: string) => new Request(`https://proxy.local${api.path}`, {
    headers,
    ...(api.path === "/balance" ? {} : {
      method: "POST",
      body: body ?? JSON.stringify({ model, max_tokens: 16, max_output_tokens: 16, messages: [], input: "hello" }),
    }),
  });
  return { handler, request, calls };
}

for (const api of cases) {
  test(`${api.provider} ${api.path}: either header or matching headers authenticate the same key`, async () => {
    const headersCases: Record<string, string>[] = [
      { "x-api-key": KEY },
      { authorization: `Bearer ${KEY}` },
      { "x-api-key": KEY, authorization: `Bearer ${KEY}` },
    ];
    for (const headers of headersCases) {
      metrics.reset(0);
      const { handler, request, calls } = harness(api);
      const res = await handler(request(headers));
      expect(res.status).toBe(200);
      expect(calls.hashes.length).toBeGreaterThan(0);
      expect(new Set(calls.hashes)).toEqual(new Set([hashToken(KEY)]));
      expect(calls.upstream).toBe(api.path === "/balance" ? 0 : 1);
      expect(metrics.snapshot().auth).toEqual({ missing: 0, unknown: 0, conflict: 0 });
    }
  });

  test(`${api.provider} ${api.path}: conflicting credentials are rejected before lookup or spend`, async () => {
    // Reject regardless of which credential is known, even when both are funded. No account guessing.
    for (const [apiKey, bearer] of [[KEY, "unknown"], ["unknown", KEY], [KEY, OTHER]] as const) {
      metrics.reset(0);
      const { handler, request, calls } = harness(api);
      const req = request({ "x-api-key": apiKey, authorization: `Bearer ${bearer}` }, "not JSON");
      const res = await handler(req);
      expect(res.status).toBe(400);
      if (api.path === "/balance") {
        expect(await res.json()).toEqual({ error: "conflicting_credentials" });
      } else {
        const body = await res.json() as { type?: string; error: { type: string; message: string; code?: string } };
        expect(res.headers.get("x-should-retry")).toBe("false");
        expect(body.error.type).toBe("invalid_request_error");
        expect(body.error.message).toBe("conflicting_credentials: Send one credential, or the same key in both x-api-key and Authorization: Bearer headers.");
        if (api.provider === "anthropic") expect(body.type).toBe("error");
        else expect(body.error.code).toBe("conflicting_credentials");
        expect(req.bodyUsed).toBe(false);
      }
      expect(calls).toEqual({ hashes: [], estimates: 0, holds: 0, upstream: 0 });
      const snapshot = metrics.snapshot();
      expect(snapshot.auth).toEqual({ missing: 0, unknown: 0, conflict: 1 });
      expect(snapshot.gate).toEqual({ auth: api.path === "/balance" ? 0 : 1, request: 0, model: 0, premium: 0, funds: 0 });
      expect(snapshot.balance).toEqual({ ok: 0, unknown: 0, throttled: 0, error: 0 });
    }
  });

  test(`${api.provider} ${api.path}: missing and unknown credentials have distinct counters`, async () => {
    for (const kind of ["missing", "unknown"] as const) {
      metrics.reset(0);
      const { handler, request, calls } = harness(api);
      const req = request(kind === "missing" ? {} : { "x-api-key": "unknown" });
      expect((await handler(req)).status).toBe(401);
      expect(calls).toEqual({ hashes: kind === "missing" ? [] : [hashToken("unknown")], estimates: 0, holds: 0, upstream: 0 });
      expect(metrics.snapshot().auth).toEqual({ missing: kind === "missing" ? 1 : 0, unknown: kind === "unknown" ? 1 : 0, conflict: 0 });
      expect(metrics.snapshot().gate.auth).toBe(api.path === "/balance" ? 0 : 1);
      expect(metrics.snapshot().balance.unknown).toBe(api.path === "/balance" ? 1 : 0);
      expect(req.bodyUsed).toBe(false);
    }
  });

  test(`${api.provider} ${api.path}: ledger failures are not unknown credentials`, async () => {
    metrics.reset(0);
    const failure = new Error("ledger unavailable");
    const { handler, request } = harness(api, {
      balances: {
        getBalance: async () => { throw failure; }, openHold: async () => true, settleHold: async () => true,
      },
    });
    await expect(handler(request({ "x-api-key": KEY }))).rejects.toBe(failure);
    expect(metrics.snapshot().auth).toEqual({ missing: 0, unknown: 0, conflict: 0 });
    expect(metrics.snapshot().gate.auth).toBe(0);
    expect(metrics.snapshot().balance.error).toBe(api.path === "/balance" ? 1 : 0);
  });
}

test("a throttled balance check never classifies credentials or queries the ledger", async () => {
  metrics.reset(0);
  const { handler, request, calls } = harness(cases[0], { readRateLimit: makeTokenBucket({ capacity: 1, refillPerSec: 0 }) });
  await handler(request({ "x-api-key": KEY }));
  calls.hashes.length = 0;
  const res = await handler(request({ "x-api-key": KEY, authorization: `Bearer ${OTHER}` }));
  expect(res.status).toBe(429);
  expect(calls.hashes).toEqual([]);
  expect(metrics.snapshot().auth).toEqual({ missing: 0, unknown: 0, conflict: 0 });
  expect(metrics.snapshot().balance.throttled).toBe(1);
});
