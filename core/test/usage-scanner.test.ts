// Direct unit tests for two streaming-scanner billing paths flagged as surviving mutants (the broad streaming
// tests drive the scanners through the handler with multi-frame streams, so these single-frame edges slip
// through).
import { test, expect } from "bun:test";
import { streamUsageScanner } from "../src/cost/usage/anthropic";
import { openaiChatScanner, openaiResponsesScanner } from "../src/cost/usage/openai";

const feed = (scan: { feed(c: string): void }, s: string) => scan.feed(s);

// anthropic.ts:59 — `output_tokens: u.output_tokens ?? 0` survived `→ u.output_tokens && 0` (always 0). That
// drops the ONLY output figure billed when a client disconnects right after message_start (before any delta).
test("Anthropic scanner bills the message_start output_tokens when no delta follows", () => {
  const scan = streamUsageScanner();
  feed(scan, `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`);
  const m = scan.result();
  expect(m).not.toBeNull();
  expect(m!.usage.output_tokens).toBe(5); // the `&& 0` mutant would make this 0
  expect(m!.usage.input_tokens).toBe(10);
  expect(m!.evidence).toBe("reported"); // cumulative provider usage, not a guarantee of completion
});

test("Anthropic usage stays provider-reported before and after message_stop", () => {
  const scan = streamUsageScanner();
  feed(scan, `data: ${JSON.stringify({ type: "message_start", message: { model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 0 } } })}\n\n`);
  feed(scan, `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 7 } })}\n\n`);
  const beforeStop = scan.result();
  expect(beforeStop!.evidence).toBe("reported");
  feed(scan, `data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  expect(scan.result()).toEqual(beforeStop);
  expect(scan.result()!.usage.output_tokens).toBe(7);
});

test("OpenAI-compatible nonterminal usage is reported, not proof of completion", () => {
  const scan = openaiChatScanner({ model: "gpt-4o", inputTokens: 10 });
  feed(scan, `data: ${JSON.stringify({
    model: "gpt-4o",
    choices: [{ delta: { role: "assistant" }, finish_reason: null }],
    usage: { prompt_tokens: 100, completion_tokens: 0 },
  })}\n\n`);
  const m = scan.result();
  expect(m!.evidence).toBe("reported");
  expect(m!.usage.input_tokens).toBe(100);
  expect(m!.usage.output_tokens).toBe(0);
});

// cost/usage/openai.ts:183 — the Responses disconnect path accumulates `contentChars` from
// `response.output_text.delta` frames; both EqualityOperator negations survived. On a mid-stream disconnect
// (no terminal event) that count is the SOLE basis for the partial-output bill.
test("OpenAI Responses scanner estimates disconnect output from streamed delta chars (no terminal event)", () => {
  const scan = openaiResponsesScanner({ model: "gpt-4o", inputTokens: 10 });
  feed(scan, `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "abcd" })}\n\n`);
  feed(scan, `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "efgh" })}\n\n`);
  const m = scan.result(); // no response.completed → disconnect path
  expect(m).not.toBeNull();
  expect(m!.usage.output_tokens).toBe(2); // ceil(8 chars / 4); a dropped delta-accumulation mutant → 0
  expect(m!.usage.input_tokens).toBe(10); // the input floor from ctx
  expect(m!.model).toBe("gpt-4o");
  expect(m!.evidence).toBe("estimated");
});

// Positive control: a clean close with a terminal usage event bills exact usage, not the char estimate.
test("OpenAI Responses scanner bills exact usage on a clean close (terminal event present)", () => {
  const scan = openaiResponsesScanner({ model: "gpt-4o", inputTokens: 10 });
  feed(scan, `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "abcd" })}\n\n`);
  feed(scan, `data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-4o-2024-08-06", usage: { input_tokens: 100, output_tokens: 50 } } })}\n\n`);
  const m = scan.result();
  expect(m!.usage.output_tokens).toBe(50); // exact, not ceil(4/4)=1
  expect(m!.model).toBe("gpt-4o-2024-08-06");
  expect(m!.evidence).toBe("reported");
});
