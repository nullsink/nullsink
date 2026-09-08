import { expect, test } from "bun:test";
import { extractUsage, streamUsageScanner } from "../src/cost/usage/anthropic";

const message = (over: object = {}) => ({
  type: "message", role: "assistant", model: "claude-fable-5-1", content: [], stop_reason: "refusal",
  usage: { input_tokens: 156, output_tokens: 0, cache_read_input_tokens: 20,
    cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 10 } },
  ...over,
});
const start = (over: object = {}) => ({ type: "message_start", message: message({ stop_reason: null, ...over }) });
const final = (over: object = {}) => ({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 0 }, ...over });
const wire = (events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");

test("buffered upfront refusal keeps informational usage and explicitly marks it unbilled", () => {
  expect(extractUsage(JSON.stringify(message()))).toEqual({
    model: "claude-fable-5-1", evidence: "reported", unbilled: "upfront_refusal",
    usage: { input_tokens: 156, output_tokens: 0, cache_read_input_tokens: 20,
      cache_creation_input_tokens: 30, cache_creation_1h_input_tokens: 10 },
  });
});

for (const [name, over] of [
  ["ordinary empty response", { stop_reason: "end_turn" }],
  ["output limit", { stop_reason: "max_tokens" }],
  ["pause turn", { stop_reason: "pause_turn" }],
  ["context limit", { stop_reason: "model_context_window_exceeded" }],
  ["missing stop reason", { stop_reason: undefined }],
  ["missing content", { content: undefined }],
  ["null content", { content: null }],
  ["malformed content", { content: {} }],
  ["not a message", { type: "error" }],
  ["not an assistant", { role: "user" }],
  ["empty text block is still a block", { content: [{ type: "text", text: "" }] }],
  ["redacted thinking", { content: [{ type: "redacted_thinking", data: "synthetic" }] }],
  ["tool block", { content: [{ type: "tool_use", id: "synthetic", name: "lookup", input: {} }] }],
  ["reported hidden output", { usage: { input_tokens: 156, output_tokens: 7 } }],
  ["contradictory thinking usage", { usage: { input_tokens: 156, output_tokens: 0, output_tokens_details: { thinking_tokens: 7 } } }],
  ["separate iteration", { usage: { input_tokens: 156, output_tokens: 0, iterations: [{ output_tokens: 5 }] } }],
  ["server work", { usage: { input_tokens: 156, output_tokens: 0, server_tool_use: { web_search_requests: 1 } } }],
] as const) {
  test(`buffered ${name} does not gain an upfront-refusal exemption`, () => {
    const metered = extractUsage(JSON.stringify(message(over)));
    expect(metered?.usage.input_tokens).toBe(156);
    expect(metered?.unbilled).toBeUndefined();
  });
}

test("missing or malformed refusal usage is not manufactured into free reported evidence", () => {
  for (const usage of [null, {}, { input_tokens: 156 }, { input_tokens: 156, output_tokens: -1 },
    { input_tokens: 156, output_tokens: "0" }, { input_tokens: 156, output_tokens: 0, cache_creation_input_tokens: -1 }]) {
    expect(extractUsage(JSON.stringify(message({ usage })))).toBeNull();
  }
});

test("streamed upfront refusal survives every chunk split and both result modes", () => {
  const input = wire([start(), final(), { type: "message_stop" }]);
  const expected = extractUsage(JSON.stringify(message()));
  for (let split = 0; split <= input.length; split++) {
    const scanner = streamUsageScanner();
    scanner.feed(input.slice(0, split));
    scanner.feed(input.slice(split));
    expect(scanner.result()).toEqual(expected);
    expect(scanner.result("evidenced_only")).toEqual(expected);
  }
});

test("a late error preserves completed refusal evidence across every chunk split", () => {
  const input = wire([start(), final(), { type: "message_stop" }, { type: "error" }]);
  const expected = extractUsage(JSON.stringify(message()));
  for (let split = 0; split <= input.length; split++) {
    const scanner = streamUsageScanner();
    scanner.feed(input.slice(0, split));
    scanner.feed(input.slice(split));
    expect(scanner.errored()).toBe(true);
    expect(scanner.result()).toEqual(expected);
    expect(scanner.result("evidenced_only")).toEqual(expected);
  }
});

test("refusal is unbilled at the final delta but not at the initial zero-output snapshot", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([start()]));
  expect(scanner.result()?.unbilled).toBeUndefined();
  scanner.feed(wire([final()]));
  expect(scanner.result()?.unbilled).toBe("upfront_refusal");
  scanner.feed(wire([{ type: "message_stop" }]));
  expect(scanner.result()?.unbilled).toBe("upfront_refusal");
});

test("malformed forwarded data cannot establish absence of output", () => {
  const scanner = streamUsageScanner();
  scanner.feed(wire([start()]));
  scanner.feed('data: {"type":"content_block_delta","delta":\n\n');
  scanner.feed(wire([final(), { type: "message_stop" }]));
  expect(scanner.result()?.usage.input_tokens).toBe(156);
  expect(scanner.result()?.unbilled).toBeUndefined();
});

for (const event of [
  { type: "content_block_start", content_block: { type: "text", text: "" } },
  { type: "content_block_start", content_block: { type: "redacted_thinking", data: "synthetic" } },
  { type: "content_block_start", content_block: { type: "tool_use", id: "synthetic" } },
  { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "synthetic" } },
  { type: "content_block_delta", delta: { type: "signature_delta", signature: "synthetic" } },
  { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{}" } },
  { type: "content_block_delta", delta: { type: "citations_delta", citation: {} } },
  { type: "content_block_unknown" },
  { type: "content_block_stop" },
]) {
  test(`stream content ${event.type}/${JSON.stringify(event)} prevents the exemption regardless of arrival order`, () => {
    for (const events of [[event, start(), final()], [start(), event, final()], [start(), final(), event]]) {
      const scanner = streamUsageScanner();
      scanner.feed(wire(events));
      expect(scanner.result()?.unbilled).toBeUndefined();
    }
  });
}

for (const [name, events] of [
  ["non-array initial content", [start({ content: {} }), final()]],
  ["missing initial content", [start({ content: undefined }), final()]],
  ["duplicate start", [start(), start(), final()]],
  ["malformed terminal usage", [start(), final({ usage: { output_tokens: "0" } })]],
  ["terminal usage missing", [start(), final({ usage: undefined })]],
  ["refusal only in stop details", [start(), final({ delta: { stop_details: { type: "refusal" } } })]],
  ["error before refusal", [start(), { type: "error" }, final()]],
  ["error after refusal before message_stop", [start(), final(), { type: "error" }]],
  ["message_stop after an error", [start(), final(), { type: "error" }, { type: "message_stop" }]],
  ["positive initial output", [start({ usage: { input_tokens: 156, output_tokens: 1 } }), final()]],
  ["positive intermediate output", [start(), { type: "message_delta", usage: { output_tokens: 4 } }, final()]],
  ["earlier server work", [start({ usage: { input_tokens: 156, output_tokens: 0, server_tool_use: { web_fetch_requests: 1 } } }), final()]],
  ["terminal separate iteration", [start(), final({ usage: { output_tokens: 0, iterations: [{ output_tokens: 5 }] } })]],
] as const) {
  test(`stream ${name} does not prove an upfront refusal`, () => {
    const scanner = streamUsageScanner();
    scanner.feed(wire([...events]));
    expect(scanner.result()?.unbilled).toBeUndefined();
  });
}
