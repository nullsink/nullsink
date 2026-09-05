import { afterEach, expect, spyOn, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import { byteBoundHold, makeCountTokensHold, type HoldEstimator } from "../src/hold";
import { makeLedgerSocketClient } from "../src/ledger/client";

const MODEL = "claude-opus-4-8";
const BODY = { model: MODEL, max_tokens: 8, messages: [{ role: "user", content: "hello" }] };
const VALID_HOLD = { micros: 1_000, inputTokens: 10, inputTokensSource: "counted" };
const invalidNumbers = [NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1];
const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

function harness(estimate: HoldEstimator = byteBoundHold, balance = 1_000_000) {
  const calls = { estimate: 0, open: 0, settle: 0, upstream: 0 };
  const handler = createProxyHandler({
    anthropic: {
      apiKey: "test-key", baseUrl: "https://provider.example", version: "2023-06-01",
      estimateHold: (input) => { calls.estimate++; return estimate(input); },
    },
    upstreamTimeoutMs: 1_000, maxMessagesBodyBytes: 33_554_432,
    balances: {
      getBalance: async () => balance,
      openHold: async (_hash, amount) => { calls.open++; return amount <= balance; },
      settleHold: async () => { calls.settle++; return true; },
    },
    upstreamFetch: (async () => {
      calls.upstream++;
      return Response.json({ model: MODEL, usage: { input_tokens: 1, output_tokens: 1 } });
    }) as unknown as typeof fetch,
  });
  const send = (maxTokens = BODY.max_tokens) => handler(new Request("https://proxy.local/v1/messages", {
    method: "POST", headers: { "x-api-key": "test-token" },
    body: JSON.stringify({ ...BODY, max_tokens: maxTokens }),
  }));
  return { send, calls };
}

test("output reservation that already exceeds the balance skips token counting", async () => {
  const { send, calls } = harness(byteBoundHold, 1);
  expect((await send()).status).toBe(402);
  expect(calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
});

test("an unrepresentable output reservation is rejected before token counting", async () => {
  const { send, calls } = harness();
  const response = await send(Number.MAX_SAFE_INTEGER);
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("invalid_max_tokens");
  expect(calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
});

for (const [name, result] of [
  ...["micros", "inputTokens"].flatMap((field) =>
    [...invalidNumbers, "1", undefined].map((value) => [`${field}=${String(value)}`, { ...VALID_HOLD, [field]: value }] as const)),
  ["unknown count source", { ...VALID_HOLD, inputTokensSource: "unknown" }],
  ["missing count source", { micros: 1_000, inputTokens: 10 }],
  ["null result", null],
] as const) {
  test(`invalid estimator result (${name}) returns a retryable error before opening a hold`, async () => {
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    const { send, calls } = harness((() => result) as HoldEstimator);
    const response = await send();
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBe("true");
    expect(await response.text()).toContain("service_unavailable");
    expect(calls).toEqual({ estimate: 1, open: 0, settle: 0, upstream: 0 });
  });
}

test("a failed estimator returns the same opaque error without forwarding its message", async () => {
  spies.push(spyOn(console, "error").mockImplementation(() => {}));
  const { send, calls } = harness(() => { throw new Error("private request details"); });
  const response = await send();
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private request details");
  expect(calls).toEqual({ estimate: 1, open: 0, settle: 0, upstream: 0 });
});

test("valid counted and byte-bound estimates still complete and settle once", async () => {
  for (const source of ["counted", "byte_bound"] as const) {
    const { send, calls } = harness(() => ({ ...VALID_HOLD, inputTokensSource: source }));
    expect((await send()).status).toBe(200);
    expect(calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
  }
});

test("balance equal to the output reservation still reaches the authoritative ledger gate", async () => {
  const { send, calls } = harness(byteBoundHold, 200); // eight output tokens at $25 per million
  expect((await send()).status).toBe(402);
  expect(calls).toEqual({ estimate: 1, open: 1, settle: 0, upstream: 0 });
});

test("a valid provider count can exceed the bytes in the request body", async () => {
  const { send, calls } = harness(() => ({ micros: 100_000, inputTokens: 2_000, inputTokensSource: "counted" }));
  expect((await send()).status).toBe(200);
  expect(calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
});

for (const value of invalidNumbers) {
  for (const operation of ["open", "settle"] as const) {
    test(`ledger ${operation} rejects ${String(value)} locally without invoking fatal recovery`, async () => {
      let requests = 0;
      let fatal = 0;
      const ledger = makeLedgerSocketClient({
        path: "/unused.sock", sessionId: "test-session",
        fetch: async () => {
          requests++;
          return Response.json({ result: operation === "open" ? "opened" : "settled" });
        },
        fatal: (error) => { fatal++; throw error; },
      });
      const result = operation === "open"
        ? ledger.openHold("test-hash", value, "test-hold")
        : ledger.settleHold("test-hold", value);
      await expect(result).rejects.toBeInstanceOf(RangeError);
      expect(requests).toBe(0);
      expect(fatal).toBe(0);
    });
  }
}

test("ledger accepts zero and the largest safe integer without changing their serialized values", async () => {
  for (const amount of [0, Number.MAX_SAFE_INTEGER]) {
    const sent: Record<string, unknown>[] = [];
    const ledger = makeLedgerSocketClient({
      path: "/unused.sock", sessionId: "test-session",
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init.body)));
        return Response.json({ result: sent.length === 1 ? "opened" : "settled" });
      },
    });
    expect(await ledger.openHold("test-hash", amount, "test-hold")).toBe(true);
    expect(await ledger.settleHold("test-hold", amount)).toBe(true);
    expect(sent[0]!.micros).toBe(amount);
    expect(sent[1]!.charged_micros).toBe(amount);
  }
});

test("fractional and unsafe provider token counts use the existing byte fallback", async () => {
  const input = { model: MODEL, raw: JSON.stringify(BODY), body: BODY, maxTokens: BODY.max_tokens };
  for (const count of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const estimate = makeCountTokensHold({
      countUrl: "https://provider.example/count", authHeaders: {}, omit: new Set(), timeoutMs: 1_000,
      fetchImpl: (async () => Response.json({ input_tokens: count })) as unknown as typeof fetch,
    });
    expect(await estimate(input)).toEqual(byteBoundHold(input));
  }
});
