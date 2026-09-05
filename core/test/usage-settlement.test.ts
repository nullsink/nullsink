import { expect, spyOn, test } from "bun:test";
import { buildProxyRoutes } from "../src/handler";
import { priceUsage } from "../src/cost";
import { byteBoundHold } from "../src/hold";
import { hashToken, openDb } from "../src/ledger/db";
import { localMeteringLedger } from "../src/ledger/port";
import * as metrics from "../src/metrics";

const cases = [
  {
    name: "Anthropic", path: "/v1/messages", model: "claude-opus-4-8", cap: { max_tokens: 16 },
    events: [
      { type: "message_start", message: { model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "abcdefgh" } },
    ],
  },
  {
    name: "Chat", path: "/v1/chat/completions", model: "gpt-4o", cap: { max_completion_tokens: 16 },
    events: [
      { model: "gpt-4o", choices: [{ delta: { role: "assistant" } }] },
      { choices: [{ delta: { tool_calls: [{ function: { arguments: "abcd" } }, { function: { arguments: "efgh" } }] } }] },
    ],
  },
  {
    name: "Responses", path: "/v1/responses", model: "gpt-4o", cap: { max_output_tokens: 16 },
    events: [
      { type: "response.created", response: { model: "gpt-4o" } },
      { type: "response.function_call_arguments.delta", delta: "abcdefgh" },
    ],
  },
];

function setup(upstreamFetch: () => Promise<Response>) {
  const balances = openDb(":memory:");
  const routes = buildProxyRoutes({
    anthropic: { apiKey: "k", baseUrl: "https://anthropic.example", version: "2023-06-01", estimateHold: byteBoundHold },
    openai: { apiKey: "k", baseUrl: "https://openai.example", estimateHold: byteBoundHold },
    balances: localMeteringLedger(balances), upstreamFetch: upstreamFetch as unknown as typeof fetch, upstreamTimeoutMs: 1000, maxMessagesBodyBytes: 1_000_000,
  });
  const hash = hashToken("pr_usage_settlement");
  balances.credit(hash, 1_000_000);
  return { balances, hash, handler: (req: Request) => routes(req, new URL(req.url))! };
}

for (const scenario of cases) {
  for (const ending of ["cancel", "upstream_error"] as const) {
    test(`${scenario.name} ${ending} after tool output charges that partial and releases the hold`, async () => {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        metrics.reset(0);
        let next = 0;
        let cancelled = false;
        const upstream = new ReadableStream<Uint8Array>({
          pull(controller) {
            const event = scenario.events[next++];
            if (event) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            else if (ending === "upstream_error") controller.error(new Error("stream interrupted"));
          },
          cancel() { cancelled = true; },
        });
        const { balances, hash, handler } = setup(async () => new Response(upstream, { headers: { "content-type": "text/event-stream" } }));
        const body = { model: scenario.model, ...scenario.cap, stream: true, messages: [{ role: "user", content: "hi" }] };
        const response = await handler(new Request(`https://proxy.local${scenario.path}`, {
          method: "POST", headers: { authorization: "Bearer pr_usage_settlement", "content-type": "application/json" }, body: JSON.stringify(body),
        }));
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        await reader.read();
        await reader.read();
        if (ending === "cancel") {
          await reader.cancel();
          expect(cancelled).toBe(true);
        } else {
          await expect(reader.read()).rejects.toThrow();
        }
        const input = scenario.name === "Anthropic" ? 10 : Math.ceil(Buffer.byteLength(JSON.stringify(body), "utf8") / 4);
        const cost = priceUsage(scenario.model, { input_tokens: input, output_tokens: 2 });
        expect(balances.getBalance(hash)).toBe(1_000_000 - cost);
        expect(balances.recoverHolds()).toEqual({ count: 0, micros: 0 });
        expect(metrics.snapshot().streamPartial.evidence.estimated).toEqual({ count: 1, micros: cost });
      } finally {
        errors.mockRestore();
      }
    });
  }

  test(`${scenario.name} buffered empty usage triggers the existing unmetered-response alarm`, async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      metrics.reset(0);
      const { balances, hash, handler } = setup(async () => Response.json({ model: scenario.model, usage: {} }));
      const response = await handler(new Request(`https://proxy.local${scenario.path}`, {
        method: "POST", headers: { authorization: "Bearer pr_usage_settlement", "content-type": "application/json" },
        body: JSON.stringify({ model: scenario.model, ...scenario.cap, messages: [{ role: "user", content: "hi" }] }),
      }));
      expect(response.status).toBe(200);
      expect(balances.getBalance(hash)).toBe(1_000_000);
      expect(metrics.snapshot().bill.refundedInFull).toBe(1);
      expect(balances.recoverHolds()).toEqual({ count: 0, micros: 0 });
    } finally {
      errors.mockRestore();
    }
  });
}
