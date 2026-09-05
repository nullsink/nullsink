import { expect, test } from "bun:test";
import fc from "fast-check";
import { streamUsageScanner } from "../src/cost/usage/anthropic";
import { openaiChatScanner, openaiResponsesScanner } from "../src/cost/usage/openai";
import type { UsageScanner } from "../src/cost/usage/types";

const ctx = { model: "gpt-4o", inputTokens: 13 };
// Eight UTF-16 code units each, including characters split across UTF-8 byte reads.
const text = 'Aé中🙂\n"\\';
const thinking = "think...";
const arguments1 = '{"q":1}';
const arguments2 = "0";
const openAIUsage = { input_tokens: 25, output_tokens: 0, input_tokens_details: { cached_tokens: 5, cache_write_tokens: 7 } };
const anthropicUsage = { input_tokens: 13, output_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 };
const start = { type: "message_start", message: { model: "claude-opus-4-8", usage: anthropicUsage } };
const chatUsage = { prompt_tokens: 25, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 7 } };

const adapters = [
  {
    name: "Anthropic", scanner: streamUsageScanner,
    partial: [
      start,
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking } },
      { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: text } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "metadata-only", name: "lookup", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: arguments1 } },
      { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: arguments2 } },
    ],
    terminal: [{ type: "message_delta", usage: { output_tokens: 0 } }, { type: "message_stop" }],
    late: [
      { type: "content_block_delta", delta: { type: "text_delta", text: "late output" } },
      { type: "message_delta", usage: { input_tokens: 999, output_tokens: 999 } },
      { type: "message_start", message: { model: "another-model", usage: { input_tokens: 999, output_tokens: 999 } } },
    ],
    output: (value: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text: value } }),
  },
  {
    name: "Chat", scanner: () => openaiChatScanner(ctx),
    partial: [
      { model: ctx.model, choices: [{ index: 0, delta: { role: "assistant" } }] },
      { choices: [{ index: 0, delta: { content: text, reasoning: thinking, reasoning_content: thinking } }] },
      { choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: "metadata-only", function: { name: "lookup", arguments: arguments1 } },
        { index: 1, function: { arguments: arguments2 } },
      ] } }] },
      { choices: [{ delta: { content: null, tool_calls: [null, { function: { name: text } }] } }, null] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ],
    terminal: [{ model: ctx.model, choices: [], usage: chatUsage }],
    late: [
      { choices: [{ delta: { content: "late output" } }] },
      { model: "another-model", choices: [], usage: { prompt_tokens: 999, completion_tokens: 999 } },
    ],
    output: (value: string) => ({ choices: [{ delta: { content: value } }] }),
  },
  {
    name: "Responses", scanner: () => openaiResponsesScanner(ctx),
    partial: [
      { type: "response.created", response: { model: ctx.model } },
      { type: "response.output_text.delta", delta: text },
      { type: "response.reasoning_text.delta", delta: thinking },
      { type: "response.function_call_arguments.delta", item_id: "tool-1", delta: arguments1 },
      { type: "response.custom_tool_call_input.delta", item_id: "tool-2", delta: arguments2 },
      { type: "response.reasoning_summary_text.delta", delta: thinking },
      { type: "response.output_text.done", text },
      { type: "response.function_call_arguments.done", arguments: arguments1 },
      { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text }] } },
    ],
    terminal: [{ type: "response.completed", response: { model: ctx.model, usage: openAIUsage } }],
    late: [
      { type: "response.output_text.delta", delta: "late output" },
      { type: "response.completed", response: { model: "another-model", usage: { input_tokens: 999, output_tokens: 999 } } },
    ],
    output: (value: string) => ({ type: "response.output_text.delta", delta: value }),
  },
];

function wire(events: unknown[], newline = "\n"): string {
  return events.map((event) => `: keepalive${newline}event: ignored-label${newline}data: ${JSON.stringify(event)}${newline}${newline}`).join("");
}

function feedBytes(scanner: UsageScanner, input: string, sizes: number[]): void {
  const bytes = new TextEncoder().encode(input);
  const decoder = new TextDecoder();
  let offset = 0;
  let chunk = 0;
  while (offset < bytes.length) {
    const end = offset + sizes[chunk++ % sizes.length]!;
    scanner.feed(decoder.decode(bytes.subarray(offset, end), { stream: true }));
    offset = end;
  }
  scanner.feed(decoder.decode());
}

const ignored = [null, [], 4, { type: "provider.future_event", delta: "not output" }];
const expectedFinal = { evidence: "reported", usage: { input_tokens: 13, output_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } };

for (const adapter of adapters) {
  test(`${adapter.name}: mixed output and terminal usage survive arbitrary byte fragmentation`, () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 37 }), { minLength: 1, maxLength: 24 }),
      fc.boolean(),
      (sizes, crlf) => {
        const scanner = adapter.scanner();
        const newline = crlf ? "\r\n" : "\n";
        feedBytes(scanner, wire(adapter.partial, newline), sizes);
        // The four output fragments have 8 + 8 + 7 + 1 code units: six tokens under the existing heuristic.
        expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "estimated", usage: { input_tokens: 13, output_tokens: 6 } });
        const beforeNoise = scanner.result("evidenced_only");
        feedBytes(scanner, `data: {broken${newline}${newline}` + wire(ignored, newline), sizes);
        expect(scanner.result("evidenced_only")).toEqual(beforeNoise);
        feedBytes(scanner, wire(adapter.terminal, newline), sizes);
        expect(scanner.result()).toMatchObject(expectedFinal);
      },
    ), { seed: 52026, numRuns: 60 });
  });

  test(`${adapter.name}: JSON-escaped SSE-shaped content remains output, never a usage event`, () => {
    const scanner = adapter.scanner();
    if (adapter.name === "Anthropic") scanner.feed(wire([start]));
    const content = '\n\ndata: {"type":"message_delta","usage":{"output_tokens":999}}\n\ndata: [DONE]\n';
    feedBytes(scanner, wire([adapter.output(content)]), [1]);
    expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "estimated", usage: { output_tokens: 20 } });
  });

  test(`${adapter.name}: complete usage is stable across later output, reports and errors`, () => {
    const scanner = adapter.scanner();
    scanner.feed(wire([...adapter.partial, ...adapter.terminal]));
    const complete = scanner.result();
    expect(complete).toMatchObject(expectedFinal);
    scanner.feed(wire(adapter.late));
    expect(scanner.result()).toEqual(complete);
    expect(scanner.errored()).toBe(false);
    scanner.feed(wire([{ type: "error" }]));
    expect(scanner.result("evidenced_only")).toEqual(complete);
    expect(scanner.errored()).toBe(true);
  });

  test(`${adapter.name}: an incomplete terminal line cannot replace prior evidence`, () => {
    const scanner = adapter.scanner();
    scanner.feed(wire(adapter.partial));
    const partial = scanner.result();
    const terminal = wire(adapter.terminal).trimEnd();
    scanner.feed(terminal);
    expect(scanner.result()).toEqual(partial);
    scanner.feed("\n\n");
    expect(scanner.result()).toMatchObject(expectedFinal);
  });
}

test("Chat cumulative reports preserve the latest valid cache split without summing repeated counts", () => {
  const scanner = openaiChatScanner(ctx);
  const report = (output: number, input = 25) => ({ choices: [{ delta: {} }], usage: { ...chatUsage, prompt_tokens: input, completion_tokens: output } });
  scanner.feed(wire([report(4), { choices: [{ delta: { content: "12345678".repeat(4) } }] }]));
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { input_tokens: 13, output_tokens: 8, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } });
  scanner.feed(wire([report(6), report(9)]));
  const reported = scanner.result();
  expect(reported).toMatchObject({ evidence: "reported", usage: { input_tokens: 13, output_tokens: 9 } });
  scanner.feed(wire([report(3, 1), { choices: [{ delta: {} }], usage: { prompt_tokens: "25", completion_tokens: 99 } }]));
  expect(scanner.result()).toEqual(reported);
  scanner.feed(wire([{ choices: [{ delta: { content: "12345678" } }] }]));
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { input_tokens: 13, output_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } });
  expect(reported!.usage.output_tokens).toBe(9);
});

test("Anthropic cumulative reports remain independent of content blocks and saved snapshots", () => {
  const scanner = streamUsageScanner();
  const delta = (output: number) => ({ type: "message_delta", usage: { output_tokens: output } });
  const content = (value: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text: value } });
  scanner.feed(wire([start, content("12345678".repeat(3)), delta(9)]));
  const reported = scanner.result();
  expect(reported).toMatchObject({ evidence: "reported", usage: { output_tokens: 9 } });
  scanner.feed(wire([delta(4), content("1234567890".repeat(2))]));
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { input_tokens: 13, output_tokens: 11, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } });
  scanner.feed(wire([delta(10), ...ignored, { type: "message_stop" }]));
  expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
  expect(reported!.usage.output_tokens).toBe(9);
});

test("Anthropic message_stop without any usage delta keeps delivered output estimated", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([
    start,
    { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } },
    { type: "message_stop" },
  ]));
  expect(scanner.result()).toMatchObject({
    evidence: "estimated",
    usage: { input_tokens: 13, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
  });
});

test("Anthropic malformed start envelopes leave the scanner ready for a valid start", () => {
  const malformedMessages = [
    undefined, null, 4, {},
    { model: "claude-opus-4-8" },
    ...[undefined, null, "", " ", 4, true, {}].map((model) => ({ model, usage: anthropicUsage })),
  ];
  for (const message of malformedMessages) {
    const scanner = streamUsageScanner();
    expect(() => scanner.feed(wire([{ type: "message_start", message }]))).not.toThrow();
    expect(scanner.result("evidenced_only")).toBeNull();
    scanner.feed(wire([start]));
    expect(scanner.result()).toMatchObject({ model: "claude-opus-4-8", ...expectedFinal });
  }
});

test("Anthropic JSON-looking SSE metadata and comments cannot change billing or error state", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([start]));
  const before = scanner.result();
  const report = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 99 } };
  scanner.feed(`id:  ${JSON.stringify(report)}\n:    ${JSON.stringify({ type: "error" })}\n\n`);
  expect(scanner.result()).toEqual(before);
  expect(scanner.errored()).toBe(false);
});

test("Anthropic missing or unknown content deltas neither add output nor discard terminal usage", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([
    start,
    { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  ]));
  const before = scanner.result();
  expect(before).toMatchObject({ evidence: "reported", usage: { output_tokens: 1 } });
  for (const delta of [undefined, null, {}, { type: "future_delta", partial_json: "abcdefgh" }]) {
    expect(() => scanner.feed(wire([{ type: "content_block_delta", delta }]))).not.toThrow();
    expect(scanner.result()).toEqual(before);
  }
});

for (const stopReason of ["end_turn", "max_tokens", "tool_use", "future-stop-reason"]) {
  test(`Anthropic ${stopReason} usage is final before the separate message_stop frame`, () => {
    const scanner = streamUsageScanner();
    scanner.feed(wire([
      start,
      { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh".repeat(10) } },
      { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 10 } },
    ]));
    expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
    scanner.feed(wire([{ type: "error" }]));
    expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
    expect(scanner.errored()).toBe(true);
  });
}

test("Anthropic missing or malformed terminal information keeps the partial estimate", () => {
  for (const terminal of [
    ...[undefined, null, 42, {}, "", " "].map((stop_reason) => ({ delta: { stop_reason }, usage: { output_tokens: 10 } })),
    ...[{}, { output_tokens: "10" }, { output_tokens: 3.5 }].map((usage) => ({ delta: { stop_reason: "end_turn" }, usage })),
  ]) {
    const scanner = streamUsageScanner();
    scanner.feed(wire([
      start,
      { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh".repeat(10) } },
      { type: "message_delta", ...terminal },
    ]));
    expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { output_tokens: 20 } });
  }
});

test("Anthropic output after a terminal usage delta reopens partial estimation", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([
    start,
    { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh".repeat(10) } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
  ]));
  const terminal = scanner.result();
  expect(terminal).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
  scanner.feed(wire([{ type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } }]));
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { output_tokens: 22 } });
  expect(terminal!.usage.output_tokens).toBe(10);
});

test("Anthropic malformed usage cannot discard an already reported terminal snapshot", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([
    start,
    { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh".repeat(10) } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
  ]));
  for (const usage of [{}, { output_tokens: "11" }, { output_tokens: -1 }, { output_tokens: 12, cache_read_input_tokens: "invalid" }]) {
    scanner.feed(wire([{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage }]));
    expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
  }
  scanner.feed(wire([{ type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } }]));
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { output_tokens: 22 } });
});

test("Anthropic empty output deltas do not invalidate terminal usage", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([
    start,
    { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh".repeat(10) } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
  ]));
  for (const delta of [
    { type: "text_delta", text: "" },
    { type: "thinking_delta", thinking: "" },
    { type: "input_json_delta", partial_json: "" },
  ]) {
    scanner.feed(wire([{ type: "content_block_delta", delta }]));
    expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
  }
});

test("Anthropic usage-only restatements preserve a previously reported stop reason", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([
    start,
    { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh".repeat(10) } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
    { type: "message_delta", usage: { output_tokens: 10 } },
  ]));
  expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 10 } });
});
