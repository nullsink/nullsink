import { expect, spyOn, test } from "bun:test";
import { priceHoldBound, priceUsage, type UsageEvidence } from "../src/cost";
import { buildProxyRoutes } from "../src/handler";
import type { HoldEstimator } from "../src/hold";
import { hashToken, openDb } from "../src/ledger/db";
import { localMeteringLedger } from "../src/ledger/port";
import * as metrics from "../src/metrics";
import { requiredPricedModel } from "./support/priced-model";

const INITIAL = 1_000_000_000;
const INPUT = 10;
const CAP = 32;
const OUTPUT = "abcdefgh💡工具";
const encoder = new TextEncoder();
const token = "pr_usage_matrix";
const hash = hashToken(token);
const sse = (events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");

type Protocol = "anthropic" | "chat" | "responses";
type Scenario = { name: string; provider: string; protocol: Protocol; path: string; model: string; cap: string };
const scenarios: Scenario[] = [
  { name: "Anthropic", provider: "anthropic", protocol: "anthropic", path: "/v1/messages", model: requiredPricedModel("anthropic"), cap: "max_tokens" },
  { name: "OpenAI Chat", provider: "openai", protocol: "chat", path: "/v1/chat/completions", model: requiredPricedModel("openai"), cap: "max_completion_tokens" },
  { name: "OpenAI Responses", provider: "openai", protocol: "responses", path: "/v1/responses", model: requiredPricedModel("openai"), cap: "max_output_tokens" },
  { name: "Tinfoil", provider: "tinfoil", protocol: "chat", path: "/v1/chat/completions", model: requiredPricedModel("tinfoil"), cap: "max_completion_tokens" },
];

function outputEvents(s: Scenario, kind: "text" | "tool"): object[] {
  if (s.protocol === "anthropic") return [
    { type: "message_start", message: { model: s.model, usage: { input_tokens: INPUT, output_tokens: 0 } } },
    { type: "content_block_delta", delta: kind === "text" ? { type: "text_delta", text: OUTPUT } : { type: "input_json_delta", partial_json: OUTPUT } },
  ];
  if (s.protocol === "responses") return [
    { type: "response.created", response: { model: s.model } },
    { type: kind === "text" ? "response.output_text.delta" : "response.function_call_arguments.delta", delta: OUTPUT },
  ];
  return [
    { model: s.model, choices: [{ delta: { role: "assistant" } }] },
    { choices: [{ delta: kind === "text" ? { content: OUTPUT } : { tool_calls: [{ index: 0, function: { arguments: OUTPUT } }] } }] },
  ];
}

function terminalEvents(s: Scenario, output: number): object[] {
  if (s.protocol === "anthropic") return [
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } },
    { type: "message_stop" },
  ];
  if (s.protocol === "responses") return [
    { type: "response.completed", response: { model: s.model, usage: { input_tokens: INPUT, output_tokens: output } } },
  ];
  return [{ model: s.model, choices: [], usage: { prompt_tokens: INPUT, completion_tokens: output } }];
}

for (const stopReason of ["end_turn", null, undefined] as const) {
  for (const ending of ["cancel", "transport_error"] as const) {
    test(`Anthropic: ${ending} after a usage delta with ${String(stopReason)} stop reason uses the right evidence`, async () => {
      const logs = spyOn(console, "error").mockImplementation(() => {});
      metrics.reset(0);
      const scenario = scenarios[0]!;
      const h = harness(scenario);
      try {
        const response = await h.response();
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const settle = [...h.inflight][0]!;
        await forward(h, reader, encoder.encode(sse([
          { type: "message_start", message: { model: scenario.model, usage: { input_tokens: INPUT, output_tokens: 0 } } },
          { type: "content_block_delta", delta: { type: "text_delta", text: "x".repeat(80) } },
          { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 10 } },
        ])));
        if (ending === "cancel") await reader.cancel();
        else {
          h.controller.error(new Error("stream ended before message_stop"));
          await expectBroken(reader);
        }
        await settle("drain");
        const terminal = stopReason === "end_turn";
        const expected = priceUsage(scenario.model, { input_tokens: INPUT, output_tokens: terminal ? 10 : 20 });
        h.assertSettled(expected, terminal ? "reported" : "estimated");
        expect(metrics.snapshot().streamPartial.evidence[terminal ? "reported" : "estimated"]).toEqual({ count: 1, micros: expected });
      } finally {
        try { await h.close(); }
        finally {
          logs.mockRestore();
          metrics.reset(0);
        }
      }
    });
  }
}

function harness(s: Scenario) {
  const store = openDb(":memory:");
  store.credit(hash, INITIAL);
  const ledger = localMeteringLedger(store);
  const settlements: number[] = [];
  const inflight = new Set<(reason?: "drain") => Promise<void>>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let fireDeadline!: () => void;
  let cancelled = 0;
  let clearedDeadlines = 0;
  const upstream = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    cancel() { cancelled++; },
  });
  // A counted-input estimate isolates scanner/settlement behavior from byte-bound sizing.
  const estimateHold: HoldEstimator = ({ model, maxTokens }) => ({
    micros: priceHoldBound(model, INPUT, maxTokens), inputTokens: INPUT, inputTokensSource: "counted",
  });
  const routes = buildProxyRoutes({
    anthropic: { apiKey: "k", baseUrl: "https://anthropic.example", version: "2023-06-01", estimateHold },
    openai: { apiKey: "k", baseUrl: "https://openai.example", estimateHold },
    tinfoil: { apiKey: "k", baseUrl: "https://tinfoil.example", estimateHold },
    upstreamTimeoutMs: 60_000, maxMessagesBodyBytes: 1_000_000, inflight,
    scheduleStreamDeadline(callback) {
      fireDeadline = callback;
      return () => { clearedDeadlines++; };
    },
    balances: {
      ...ledger,
      async settleHold(id, micros) {
        settlements.push(micros);
        return ledger.settleHold(id, micros);
      },
    },
    upstreamFetch: (async (url) => {
      expect(String(url)).toBe(`https://${s.provider}.example${s.path}`);
      return new Response(upstream, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });
  const request = new Request(`https://proxy.local${s.path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: s.model, [s.cap]: CAP, stream: true,
      ...(s.protocol === "responses" ? { input: "hi" } : { messages: [{ role: "user", content: "hi" }] }),
    }),
  });
  return {
    controller, inflight, settlements,
    response: () => routes(request, new URL(request.url))!,
    deadline: () => fireDeadline(),
    cancelled: () => cancelled,
    async close() {
      try { await Promise.all([...inflight].map((settle) => settle("drain"))); }
      finally { store.db.close(); }
    },
    assertSettled(expected: number, evidence: UsageEvidence | null) {
      expect(INITIAL - store.getBalance(hash)!).toBe(expected);
      expect(settlements).toEqual([expected]);
      expect(store.db.query("SELECT COUNT(*) AS n FROM holds").get()).toEqual({ n: 0 });
      expect(inflight.size).toBe(0);
      expect(clearedDeadlines).toBe(1);
      const snapshot = metrics.snapshot();
      expect(snapshot.billingEvidence).toEqual({
        reported: { count: evidence === "reported" ? 1 : 0, micros: evidence === "reported" ? expected : 0 },
        estimated: { count: evidence === "estimated" ? 1 : 0, micros: evidence === "estimated" ? expected : 0 },
      });
      expect(snapshot.requests).toBe(1);
      expect(snapshot.served + snapshot.servedPartial + snapshot.streamAborted + snapshot.bill.refundedInFull).toBe(1);
      expect(Object.values(snapshot.streamPartial.evidence).reduce((sum, value) => sum + value.count, 0)).toBe(snapshot.servedPartial);
      expect(Object.values(snapshot.streamPartial.cause).reduce((sum, value) => sum + value, 0)).toBe(snapshot.servedPartial);
      if (snapshot.servedPartial) {
        expect(Object.values(snapshot.streamPartial.evidence).reduce((sum, value) => sum + value.micros, 0)).toBe(expected);
      }
    },
  };
}

type ByteReader = Pick<ReadableStreamDefaultReader<Uint8Array>, "read">;

async function forward(h: ReturnType<typeof harness>, reader: ByteReader, bytes: Uint8Array) {
  h.controller.enqueue(bytes);
  const chunk = await reader.read();
  expect(chunk.done).toBe(false);
  expect(chunk.value).toEqual(bytes);
}

async function expectBroken(reader: ByteReader) {
  let rejected = false;
  try { await reader.read(); } catch { rejected = true; }
  expect(rejected).toBe(true);
}

const endings = ["cancel", "deadline", "drain", "in_band_error", "transport_error", "upstream_timeout"] as const;
for (const scenario of scenarios) {
  for (const evidence of ["none", "tool"] as const) {
    for (const ending of endings) {
      test(`${scenario.name}: ${ending} with ${evidence} evidence reconciles once`, async () => {
        const logs = spyOn(console, "error").mockImplementation(() => {});
        metrics.reset(0);
        const h = harness(scenario);
        try {
          const response = await h.response();
          expect(response.status).toBe(200);
          const reader = response.body!.getReader();
          const settle = [...h.inflight][0]!;
          const wire = encoder.encode(sse(evidence === "tool" ? outputEvents(scenario, "tool") : [{ type: "ping" }]));
          if (evidence === "tool") {
            const insideEmoji = Buffer.from(wire).indexOf(Buffer.from("💡")) + 2;
            await forward(h, reader, wire.slice(0, insideEmoji));
            await forward(h, reader, wire.slice(insideEmoji));
          } else await forward(h, reader, wire);
          if (ending === "cancel") {
            await reader.cancel("caller finished");
          } else if (ending === "deadline") {
            h.deadline();
            await settle("drain"); // join the already chosen deadline settlement
            await expectBroken(reader);
          } else if (ending === "drain") {
            await settle("drain");
            await expectBroken(reader);
          } else if (ending === "in_band_error") {
            await forward(h, reader, encoder.encode(sse([{ type: "error", error: { type: "overloaded_error" } }])));
            h.controller.close();
            expect((await reader.read()).done).toBe(true);
          } else {
            h.controller.error(ending === "upstream_timeout" ? new DOMException("upstream timed out", "TimeoutError") : new Error("provider stream broke"));
            await expectBroken(reader);
          }
          // A late shutdown callback must join the original decision, not refund or charge twice.
          await settle("drain");
          const hasCharge = evidence === "tool" || ending === "cancel" || ending === "deadline";
          const expected = hasCharge ? priceUsage(scenario.model, {
            input_tokens: INPUT, output_tokens: evidence === "tool" ? Math.ceil(OUTPUT.length / 4) : 0,
          }) : 0;
          h.assertSettled(expected, hasCharge ? "estimated" : null);
          const snapshot = metrics.snapshot();
          if (hasCharge) {
            const cause = ending === "cancel" ? "client_cancel" : ending === "drain" ? "shutdown_drain"
              : ending === "deadline" ? "deadline" : ending === "upstream_timeout" ? "upstream_timeout" : "upstream_error";
            expect(snapshot.streamPartial.cause[cause]).toBe(1);
            expect(snapshot.streamPartial.evidence.estimated).toEqual({ count: 1, micros: expected });
          } else {
            expect(snapshot.streamAborted).toBe(1);
          }
          if (ending === "in_band_error" || ending === "transport_error" || ending === "upstream_timeout") {
            expect(snapshot.failure.streamEstimated).toEqual(evidence === "tool" ? { count: 1, micros: expected } : { count: 0, micros: 0 });
            expect(snapshot.failure.streamRefunded).toBe(evidence === "none" ? 1 : 0);
            expect(snapshot.failure.streamTimeout).toBe(ending === "upstream_timeout" ? 1 : 0);
          } else {
            expect(h.cancelled()).toBe(1);
          }
        } finally {
          try { await h.close(); }
          finally {
            logs.mockRestore();
            metrics.reset(0);
          }
        }
      });
    }
  }

  test(`${scenario.name}: exact terminal usage overrides estimates and split UTF-8 passes unchanged`, async () => {
    metrics.reset(0);
    const h = harness(scenario);
    try {
      const response = await h.response();
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const settle = [...h.inflight][0]!;
      const wire = encoder.encode(sse([...outputEvents(scenario, "text"), ...terminalEvents(scenario, 1)]));
      const emoji = Buffer.from(wire).indexOf(Buffer.from("💡"));
      expect(emoji).toBeGreaterThan(0);
      const offsets = [0, emoji + 1, emoji + 3, emoji + 4, wire.length];
      for (let index = 1; index < offsets.length; index++) {
        await forward(h, reader, wire.slice(offsets[index - 1], offsets[index]));
      }
      h.controller.close();
      expect((await reader.read()).done).toBe(true);
      await settle("drain");
      h.assertSettled(priceUsage(scenario.model, { input_tokens: INPUT, output_tokens: 1 }), "reported");
      expect(metrics.snapshot().served).toBe(1);
      expect(metrics.snapshot().bill.holdExceeded).toBe(0);
    } finally {
      try { await h.close(); }
      finally { metrics.reset(0); }
    }
  });

  test(`${scenario.name}: terminal usage followed by provider failure reports the hold-clamped debit`, async () => {
    const logs = spyOn(console, "error").mockImplementation(() => {});
    metrics.reset(0);
    const h = harness(scenario);
    try {
      const response = await h.response();
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const settle = [...h.inflight][0]!;
      await forward(h, reader, encoder.encode(sse([
        ...outputEvents(scenario, "tool"), ...terminalEvents(scenario, 10_000),
        { type: "error", error: { type: "overloaded_error" } },
      ])));
      h.controller.close();
      expect((await reader.read()).done).toBe(true);
      await settle("drain");
      const hold = priceHoldBound(scenario.model, INPUT, CAP);
      expect(priceUsage(scenario.model, { input_tokens: INPUT, output_tokens: 10_000 })).toBeGreaterThan(hold);
      h.assertSettled(hold, "reported");
      const snapshot = metrics.snapshot();
      expect(snapshot.bill.holdExceeded).toBe(1);
      expect(snapshot.streamPartial.cause.upstream_error).toBe(1);
      expect(snapshot.streamPartial.evidence.reported).toEqual({ count: 1, micros: hold });
      expect(snapshot.failure.streamReported).toEqual({ count: 1, micros: hold });
    } finally {
      try { await h.close(); }
      finally {
        logs.mockRestore();
        metrics.reset(0);
      }
    }
  });

  test(`${scenario.name}: clean EOF without final usage is served with estimated billing evidence`, async () => {
    metrics.reset(0);
    const h = harness(scenario);
    try {
      const response = await h.response();
      const reader = response.body!.getReader();
      const settle = [...h.inflight][0]!;
      await forward(h, reader, encoder.encode(sse(outputEvents(scenario, "tool"))));
      h.controller.close();
      expect((await reader.read()).done).toBe(true);
      await settle("drain");
      h.assertSettled(priceUsage(scenario.model, { input_tokens: INPUT, output_tokens: Math.ceil(OUTPUT.length / 4) }), "estimated");
      expect(metrics.snapshot().served).toBe(1);
      expect(metrics.snapshot().servedPartial).toBe(0);
    } finally {
      try { await h.close(); }
      finally { metrics.reset(0); }
    }
  });
}

test("an estimated clean-EOF charge records the hold-clamped amount", async () => {
  const logs = spyOn(console, "error").mockImplementation(() => {});
  metrics.reset(0);
  const scenario = scenarios[2]!;
  const h = harness(scenario);
  try {
    const response = await h.response();
    const reader = response.body!.getReader();
    await forward(h, reader, encoder.encode(sse([
      { type: "response.output_text.delta", delta: "x".repeat(400) },
    ])));
    h.controller.close();
    expect((await reader.read()).done).toBe(true);
    const hold = priceHoldBound(scenario.model, INPUT, CAP);
    expect(priceUsage(scenario.model, { input_tokens: INPUT, output_tokens: 100 })).toBeGreaterThan(hold);
    h.assertSettled(hold, "estimated");
    expect(metrics.snapshot().bill.holdExceeded).toBe(1);
  } finally {
    try { await h.close(); }
    finally {
      logs.mockRestore();
      metrics.reset(0);
    }
  }
});
