import { expect, test } from "bun:test";
import { costOf } from "../src/cost/pricing";
import { extractUsage, streamUsageScanner } from "../src/cost/usage/anthropic";
import { extractOpenAIChatUsage, extractOpenAIResponsesUsage, openaiChatScanner, openaiResponsesScanner } from "../src/cost/usage/openai";
import type { UsageScanner } from "../src/cost/usage/types";

const send = (scanner: UsageScanner, event: object) => scanner.feed(`data: ${JSON.stringify(event)}\n\n`);
const context = { model: "gpt-4o", inputTokens: 999 };
const rate = { input: 2_000_000, output: 7_000_000, cache_read: 1_000_000, cache_write: 5_000_000, cache_write_1h: 9_000_000 };

const adapters = [
  {
    name: "Anthropic", model: "claude-opus-4-8", extract: extractUsage,
    input: "input_tokens", output: "output_tokens",
    usage: { input_tokens: 100, output_tokens: 8, cache_read_input_tokens: 40, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 10 } },
    counts: { input_tokens: 100, output_tokens: 8, cache_read_input_tokens: 40, cache_creation_input_tokens: 30, cache_creation_1h_input_tokens: 10 },
    micros: 486,
    fields: ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "cache_creation.ephemeral_1h_input_tokens"],
    stream(usage: object) {
      const scanner = streamUsageScanner();
      send(scanner, { type: "message_start", message: { model: this.model, usage } });
      return scanner;
    },
  },
  ...["Chat", "Responses"].map((name) => {
    const chat = name === "Chat";
    const input = chat ? "prompt_tokens" : "input_tokens";
    const output = chat ? "completion_tokens" : "output_tokens";
    const details = chat ? "prompt_tokens_details" : "input_tokens_details";
    return {
      name, model: context.model, input, output,
      extract: chat ? extractOpenAIChatUsage : extractOpenAIResponsesUsage,
      usage: { [input]: 170, [output]: 8, [details]: { cached_tokens: 40, cache_write_tokens: 30 } },
      counts: { input_tokens: 100, output_tokens: 8, cache_read_input_tokens: 40, cache_creation_input_tokens: 30 },
      micros: 446,
      fields: [input, output, `${details}.cached_tokens`, `${details}.cache_write_tokens`],
      stream(usage: object) {
        const scanner = chat ? openaiChatScanner(context) : openaiResponsesScanner(context);
        send(scanner, chat
          ? { model: context.model, choices: [], usage }
          : { type: "response.completed", response: { model: context.model, usage } });
        return scanner;
      },
    };
  }),
];

function withField(usage: object, path: string, value: unknown): object {
  const copy = structuredClone(usage) as Record<string, any>;
  const [parent, child] = path.split(".");
  if (child) copy[parent!][child] = value;
  else copy[parent!] = value;
  return copy;
}

for (const adapter of adapters) {
  test(`${adapter.name} buffered and streaming preserve every billed cache slice`, () => {
    const buffered = adapter.extract(JSON.stringify({ model: adapter.model, usage: adapter.usage }));
    const streamed = adapter.stream(adapter.usage).result("evidenced_only");
    expect(buffered).toEqual({ model: adapter.model, evidence: "reported", usage: adapter.counts });
    expect(streamed).toEqual(buffered);
    expect(costOf(rate, buffered!.usage)).toBe(adapter.micros);
  });

  for (const field of adapter.fields) {
    test(`${adapter.name} rejects malformed ${field} without converting it into free usage`, () => {
      for (const bad of [true, false, [], {}, "", "12", -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
        const usage = withField(adapter.usage, field, bad);
        expect(adapter.extract(JSON.stringify({ model: adapter.model, usage })), `${field}=${JSON.stringify(bad)}`).toBeNull();
        expect(adapter.stream(usage).result("evidenced_only")).toBeNull();
      }
    });
  }

  test(`${adapter.name} rejects malformed cache containers even with valid base counts`, () => {
    const field = adapter.name === "Anthropic" ? "cache_creation"
      : adapter.name === "Chat" ? "prompt_tokens_details" : "input_tokens_details";
    for (const bad of [[], [{}], "", "cache", true, false, 0, 1]) {
      const usage = withField(adapter.usage, field, bad);
      expect(adapter.extract(JSON.stringify({ model: adapter.model, usage })), `${field}=${JSON.stringify(bad)}`).toBeNull();
      expect(adapter.stream(usage).result("evidenced_only")).toBeNull();
    }
  });

  test(`${adapter.name} overflowing JSON numbers are rejected rather than sanitized to zero`, () => {
    for (const field of [adapter.input, adapter.output]) {
      const usage = withField(adapter.usage, field, "OVERFLOW");
      const raw = JSON.stringify({ model: adapter.model, usage }).replace('"OVERFLOW"', "1e309");
      expect(adapter.extract(raw)).toBeNull();
      const event = adapter.name === "Anthropic"
        ? { type: "message_start", message: { model: adapter.model, usage } }
        : adapter.name === "Chat"
          ? { model: adapter.model, choices: [], usage }
          : { type: "response.completed", response: { model: adapter.model, usage } };
      const scanner = adapter.name === "Anthropic" ? streamUsageScanner()
        : adapter.name === "Chat" ? openaiChatScanner(context) : openaiResponsesScanner(context);
      scanner.feed(`data: ${JSON.stringify(event).replace('"OVERFLOW"', "1e309")}\n\n`);
      expect(scanner.result("evidenced_only")).toBeNull();
    }
  });

  test(`${adapter.name} accepts the largest safe base counts without rounding them`, () => {
    const usage = { [adapter.input]: Number.MAX_SAFE_INTEGER, [adapter.output]: Number.MAX_SAFE_INTEGER };
    for (const result of [adapter.extract(JSON.stringify({ model: adapter.model, usage })), adapter.stream(usage).result("evidenced_only")]) {
      expect(result!.usage.input_tokens).toBe(Number.MAX_SAFE_INTEGER);
      expect(result!.usage.output_tokens).toBe(Number.MAX_SAFE_INTEGER);
    }
  });

  test(`${adapter.name} output detail and unrelated metadata never add a second charge`, () => {
    const usage = {
      ...adapter.usage,
      completion_tokens_details: { reasoning_tokens: 7, accepted_prediction_tokens: 4, rejected_prediction_tokens: 3 },
      output_tokens_details: { reasoning_tokens: 7 },
      total_tokens: 999_999,
      future_metadata: { tokens: 999_999 },
    };
    for (const result of [adapter.extract(JSON.stringify({ model: adapter.model, usage })), adapter.stream(usage).result("evidenced_only")]) {
      expect(result!.usage).toEqual(adapter.counts);
      expect(costOf(rate, result!.usage)).toBe(adapter.micros);
    }
  });
}

test("Chat equal cumulative output still updates the billed input and cache split", () => {
  const scanner = openaiChatScanner(context);
  send(scanner, { model: context.model, choices: [{ delta: {} }], usage: {
    prompt_tokens: 100, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 },
  } });
  const previous = scanner.result("evidenced_only");
  expect(previous).toEqual({ model: context.model, evidence: "reported", usage: {
    input_tokens: 70, output_tokens: 4, cache_read_input_tokens: 20, cache_creation_input_tokens: 10,
  } });
  expect(costOf(rate, previous!.usage)).toBe(238);

  send(scanner, { choices: [{ delta: {} }], usage: {
    prompt_tokens: 120, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 },
  } });
  const updated = scanner.result("evidenced_only");
  expect(updated).toEqual({ model: context.model, evidence: "reported", usage: {
    input_tokens: 60, output_tokens: 4, cache_read_input_tokens: 40, cache_creation_input_tokens: 20,
  } });
  expect(costOf(rate, updated!.usage)).toBe(288);
  expect(previous!.usage.input_tokens).toBe(70);
  expect(costOf(rate, previous!.usage)).toBe(238);
});

for (const adapter of adapters.filter((adapter) => adapter.name !== "Anthropic")) {
  test(`${adapter.name} inclusive cache splits conserve input, including oversized slices`, () => {
    const details = adapter.name === "Chat" ? "prompt_tokens_details" : "input_tokens_details";
    for (const [total, read, write, expected] of [
      [10, 4, 3, [3, 4, 3]],
      [10, 20, 20, [0, 10, 0]],
      [10, 4, 20, [0, 4, 6]],
      [0, 20, 20, [0, 0, 0]],
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, 7, [0, Number.MAX_SAFE_INTEGER - 1, 1]],
    ] as const) {
      const usage = { [adapter.input]: total, [adapter.output]: 0, [details]: { cached_tokens: read, cache_write_tokens: write } };
      for (const result of [adapter.extract(JSON.stringify({ model: adapter.model, usage })), adapter.stream(usage).result()]) {
        const u = result!.usage;
        expect([u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]).toEqual([...expected]);
        expect(u.input_tokens! + u.cache_read_input_tokens! + u.cache_creation_input_tokens!).toBe(total);
      }
    }
  });
}
