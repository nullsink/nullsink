import { expect, test } from "bun:test";
import { extractUsage, streamUsageScanner } from "../src/cost/usage/anthropic";
import { extractOpenAIChatUsage, extractOpenAIResponsesUsage, openaiChatScanner, openaiResponsesScanner } from "../src/cost/usage/openai";
import type { UsageScanner } from "../src/cost/usage/types";

const feed = (scanner: UsageScanner, event: unknown) => scanner.feed(`data: ${JSON.stringify(event)}\n\n`);
const ctx = { model: "gpt-4o", inputTokens: 10 };
const start = { type: "message_start", message: { model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 0 } } };

for (const { name, delta } of [
  { name: "text", delta: { type: "text_delta", text: "abcdefgh" } },
  { name: "thinking", delta: { type: "thinking_delta", thinking: "abcdefgh" } },
  { name: "tool input", delta: { type: "input_json_delta", partial_json: "abcdefgh" } },
]) {
  test(`Anthropic includes delivered ${name} before terminal usage`, () => {
    const scanner = streamUsageScanner();
    feed(scanner, start);
    feed(scanner, { type: "content_block_delta", delta });
    feed(scanner, { type: "error" });
    expect(scanner.result("evidenced_only")).toMatchObject({
      evidence: "estimated", usage: { input_tokens: 10, output_tokens: 2 },
    });
  });
}

test("Anthropic estimates partial output, but valid final usage wins even when lower", () => {
  const scanner = streamUsageScanner();
  feed(scanner, start);
  feed(scanner, { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } });
  feed(scanner, { type: "message_delta", usage: { output_tokens: 1 } });
  const partial = scanner.result();
  expect(partial).toMatchObject({ evidence: "estimated", usage: { output_tokens: 2 } });
  feed(scanner, { type: "message_stop" });
  expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { output_tokens: 1 } });
  expect(partial!.usage.output_tokens).toBe(2);
});

test("Anthropic message_stop without a valid final delta keeps the partial estimate", () => {
  const scanner = streamUsageScanner();
  feed(scanner, start);
  feed(scanner, { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } });
  feed(scanner, { type: "message_delta", usage: {} });
  feed(scanner, { type: "message_stop" });
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { output_tokens: 2 } });
});

test("Anthropic ignores decreasing or invalid cumulative usage without losing the prior snapshot", () => {
  const scanner = streamUsageScanner();
  feed(scanner, start);
  feed(scanner, { type: "message_delta", usage: { output_tokens: 9 } });
  const before = scanner.result();
  for (const usage of [{ output_tokens: 1 }, { output_tokens: -1 }, { output_tokens: 2, cache_read_input_tokens: "bad" }]) {
    feed(scanner, { type: "message_delta", usage });
    expect(scanner.result()).toEqual(before);
  }
  feed(scanner, { type: "message_start", message: { model: "", usage: {} } });
  expect(scanner.result()).toEqual(before);
});

test("Anthropic accepts nullable cache fields in buffered and initial stream usage", () => {
  const usage = { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: null, cache_read_input_tokens: null, cache_creation: null };
  const expected = { evidence: "reported", usage: { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation_1h_input_tokens: 0 } };
  expect(extractUsage(JSON.stringify({ model: "claude-opus-4-8", usage }))).toMatchObject(expected);
  const scanner = streamUsageScanner();
  feed(scanner, { type: "message_start", message: { model: "claude-opus-4-8", usage } });
  expect(scanner.result()).toMatchObject(expected);
});

test("Anthropic nullable delta input and cache fields preserve the previous counts", () => {
  const scanner = streamUsageScanner();
  feed(scanner, { type: "message_start", message: { model: "claude-opus-4-8", usage: {
    input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 30, cache_read_input_tokens: 20,
    cache_creation: { ephemeral_1h_input_tokens: 10 },
  } } });
  feed(scanner, { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } });
  feed(scanner, { type: "message_delta", usage: { input_tokens: null, output_tokens: 7, cache_creation_input_tokens: null, cache_read_input_tokens: null, cache_creation: null } });
  feed(scanner, { type: "message_stop" });
  expect(scanner.result()).toMatchObject({ evidence: "reported", usage: {
    input_tokens: 10, output_tokens: 7, cache_creation_input_tokens: 30, cache_read_input_tokens: 20, cache_creation_1h_input_tokens: 10,
  } });
});

for (const { name, delta } of [
  { name: "legacy function arguments", delta: { function_call: { name: "not-counted", arguments: "abcdefgh" } } },
  { name: "all tool arguments", delta: { tool_calls: [{ function: { arguments: "abcd" } }, { function: { arguments: "efgh" } }] } },
  { name: "refusal", delta: { refusal: "abcdefgh" } },
]) {
  test(`Chat includes ${name} in a partial estimate`, () => {
    const scanner = openaiChatScanner(ctx);
    feed(scanner, { model: ctx.model, choices: [{ delta }] });
    feed(scanner, { type: "error" });
    expect(scanner.result("evidenced_only")).toMatchObject({
      evidence: "estimated", usage: { input_tokens: 10, output_tokens: 2 },
    });
  });
}

test("Chat does not count reasoning aliases or metadata twice", () => {
  const scanner = openaiChatScanner(ctx);
  feed(scanner, { choices: [{ delta: { reasoning: "abcd", reasoning_content: "abcd", tool_calls: [{ id: "long-id", function: { name: "long-function-name" } }] } }] });
  expect(scanner.result()!.usage.output_tokens).toBe(1);
});

test("Chat cumulative usage cannot hide later output, and final usage replaces the estimate", () => {
  const scanner = openaiChatScanner(ctx);
  feed(scanner, { choices: [{ delta: {} }], usage: { prompt_tokens: 100, completion_tokens: 0 } });
  feed(scanner, { choices: [{ delta: { content: "abcdefgh" } }] });
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { input_tokens: 100, output_tokens: 2 } });
  scanner.feed("data: [DONE]\n\n");
  expect(scanner.result()!.usage.output_tokens).toBe(2);
  feed(scanner, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 1 } });
  expect(scanner.result()).toMatchObject({ evidence: "reported", usage: { input_tokens: 100, output_tokens: 1 } });
});

for (const { name, output, final, evidence, expectedOutput } of [
  { name: "final usage", output: 1, final: true, evidence: "reported", expectedOutput: 1 },
  { name: "cumulative reported usage", output: 3, final: false, evidence: "reported", expectedOutput: 3 },
  { name: "cumulative estimated usage", output: 1, final: false, evidence: "estimated", expectedOutput: 2 },
  { name: "partial output without usage", output: undefined, final: false, evidence: "estimated", expectedOutput: 2 },
]) {
  test(`Chat ${name} keeps the resolved model instead of the requested alias`, () => {
    const scanner = openaiChatScanner(ctx);
    const resolvedModel = "gpt-4o-2024-08-06";
    feed(scanner, { model: resolvedModel, choices: [{ delta: { content: "abcdefgh" } }] });
    for (const model of ["", " ", 1, true, {}]) {
      feed(scanner, { model, choices: [{ delta: {} }] });
      expect(scanner.result()!.model).toBe(resolvedModel);
    }
    if (output !== undefined) {
      feed(scanner, { choices: final ? [] : [{ delta: {} }], usage: { prompt_tokens: 100, completion_tokens: output } });
    }
    const expected = { model: resolvedModel, evidence, usage: { input_tokens: output === undefined ? 10 : 100, output_tokens: expectedOutput } };
    expect(scanner.result()).toMatchObject(expected);
    expect(scanner.result("evidenced_only")).toMatchObject(expected);
  });
}

for (const type of [
  "response.output_text.delta", "response.function_call_arguments.delta", "response.custom_tool_call_input.delta",
  "response.refusal.delta", "response.reasoning_text.delta",
]) {
  test(`Responses includes ${type} without counting its done event twice`, () => {
    const scanner = openaiResponsesScanner(ctx);
    feed(scanner, { type, delta: "abcdefgh", obfuscation: "not output" });
    feed(scanner, { type: type.replace(/delta$/, "done"), delta: "abcdefgh", text: "abcdefgh", arguments: "abcdefgh" });
    feed(scanner, { type: "error" });
    expect(scanner.result("evidenced_only")).toMatchObject({
      evidence: "estimated", usage: { input_tokens: 10, output_tokens: 2 },
    });
  });
}

test("Responses summaries do not add a second charge alongside raw reasoning", () => {
  const scanner = openaiResponsesScanner(ctx);
  feed(scanner, { type: "response.reasoning_summary_text.delta", delta: "abcdefgh" });
  expect(scanner.result("evidenced_only")).toBeNull();
  feed(scanner, { type: "response.reasoning_text.delta", delta: "abcdefgh" });
  expect(scanner.result("evidenced_only")!.usage.output_tokens).toBe(2);
});

test("Responses does not treat a nonterminal response usage object as final", () => {
  const scanner = openaiResponsesScanner(ctx);
  feed(scanner, { type: "response.in_progress", response: { model: ctx.model, usage: { input_tokens: 100, output_tokens: 0 } } });
  feed(scanner, { type: "response.output_text.delta", delta: "abcdefgh" });
  expect(scanner.result()).toMatchObject({ evidence: "estimated", usage: { output_tokens: 2 } });
});

test("Responses partial output keeps the resolved model instead of the requested alias", () => {
  const scanner = openaiResponsesScanner(ctx);
  const resolvedModel = "gpt-4o-2024-08-06";
  feed(scanner, { type: "response.created", response: { model: resolvedModel } });
  feed(scanner, { type: "response.output_text.delta", delta: "abcdefgh" });
  for (const model of ["", " ", 1, true, {}]) {
    feed(scanner, { type: "response.in_progress", response: { model } });
    expect(scanner.result()).toMatchObject({ model: resolvedModel, evidence: "estimated", usage: { input_tokens: 10, output_tokens: 2 } });
    expect(scanner.result("evidenced_only")).toEqual(scanner.result());
  }
});

for (const type of ["response.completed", "response.incomplete", "response.failed"]) {
  test(`Responses accepts valid ${type} usage over the output estimate`, () => {
    const scanner = openaiResponsesScanner(ctx);
    feed(scanner, { type: "response.output_text.delta", delta: "abcdefgh" });
    expect(scanner.errored()).toBe(false);
    feed(scanner, { type, response: { model: ctx.model, usage: { input_tokens: 100, output_tokens: 1 } } });
    expect(scanner.result("evidenced_only")).toMatchObject({ evidence: "reported", usage: { input_tokens: 100, output_tokens: 1 } });
    expect(scanner.result()).toEqual(scanner.result("evidenced_only"));
    expect(scanner.errored()).toBe(type === "response.failed");
  });
}

const adapters = [
  {
    name: "Anthropic", model: "claude-opus-4-8", extract: extractUsage,
    scanner: streamUsageScanner, input: "input_tokens", output: "output_tokens",
    event: (model: unknown, usage: unknown) => ({ type: "message_start", message: { model, usage } }),
    badCache: [{ cache_read_input_tokens: -1 }, { cache_creation_input_tokens: "1" }, { cache_creation: { ephemeral_1h_input_tokens: null } }],
  },
  {
    name: "Chat", model: ctx.model, extract: extractOpenAIChatUsage,
    scanner: () => openaiChatScanner(ctx), input: "prompt_tokens", output: "completion_tokens",
    event: (model: unknown, usage: unknown) => ({ model, choices: [], usage }),
    badCache: [{ prompt_tokens_details: { cached_tokens: -1 } }, { prompt_tokens_details: { cache_write_tokens: "1" } }],
  },
  {
    name: "Responses", model: ctx.model, extract: extractOpenAIResponsesUsage,
    scanner: () => openaiResponsesScanner(ctx), input: "input_tokens", output: "output_tokens",
    event: (model: unknown, usage: unknown) => ({ type: "response.completed", response: { model, usage } }),
    badCache: [{ input_tokens_details: { cached_tokens: -1 } }, { input_tokens_details: { cache_write_tokens: "1" } }],
  },
];

for (const adapter of adapters) {
  const usage = { [adapter.input]: 10, [adapter.output]: 4 };
  test(`${adapter.name} buffered and streaming reject missing or invalid billing counts`, () => {
    const invalid: Record<string, unknown>[] = [{}, { [adapter.input]: 10 }, { [adapter.output]: 4 }, ...adapter.badCache.map((cache) => ({ ...usage, ...cache }))];
    for (const key of [adapter.input, adapter.output]) {
      for (const value of [-1, 0.5, "4", null, Number.MAX_SAFE_INTEGER + 1]) invalid.push({ ...usage, [key]: value });
    }
    for (const bad of invalid) {
      expect(adapter.extract(JSON.stringify({ model: adapter.model, usage: bad }))).toBeNull();
      const scanner = adapter.scanner();
      feed(scanner, adapter.event(adapter.model, bad));
      expect(scanner.result("evidenced_only")).toBeNull();
    }
  });

  test(`${adapter.name} buffered model must be a nonempty string`, () => {
    for (const model of ["", " ", 1, true, {}]) expect(adapter.extract(JSON.stringify({ model, usage }))).toBeNull();
  });

  test(`${adapter.name} accepts actual zero counts`, () => {
    const zero = { [adapter.input]: 0, [adapter.output]: 0 };
    expect(adapter.extract(JSON.stringify({ model: adapter.model, usage: zero }))).toMatchObject({ evidence: "reported", usage: { input_tokens: 0, output_tokens: 0 } });
  });

  if (adapter.name !== "Anthropic") {
    test(`${adapter.name} accepts null optional cache details as absent`, () => {
      const detailsKey = adapter.name === "Chat" ? "prompt_tokens_details" : "input_tokens_details";
      for (const details of [null, {}, { cached_tokens: null, cache_write_tokens: null }]) {
        const nullableUsage = { ...usage, [detailsKey]: details };
        const expected = { evidence: "reported", usage: { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
        expect(adapter.extract(JSON.stringify({ model: adapter.model, usage: nullableUsage }))).toMatchObject(expected);
        const scanner = adapter.scanner();
        feed(scanner, adapter.event(adapter.model, nullableUsage));
        expect(scanner.result("evidenced_only")).toMatchObject(expected);
      }
    });
  }

  test(`${adapter.name} malformed later frame cannot replace valid evidence`, () => {
    const scanner = adapter.scanner();
    feed(scanner, adapter.event(adapter.model, usage));
    const before = scanner.result();
    feed(scanner, adapter.event("", {}));
    feed(scanner, null);
    feed(scanner, 4);
    expect(scanner.result()).toEqual(before);
  });
}
