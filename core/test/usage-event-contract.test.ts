import { expect, test } from "bun:test";
import { streamUsageScanner } from "../src/cost/usage/anthropic";
import { openaiChatScanner } from "../src/cost/usage/openai";
import type { UsageScanner } from "../src/cost/usage/types";

const feed = (scanner: UsageScanner, ...events: unknown[]) => {
  for (const event of events) scanner.feed(`data: ${JSON.stringify(event)}\n\n`);
};
const start = { type: "message_start", message: { model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 0 } } };
const output = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "abcdefgh" } };
const terminal = (output_tokens: number) => ({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens } });
const opaque = "Q".repeat(4096);
const citation = {
  type: "content_block_delta", index: 0, delta: {
    type: "citations_delta", citation: {
      type: "char_location", cited_text: "quoted source ".repeat(1024), document_index: 0,
      document_title: "Source", start_char_index: 0, end_char_index: 14336,
    },
  },
};

// Contract: https://platform.claude.com/docs/en/build-with-claude/citations#token-costs
test("Anthropic citation text does not become generated output", () => {
  const scanner = streamUsageScanner();
  feed(scanner, start, output, citation);
  expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "estimated", usage: { input_tokens: 10, output_tokens: 2 } });
  feed(scanner, terminal(1), citation);
  expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 1 } });
});

// Contract: https://platform.claude.com/docs/en/build-with-claude/thinking
for (const { name, events } of [
  {
    name: "omitted thinking", events: [
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: opaque } },
      { type: "content_block_stop", index: 0 },
    ],
  },
  {
    name: "redacted thinking", events: [
      { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: opaque } },
      { type: "content_block_stop", index: 0 },
    ],
  },
]) {
  test(`Anthropic ${name} uses reported counts, never opaque data length`, () => {
    const scanner = streamUsageScanner();
    feed(scanner, start, ...events);
    expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "reported", usage: { input_tokens: 10, output_tokens: 0 } });
    feed(scanner,
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { ...output, index: 1 },
    );
    expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "estimated", usage: { output_tokens: 2 } });
    feed(scanner, terminal(128));
    expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { input_tokens: 10, output_tokens: 128 } });
  });
}

// Contract: https://platform.claude.com/docs/en/build-with-claude/streaming#other-events
test("Anthropic pings and unknown events preserve final usage before message_stop", () => {
  const scanner = streamUsageScanner();
  feed(scanner, start, output, terminal(1));
  const final = scanner.result();
  expect(final).toMatchObject({ evidence: "reported", usage: { output_tokens: 1 } });
  for (const event of [
    { type: "ping" },
    { type: "provider.future_event", text: opaque, usage: { input_tokens: 999, output_tokens: 999 } },
    { type: "content_block_delta", index: 0, delta: { type: "future_metadata_delta", text: opaque } },
  ]) {
    feed(scanner, event);
    expect(scanner.result()).toEqual(final);
    expect(scanner.errored()).toBe(false);
  }
});

// Contracts: https://docs.vllm.ai/en/latest/features/reasoning_outputs/
// https://docs.tinfoil.sh/guides/web-search#optional-usage-reporting
for (const { name, delta } of [
  { name: "native reasoning", delta: { reasoning: "abcdefgh" } },
  { name: "legacy reasoning with a null current alias", delta: { reasoning: null, reasoning_content: "abcdefgh" } },
]) {
  test(`Tinfoil ${name} remains partial through finish_reason until reported usage`, () => {
    const ctx = { model: "gpt-oss-120b", inputTokens: 10 };
    const scanner = openaiChatScanner(ctx);
    feed(scanner,
      { model: ctx.model, choices: [{ index: 0, delta: { role: "assistant", content: null } }], usage: null },
      { choices: [{ index: 0, delta }], usage: null },
      { choices: [{ index: 0, delta: { content: "ijklmnop" }, finish_reason: null }], usage: null },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null },
      { choices: [], usage: null },
    );
    expect(scanner.result("evidenced_only")).toMatchObject({ model: ctx.model, evidence: "estimated", usage: { input_tokens: 10, output_tokens: 4 } });
    feed(scanner, { model: ctx.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 } });
    scanner.feed("data: [DONE]\n\n");
    expect(scanner.result()).toMatchObject({ model: ctx.model, evidence: "reported", usage: { input_tokens: 10, output_tokens: 7 } });
  });
}
