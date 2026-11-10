import { expect, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import { ANTHROPIC_COUNT_OMIT, byteBoundHold, makeCountTokensHold, type HoldEstimator } from "../src/hold";

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";
const BODY = { model: FABLE, max_tokens: 20, messages: [{ role: "user", content: "hello" }] };

function harness(respond: () => Response, { balance = 1_000_000, estimate = byteBoundHold }: {
  balance?: number;
  estimate?: HoldEstimator;
} = {}) {
  const calls = { estimate: 0, held: [] as number[], charged: [] as number[], forwarded: [] as string[] };
  const handler = createProxyHandler({
    anthropic: {
      apiKey: "upstream-key", baseUrl: "https://provider.example", version: "2023-06-01",
      estimateHold: (input) => { calls.estimate++; return estimate(input); },
    },
    upstreamTimeoutMs: 1_000, maxMessagesBodyBytes: 4096,
    balances: {
      getBalance: async () => balance,
      openHold: async (_hash, amount) => { calls.held.push(amount); return amount <= balance; },
      settleHold: async (_holdId, amount) => { calls.charged.push(amount); return true; },
    },
    upstreamFetch: (async (_url, init) => {
      calls.forwarded.push(String(init?.body));
      return respond();
    }) as typeof fetch,
  });
  const send = (body: string | object) => handler(new Request("https://proxy.local/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": "test-token" },
    body: typeof body === "string" ? body : JSON.stringify({ ...BODY, ...body }),
  }));
  return { calls, send };
}

function sse(...events: object[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

for (const [speed, charged] of [["fast", 541], ["standard", 270], [undefined, 541], ["unknown", 541]] as const) {
  test(`fast opt-in reserves at fast rates and bills a buffered response reporting ${speed}`, async () => {
    const counted: object[] = [];
    const estimate = makeCountTokensHold({
      countUrl: "https://provider.example/v1/messages/count_tokens", authHeaders: {},
      omit: ANTHROPIC_COUNT_OMIT, timeoutMs: 1_000,
      fetchImpl: (async (_url, init) => {
        counted.push(JSON.parse(String(init?.body)));
        return Response.json({ input_tokens: 10 });
      }) as typeof fetch,
    });
    const cacheControl = { type: "ephemeral", ttl: "1h" };
    const h = harness(() => Response.json({
      model: FABLE, usage: {
        speed, input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 3,
        cache_creation_input_tokens: 4, cache_creation: { ephemeral_1h_input_tokens: 1 },
      },
    }), { estimate });

    const response = await h.send({ speed: "fast", cache_control: cacheControl });

    expect(response.status).toBe(200);
    expect(counted).toEqual([{ model: FABLE, messages: BODY.messages, cache_control: cacheControl }]);
    // The padded count is 75. At fast speed 1h cache writes are $32/M and output is $80/M.
    expect(h.calls.held).toEqual([75 * 32 + BODY.max_tokens * 80]);
    expect(h.calls.charged).toEqual([charged]);
    expect(h.calls.forwarded.map((raw) => JSON.parse(raw).speed)).toEqual(["fast"]);
  });
}

test("the fast output reservation rejects insufficient credit before token counting or forwarding", async () => {
  const h = harness(() => { throw new Error("unexpected upstream call"); }, { balance: 1_000 });

  // Twenty Fable output tokens cost 800 microdollars at standard speed, 1,600 at fast speed.
  expect((await h.send({ speed: "fast" })).status).toBe(402);
  expect(h.calls).toEqual({ estimate: 0, held: [], charged: [], forwarded: [] });
});

test("duplicate speed keys are normalized before reserving from the forwarded byte bound", async () => {
  const h = harness(() => Response.json({ model: FABLE, usage: { speed: "fast", input_tokens: 1, output_tokens: 1 } }));
  const raw = '{"speed":"fast","s\\u0070eed":"standard",' + JSON.stringify(BODY).slice(1, -1)
    + ',"tools":[{"name":"calc","input_schema":{"type":"object","properties":{"values":{"type":"array","default":[1e20,1e20,1e20,1e20]}}}}]}';
  const forwarded = JSON.stringify(JSON.parse(raw));

  expect(forwarded.length).toBeGreaterThan(raw.length);
  expect((await h.send(raw)).status).toBe(200);
  expect(h.calls.forwarded).toEqual([forwarded]);
  expect(h.calls.held).toEqual([Buffer.byteLength(forwarded) * 10 + BODY.max_tokens * 40]);
  expect(h.calls.charged).toEqual([48]);
});

for (const [startSpeed, deltaSpeed, charged] of [["fast", null, 224], ["fast", "standard", 112], ["standard", "fast", 224]] as const) {
  test(`stream settlement uses start speed ${startSpeed} and delta speed ${deltaSpeed}`, async () => {
    const upstream = sse(
      { type: "message_start", message: { model: OPUS, usage: { speed: startSpeed, input_tokens: 3, output_tokens: 0 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { speed: deltaSpeed, output_tokens: 5 } },
      { type: "message_stop" },
    );
    const h = harness(() => new Response(upstream, { headers: { "content-type": "text/event-stream" } }));
    const response = await h.send({ model: `anthropic/${OPUS}`, speed: "fast", stream: true });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(upstream);
    const forwarded = h.calls.forwarded[0]!;
    expect(JSON.parse(forwarded).model).toBe(OPUS);
    // Opus 5.5 fast uses $10/M cache writes (its largest applicable input rate) and $40/M output.
    expect(h.calls.held).toEqual([Buffer.byteLength(forwarded) * 10 + BODY.max_tokens * 40]);
    expect(h.calls.charged).toEqual([charged]);
  });
}

test("a canceled fast stream bills the speed already reported in message_start", async () => {
  const start = sse({ type: "message_start", message: { model: FABLE, usage: {
    speed: "standard", input_tokens: 7, output_tokens: 0,
  } } });
  const h = harness(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(start)); },
  }), { headers: { "content-type": "text/event-stream" } }));
  const response = await h.send({ speed: "fast", stream: true });
  const reader = response.body!.getReader();

  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  expect(h.calls.charged).toEqual([56]);
});
