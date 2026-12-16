// Billing acceptance tests: real handler, hold journal and balance; deterministic native provider replies.
// Upfront Anthropic refusals bill input/cache usage only for the documented billable categories. The free
// exception must not spread to partial Claude refusals, ordinary empty responses, or other providers.
import { expect, spyOn, test } from "bun:test";
import { createProxyHandler, type ProxyHandlerDeps } from "../src/handler";
import { byteBoundHold } from "../src/hold";
import { hashToken, openDb } from "../src/ledger/db";
import { localMeteringLedger } from "../src/ledger/port";
import * as metrics from "../src/metrics";
import { OPENAI_MODEL, OPENAI_RATES } from "./support/openai-fixture";

const INITIAL = 10_000_000;
const TOKEN = "pr_refusal_contract";
const HASH = hashToken(TOKEN);
const MODEL = "claude-fable-5-1";
const enc = new TextEncoder();
const usage = {
  input_tokens: 80, output_tokens: 0, cache_read_input_tokens: 20, cache_creation_input_tokens: 40,
  cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 10 },
};
// Independent public-rate oracle, in microdollars: input 10; read .25; write 12.5; 1h write 20; output 50.
const INPUT_COST = 80 * 10 + 20 * 0.25 + 30 * 12.5 + 10 * 20;
const refusal = (over: object = {}) => ({
  id: "msg_contract", type: "message", role: "assistant", model: MODEL,
  content: [], stop_reason: "refusal", stop_sequence: null, usage, ...over,
});
const start = () => ({ type: "message_start", message: refusal({ stop_reason: null }) });
const terminal = (output = 0, stopDetails?: unknown) => ({
  type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null, stop_details: stopDetails },
  usage: { output_tokens: output },
});
const frames = (events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");
const refusalFrames = (stopDetails?: unknown) => frames([start(), terminal(0, stopDetails), { type: "message_stop" }]);
type RefusalCase = {
  name: string; details: unknown; billing: "billed" | "free" | "unclassified"; cost: number; warning?: true;
};
const categoryCase = (category: string | null, billed = false, warning?: true): RefusalCase => ({
  name: `category ${category}`, details: { type: "refusal", category },
  billing: billed ? "billed" : "free", cost: billed ? INPUT_COST : 0, warning,
});
const refusalCases: RefusalCase[] = [
  ...["bio", "frontier_llm", "reasoning_extraction"].map((category) => categoryCase(category, true)),
  ...["cyber", "general_harms", null].map((category) => categoryCase(category)),
  categoryCase("future_category", false, true),
  ...[
    { name: "missing details", details: undefined },
    { name: "null details", details: null },
    { name: "array details", details: [] },
    { name: "wrong details type", details: { type: "end_turn", category: "bio" } },
    { name: "missing details type", details: { category: "bio" } },
    { name: "missing category", details: { type: "refusal" } },
    { name: "numeric category", details: { type: "refusal", category: 1 } },
    { name: "object category", details: { type: "refusal", category: { name: "bio" } } },
  ].map((example) => ({ ...example, billing: "unclassified" as const, cost: 0 })),
];
// Exercise transport races with explicit evidence for both paid and free billing, not legacy missing metadata.
const transportCases = [categoryCase("bio", true), categoryCase("cyber")];
function assertAnthropic(example: RefusalCase) {
  expect(metrics.snapshot().anthropic).toEqual({
    settled: { count: 1, micros: example.cost },
    upfrontRefusals: {
      billed: Number(example.billing === "billed"), free: Number(example.billing === "free"),
      unclassified: Number(example.billing === "unclassified"),
    },
    policyWarnings: Number(example.billing === "unclassified" || example.warning === true),
  });
}

type Upstream = (url: string, init: RequestInit) => Promise<Response>;
function fixture(upstream: Upstream, over: Partial<ProxyHandlerDeps> = {}) {
  metrics.reset(0);
  const balances = openDb(":memory:");
  balances.credit(HASH, INITIAL);
  const config = { apiKey: "operator-test-key", baseUrl: "https://upstream.example", estimateHold: byteBoundHold };
  const calls: { url: string; body: string }[] = [];
  const handler = createProxyHandler({
    anthropic: { ...config, version: "2023-06-01" }, openai: config, tinfoil: config,
    upstreamTimeoutMs: 1000, maxMessagesBodyBytes: 33_554_432,
    balances: localMeteringLedger(balances),
    upstreamFetch: (async (url: string, init: RequestInit) => {
      // A real positive reservation must exist before any upstream work, including ultimately free replies.
      expect(balances.getBalance(HASH)).toBeLessThan(INITIAL);
      calls.push({ url, body: String(init.body) });
      return upstream(url, init);
    }) as typeof fetch,
    ...over,
  });
  return {
    handler, calls,
    assertDebit(expected: number) {
      expect(INITIAL - balances.getBalance(HASH)!).toBe(expected);
      expect(balances.db.query("SELECT COUNT(*) AS n FROM holds").get()).toEqual({ n: 0 });
      expect(calls).toHaveLength(1);
    },
  };
}

function request(stream = false, model = MODEL, path = "/v1/messages") {
  const body = path === "/v1/responses"
    ? { model, stream, max_output_tokens: 128, input: "test" }
    : { model, stream, max_tokens: 128, messages: [{ role: "user", content: "test" }] };
  return new Request(`https://proxy.local${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": TOKEN, authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
}
const jsonReply = (text: string): Upstream => async () => new Response(text, {
  headers: { "content-type": "application/json", "x-should-retry": "false" },
});
const streamReply = (text: string, stayOpen = false, onCancel = () => {}): Upstream => async () => new Response(
  new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(enc.encode(text)); if (!stayOpen) controller.close(); },
    cancel: onCancel,
  }), { headers: { "content-type": "text/event-stream" } },
);

for (const stream of [false, true]) for (const example of refusalCases) {
  test(`${stream ? "SSE" : "JSON"} upfront refusal ${example.name} settles ${example.billing} and preserves the native reply`, async () => {
    const logs = spyOn(console, "error").mockImplementation(() => {});
    try {
      // Pretty JSON and CRLF SSE assert byte preservation, not merely semantic equivalence.
      const bytes = stream ? refusalFrames(example.details) : JSON.stringify(refusal({ stop_details: example.details }), null, 2);
      const f = fixture(stream ? streamReply(bytes) : jsonReply(bytes));
      const req = request(stream);
      const originalRequest = await req.clone().text();
      const response = await f.handler(req);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(stream ? "text/event-stream" : "application/json");
      expect(await response.text()).toBe(bytes);
      expect(f.calls[0]!.body).toBe(originalRequest);
      f.assertDebit(example.cost);
      const outcome = metrics.snapshot();
      expect([outcome.served, outcome.servedPartial, outcome.streamAborted, outcome.bill.refundedInFull]).toEqual([1, 0, 0, 0]);
      expect(outcome.billingEvidence.reported).toEqual({ count: 1, micros: example.cost });
      assertAnthropic(example);
      expect(logs.mock.calls.flat().join("\n")).not.toContain("without parseable usage");
    } finally { logs.mockRestore(); }
  });
}

for (const example of transportCases) for (const cause of ["client_cancel", "deadline", "shutdown_drain"] as const) {
  test(`terminal ${example.billing} upfront refusal settles once when ${cause} closes the transport`, async () => {
    const inflight = new Set<(reason?: "drain") => Promise<void>>();
    let fireDeadline!: () => void;
    let cancelled = false;
    const bytes = frames([start(), terminal(0, example.details)]); // terminal usage is enough; message_stop never arrives
    const f = fixture(streamReply(bytes, true, () => { cancelled = true; }), {
      inflight, scheduleStreamDeadline: (fire) => { fireDeadline = fire; return () => {}; },
    });
    const response = await f.handler(request(true));
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(bytes);
    if (cause === "client_cancel") await reader.cancel();
    else if (cause === "deadline") fireDeadline();
    else await Promise.all([...inflight].map((settle) => settle("drain")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.assertDebit(example.cost);
    expect(cancelled).toBe(true);
    expect(inflight.size).toBe(0);
    expect(metrics.snapshot().bill.refundedInFull).toBe(0);
    await reader.cancel().catch(() => {});
    assertAnthropic(example);
  });
}

const generatedBlocks = [
  { type: "text", text: "Partial response." },
  { type: "thinking", thinking: "Partial reasoning.", signature: "fixture-signature" },
  { type: "tool_use", id: "tool_contract", name: "test", input: {} },
];
for (const example of transportCases) for (const block of generatedBlocks) {
  for (const stream of [false, true]) {
    test(`${stream ? "SSE" : "JSON"} ${example.name} refusal after ${block.type} bills reported input and output`, async () => {
      const bytes = stream ? frames([
        start(), { type: "content_block_start", index: 0, content_block: block },
        { type: "content_block_stop", index: 0 }, terminal(4, example.details), { type: "message_stop" },
      ]) : JSON.stringify(refusal({ stop_details: example.details, content: [block], usage: { ...usage, output_tokens: 4 } }));
      const f = fixture(stream ? streamReply(bytes) : jsonReply(bytes));
      const response = await f.handler(request(stream));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(bytes);
      f.assertDebit(INPUT_COST + 4 * 50);
      expect(metrics.snapshot().anthropic.upfrontRefusals).toEqual({ billed: 0, free: 0, unclassified: 0 });
    });
  }
}

test("empty content frame prevents the upfront exception even if final output usage is zero", async () => {
  const bytes = frames([
    start(), { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_stop", index: 0 }, terminal(), { type: "message_stop" },
  ]);
  const f = fixture(streamReply(bytes));
  expect(await (await f.handler(request(true))).text()).toBe(bytes);
  f.assertDebit(INPUT_COST);
});

test("an in-band error before message_stop retains reported usage billing", async () => {
  const logs = spyOn(console, "error").mockImplementation(() => {});
  try {
    const bytes = frames([start(), terminal(), { type: "error", error: { type: "overloaded_error", message: "fixture" } }]);
    const f = fixture(streamReply(bytes));
    expect(await (await f.handler(request(true))).text()).toBe(bytes);
    f.assertDebit(INPUT_COST);
    expect(metrics.snapshot().servedPartial).toBe(1);
  } finally { logs.mockRestore(); }
});

for (const example of transportCases) for (const cause of ["in-band error", "transport error"] as const) {
  test(`${cause} after message_stop preserves ${example.billing} refusal settlement and error metrics`, async () => {
    const logs = spyOn(console, "error").mockImplementation(() => {});
    try {
      const bytes = refusalFrames(example.details);
      const errorFrame = frames([{ type: "error", error: { type: "overloaded_error", message: "fixture" } }]);
      let failTransport!: () => void;
      const upstream: Upstream = cause === "in-band error" ? streamReply(bytes + errorFrame) : async () => new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(bytes));
            failTransport = () => controller.error(new Error("fixture transport failure"));
          },
        }), { headers: { "content-type": "text/event-stream" } },
      );
      const f = fixture(upstream);
      const response = await f.handler(request(true));
      if (cause === "in-band error") expect(await response.text()).toBe(bytes + errorFrame);
      else {
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe(bytes);
        failTransport();
        await expect(reader.read()).rejects.toBeUndefined();
      }
      f.assertDebit(example.cost);
      const outcome = metrics.snapshot();
      expect([outcome.served, outcome.servedPartial, outcome.streamAborted]).toEqual([0, 1, 0]);
      expect(outcome.streamPartial.cause.upstream_error).toBe(1);
      expect(outcome.billingEvidence.reported).toEqual({ count: 1, micros: example.cost });
      assertAnthropic(example);
    } finally { logs.mockRestore(); }
  });
}

for (const stopReason of ["end_turn", "max_tokens"]) {
  test(`empty Anthropic ${stopReason} response still bills reported input`, async () => {
    const f = fixture(jsonReply(JSON.stringify(refusal({ stop_reason: stopReason }))));
    expect((await f.handler(request())).status).toBe(200);
    f.assertDebit(INPUT_COST);
  });
}

// Other providers' refusal/finish markers do not mean "unbilled". In particular, hidden reasoning is
// already included in output_tokens, even when the output array or visible message is empty.
const otherCases = [
  { name: "OpenAI completed refusal", model: OPENAI_MODEL, path: "/v1/responses", input: 20, output: 7,
    reply: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Declined." }] }] } },
  { name: "OpenAI reasoning-only max_output_tokens", model: OPENAI_MODEL, path: "/v1/responses", input: 20, output: 7,
    reply: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } },
  { name: "OpenAI empty completed response", model: OPENAI_MODEL, path: "/v1/responses", input: 20, output: 0,
    reply: { status: "completed", output: [] } },
  { name: "OpenAI empty chat", model: OPENAI_MODEL, path: "/v1/chat/completions", input: 20, output: 0,
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "" } }] } },
  { name: "OpenAI content-filtered chat", model: OPENAI_MODEL, path: "/v1/chat/completions", input: 20, output: 7,
    reply: { choices: [{ finish_reason: "content_filter", message: { role: "assistant", content: "", refusal: "Declined." } }] } },
  { name: "Tinfoil reasoning-only refusal", model: "gpt-oss-120b", path: "/v1/chat/completions", input: 20, output: 7,
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "", refusal: "Declined." } }] } },
  { name: "OpenAI valid all-zero usage", model: OPENAI_MODEL, path: "/v1/responses", input: 0, output: 0,
    reply: { status: "completed", output: [] } },
];
for (const example of otherCases) {
  for (const stream of [false, true]) {
    test(`${stream ? "SSE" : "JSON"} ${example.name} charges exactly provider usage`, async () => {
      const responses = example.path === "/v1/responses";
      const reportedUsage = responses
        ? { input_tokens: example.input, output_tokens: example.output, output_tokens_details: { reasoning_tokens: example.output } }
        : { prompt_tokens: example.input, completion_tokens: example.output, completion_tokens_details: { reasoning_tokens: example.output } };
      const reply = { model: example.model, usage: reportedUsage, ...example.reply };
      const choices = example.reply.choices?.map((choice) => ({
        index: 0, finish_reason: choice.finish_reason, delta: choice.message,
      })) ?? [];
      const bytes = !stream ? JSON.stringify(reply) : responses
        ? frames([{ type: reply.status === "incomplete" ? "response.incomplete" : "response.completed", response: reply }])
        : frames([{ model: example.model, choices }, { model: example.model, choices: [], usage: reportedUsage }]) + "data: [DONE]\r\n\r\n";
      const f = fixture(stream ? streamReply(bytes) : jsonReply(bytes));
      const response = await f.handler(request(stream, example.model, example.path));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(bytes);
      // Public USD/Mtoken = microdollars/token; reasoning is a subset and must never be added twice.
      const rates = example.model === OPENAI_MODEL ? OPENAI_RATES : { input: 0.15, output: 0.6 };
      f.assertDebit(Math.floor(example.input * rates.input + example.output * rates.output));
      expect(metrics.snapshot().bill.refundedInFull).toBe(0);
      expect(metrics.snapshot().anthropic.settled).toEqual({ count: 0, micros: 0 });
    });
  }
}
