import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import type { HoldResult } from "../src/hold";
import { hashToken, openDb } from "../src/ledger/db";
import { localMeteringLedger, type MeteringLedgerPort } from "../src/ledger/port";
import { OPENAI_MODEL, OPENAI_RATES } from "./support/openai-fixture";

const HEADER = "nullsink-billing-outcome";
const TOKEN = "pr_billing_outcome_contract";
const INITIAL = 1_000_000;
const DEFAULT_HOLD: HoldResult = { micros: 1000, inputTokens: 8, inputTokensSource: "counted" };
// Independent acceptance amounts: 8 input tokens at each model’s public rate.
// Do not derive the expected debit from production pricing or the header-building code.
const apis = [
  { name: "Anthropic Messages", path: "/v1/messages", body: { model: "claude-opus-4-8", max_tokens: 16 }, inputDebit: 40, anthropic: true },
  { name: "OpenAI Chat", path: "/v1/chat/completions", body: { model: OPENAI_MODEL, max_completion_tokens: 16 }, inputDebit: 8 * OPENAI_RATES.input, anthropic: false },
  { name: "OpenAI Responses", path: "/v1/responses", body: { model: OPENAI_MODEL, max_output_tokens: 16 }, inputDebit: 8 * OPENAI_RATES.input, anthropic: false },
];
type Api = typeof apis[number];
type Upstream = () => Promise<Response>;
type Settlement = { holdId: string; chargedMicros: number };
type Settle = (holdId: string, chargedMicros: number, local: MeteringLedgerPort) => Promise<boolean>;

let logs: ReturnType<typeof spyOn>;
beforeEach(() => { logs = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { logs.mockRestore(); });

function fixture(upstream: Upstream, options: { hold?: HoldResult; settle?: Settle } = {}) {
  const store = openDb(":memory:");
  const hash = hashToken(TOKEN);
  store.credit(hash, INITIAL);
  const local = localMeteringLedger(store);
  const holdIds: string[] = [];
  const settlements: Settlement[] = [];
  let forwards = 0;
  const config = {
    apiKey: "synthetic-upstream-key", baseUrl: "https://unused.invalid",
    estimateHold: () => options.hold ?? DEFAULT_HOLD,
  };
  const handler = createProxyHandler({
    anthropic: { ...config, version: "2023-06-01" }, openai: config,
    upstreamTimeoutMs: 1000, maxMessagesBodyBytes: 33_554_432,
    balances: {
      ...local,
      openHold: async (tokenHash, micros, holdId) => {
        holdIds.push(holdId);
        return local.openHold(tokenHash, micros, holdId);
      },
      settleHold: async (holdId, chargedMicros) => {
        settlements.push({ holdId, chargedMicros });
        return options.settle ? options.settle(holdId, chargedMicros, local) : local.settleHold(holdId, chargedMicros);
      },
    },
    upstreamFetch: (async (_url, init) => {
      forwards++;
      expect(new Headers(init?.headers).has(HEADER)).toBe(false);
      return upstream();
    }) as typeof fetch,
  });
  return {
    store, handler, holdIds, settlements,
    forwards: () => forwards,
    debit: () => INITIAL - store.getBalance(hash)!,
    holds: () => (store.db.query("SELECT COUNT(*) AS n FROM holds").get() as { n: number }).n,
  };
}

function request(api = apis[0]!, stream = false): Request {
  return new Request(`https://proxy.invalid${api.path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-api-key": TOKEN,
      [HEADER]: "charged", "idempotency-key": "same-client-retry-key",
    },
    body: JSON.stringify({
      ...api.body, stream,
      ...(api.path === "/v1/responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }),
    }),
  });
}

function failedBody(reason: unknown, status = 200): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.error(reason); },
  }), { status, headers: { [HEADER]: "not_charged", "content-type": "application/json" } });
}

async function expectTransportError(response: Response, api: Api, timeout: boolean, charged: boolean) {
  const code = timeout ? "upstream_timeout" : "upstream_unreachable";
  expect(response.status).toBe(timeout ? 504 : 502);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("x-should-retry")).toBe("true");
  expect(response.headers.get(HEADER)).toBe(charged ? "charged" : "not_charged");
  expect(await response.json()).toEqual(api.anthropic
    ? { type: "error", error: { type: "api_error", message: code } }
    : { error: { type: "server_error", message: code, code } });
}

for (const api of apis) {
  test(`${api.name}: transport outcome distinguishes refunded requests from charged buffered failures`, async () => {
    // Streaming requests can fail before a response starts. Once SSE starts, its HTTP headers are final.
    for (const phase of ["before_headers", "buffered_body"] as const) {
      for (const timeout of [false, true]) {
        for (const stream of phase === "before_headers" ? [false, true] : [false]) {
          const reason = timeout ? new DOMException("synthetic timeout", "TimeoutError") : new Error("synthetic transport failure");
          const f = fixture(async () => {
            if (phase === "before_headers") throw reason;
            return failedBody(reason);
          });
          try {
            const expected = phase === "buffered_body" ? api.inputDebit : 0;
            await expectTransportError(await f.handler(request(api, stream)), api, timeout, expected > 0);
            expect(f.debit()).toBe(expected);
            expect(f.holds()).toBe(0);
            expect(f.forwards()).toBe(1); // Retry advice never replays the provider call inside this request.
            expect(f.settlements).toEqual([{ holdId: f.holdIds[0]!, chargedMicros: expected }]);
          } finally { f.store.db.close(); }
        }
      }
    }
  });
}

test("billing outcome uses the confirmed debit for zero and hold-clamped charges", async () => {
  for (const [inputTokens, micros, expected] of [[0, 1000, 0], [8, 7, 7], [8, 0, 0]]) {
    const f = fixture(async () => failedBody(new Error("body interrupted")), {
      hold: { inputTokens: inputTokens!, micros: micros!, inputTokensSource: "counted" },
    });
    try {
      await expectTransportError(await f.handler(request()), apis[0]!, false, expected! > 0);
      expect(f.debit()).toBe(expected!);
      expect(f.settlements[0]!.chargedMicros).toBe(expected!);
      expect(f.holds()).toBe(0);
    } finally { f.store.db.close(); }
  }
});

test("both billing assertions wait for a definite ledger acknowledgement", async () => {
  for (const accepted of [false, true]) {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const f = fixture(async () => {
      if (!accepted) throw new Error("connection failed");
      return failedBody(new Error("body interrupted"));
    }, { settle: async (id, amount, local) => {
      markStarted();
      await blocked;
      return local.settleHold(id, amount);
    } });
    let returned = false;
    const pending = f.handler(request()).then((response) => { returned = true; return response; });
    try {
      await started;
      expect(returned).toBe(false);
      expect(f.holds()).toBe(1);
      expect(f.settlements).toHaveLength(1);
      release();
      await expectTransportError(await pending, apis[0]!, false, accepted);
      expect(f.debit()).toBe(accepted ? 40 : 0);
      expect(f.holds()).toBe(0);
    } finally { release(); await pending.catch(() => {}); f.store.db.close(); }
  }
});

test("unresolved settlement never asserts an outcome or changes a failed charge into a refund", async () => {
  for (const mode of ["reject", "throw", "commit_then_throw"] as const) {
    for (const accepted of [false, true]) {
      const expected = accepted ? 40 : 0;
      const f = fixture(async () => {
        if (!accepted) throw new Error("connection failed");
        return failedBody(new Error("body interrupted"));
      }, { settle: async (id, amount, local) => {
        if (mode === "reject") return false;
        if (mode === "commit_then_throw") await local.settleHold(id, amount);
        throw new Error("synthetic lost ledger reply");
      } });
      try {
        // Preserve the existing fatal/fallback boundary: no native 502/504 response can claim a result.
        await expect(f.handler(request())).rejects.toThrow(mode === "reject" ? "ledger rejected unknown hold" : "synthetic lost ledger reply");
        expect(f.forwards()).toBe(1);
        expect(f.settlements).toEqual([{ holdId: f.holdIds[0]!, chargedMicros: expected }]);
        expect(f.holds()).toBe(mode === "commit_then_throw" ? 0 : 1);
        expect(f.debit()).toBe(mode === "commit_then_throw" ? expected : DEFAULT_HOLD.micros);
      } finally { f.store.db.close(); }
    }
  }
});

test("a caller retry is a separate request with its own hold and possible charge", async () => {
  const f = fixture(async () => failedBody(new Error("accepted body interrupted")));
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expectTransportError(await f.handler(request()), apis[0]!, false, true);
      expect(f.debit()).toBe(attempt * 40);
      expect(f.forwards()).toBe(attempt);
      expect(f.holds()).toBe(0);
    }
    expect(new Set(f.holdIds).size).toBe(2);
    expect(f.settlements).toEqual(f.holdIds.map((holdId) => ({ holdId, chargedMicros: 40 })));
  } finally { f.store.db.close(); }
});

test("a broken provider error body reuses its confirmed refund", async () => {
  const f = fixture(async () => failedBody(new Error("provider error body interrupted"), 429));
  try {
    await expectTransportError(await f.handler(request(apis[0], true)), apis[0]!, false, false);
    expect(f.settlements).toEqual([{ holdId: f.holdIds[0]!, chargedMicros: 0 }]);
    expect(f.debit()).toBe(0);
    expect(f.holds()).toBe(0);
  } finally { f.store.db.close(); }
});

test("provider billing headers cannot impersonate a confirmed outcome on success, SSE, or HTTP errors", async () => {
  const model = apis[0]!.body.model;
  const usage = { input_tokens: 8, output_tokens: 2 };
  const sse = [
    { type: "message_start", message: { model, usage: { input_tokens: 8, output_tokens: 0 } } },
    { type: "message_delta", usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  for (const stream of [false, true]) {
    for (const status of [200, 429, 401, 404]) {
      const upstreamBody = status === 200 ? (stream ? sse : JSON.stringify({ model, usage })) : JSON.stringify({ error: { type: "api_error", message: "synthetic provider error" } });
      const f = fixture(async () => new Response(upstreamBody, {
        status, headers: { [HEADER]: "not_charged", "content-type": stream && status === 200 ? "text/event-stream" : "application/json" },
      }));
      try {
        const response = await f.handler(request(apis[0], stream));
        expect(response.headers.has(HEADER)).toBe(false);
        expect(response.status).toBe(status === 401 ? 503 : status);
        await response.text();
        expect(f.debit()).toBe(status === 200 ? 90 : 0); // 8*$5/M input + 2*$25/M output, regardless of spoofed hint.
        expect(f.holds()).toBe(0);
        expect(f.forwards()).toBe(1);
      } finally { f.store.db.close(); }
    }
  }
});
