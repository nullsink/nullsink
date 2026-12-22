import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { createProxyHandler } from "../../core/src/handler";
import { apiErrorBody, deny, denyThrottled, type OwnApiErrorCode } from "../../core/src/http/errors";
import { INFERENCE_ENDPOINTS, INFERENCE_READ_ENDPOINTS, MAX_INFERENCE_BODY_BYTES } from "../../core/src/contracts/public-api";
import { byteBoundHold } from "../../core/src/hold";
import { openDb } from "../../core/src/ledger/db";
import { hashToken } from "../../core/src/ledger/hash";
import { localMeteringLedger } from "../../core/src/ledger/port";
import { makeAnthropicProvider } from "../../core/src/providers/anthropic";
import { makeOpenAIProviders } from "../../core/src/providers/openai";
import { makeTinfoilProvider } from "../../core/src/providers/tinfoil";
import priceSnapshot from "../../core/src/cost/prices.json";
import { createApiReference, selectApiExampleModels } from "../src/lib/contracts/api";

const estimateHold = async () => ({ micros: 1, inputTokens: 1, inputTokensSource: "counted" as const });
const api = createApiReference("https://nullsink.is");

function requestFromDocumentedCurl(command: string): Request {
  const lines = command.split("\n").map((line) => line.trim());
  const url = lines[0]?.split(/\s+/)[1];
  if (!url) throw new Error("documented curl is missing its URL");

  const headers = new Headers();
  for (const line of lines) {
    const match = /^-H '([^:]+):\s*(.*?)' \\$/.exec(line);
    if (match) headers.set(match[1]!, match[2]!);
  }

  const marker = "-d '";
  const bodyStart = command.indexOf(marker);
  const bodyEnd = command.lastIndexOf("'");
  if (bodyStart < 0 || bodyEnd <= bodyStart) throw new Error("documented curl is missing its JSON body");

  return new Request(url, {
    method: "POST",
    headers,
    body: command.slice(bodyStart + marker.length, bodyEnd),
  });
}

describe("Inference API documentation projection", () => {
  test("runtime providers consume the same endpoint paths shown in the docs", () => {
    const anthropic = makeAnthropicProvider({ apiKey: "upstream", baseUrl: "https://upstream.invalid", version: "2023-06-01", estimateHold });
    const openai = makeOpenAIProviders({ apiKey: "upstream", baseUrl: "https://upstream.invalid", estimateHold });
    const tinfoil = makeTinfoilProvider({ apiKey: "upstream", baseUrl: "https://upstream.invalid", estimateHold });

    expect(anthropic.upstreamPath).toBe(INFERENCE_ENDPOINTS.anthropicMessages.path);
    expect(openai.chat.upstreamPath).toBe(INFERENCE_ENDPOINTS.openAIChat.path);
    expect(openai.responses.upstreamPath).toBe(INFERENCE_ENDPOINTS.openAIResponses.path);
    expect(tinfoil.upstreamPath).toBe(INFERENCE_ENDPOINTS.openAIChat.path);
  });

  test("endpoint-specific output caps are documented exactly", () => {
    expect(INFERENCE_ENDPOINTS.anthropicMessages.outputCapFields).toEqual(["max_tokens"]);
    expect(INFERENCE_ENDPOINTS.openAIChat.outputCapFields).toEqual(["max_completion_tokens", "max_tokens"]);
    expect(INFERENCE_ENDPOINTS.openAIResponses.outputCapFields).toEqual(["max_output_tokens"]);
  });

  test("every example model exists and belongs to its declared provider", () => {
    for (const [provider, model] of Object.entries(api.examples)) {
      expect(priceSnapshot[model as keyof typeof priceSnapshot]?.provider).toBe(provider);
    }
  });

  test("API examples keep preferred models while present and follow each provider's catalog after retirement", () => {
    const providers = [
      { id: "anthropic", models: [{ id: "claude-new" }, { id: "claude-opus-4-8" }] },
      { id: "openai", models: [{ id: "gpt-new" }, { id: "gpt-5.6" }] },
      { id: "tinfoil", models: [{ id: "tinfoil-new" }, { id: "glm-5-2" }] },
    ];
    expect(selectApiExampleModels(providers)).toEqual({
      anthropic: "claude-opus-4-8", openai: "gpt-5.6", tinfoil: "glm-5-2",
    });
    expect(selectApiExampleModels(providers.map((provider) => ({ ...provider, models: provider.models.slice(0, 1) })))).toEqual({
      anthropic: "claude-new", openai: "gpt-new", tinfoil: "tinfoil-new",
    });
  });

  test("API examples require a model from every documented provider", () => {
    const providers = [
      { id: "anthropic", models: [{ id: "claude-new" }] },
      { id: "openai", models: [{ id: "gpt-new" }] },
    ];
    const expectedError = "api docs: no canonical tinfoil model is available for an example";
    expect(() => selectApiExampleModels(providers)).toThrow(expectedError);
    expect(() => selectApiExampleModels([...providers, { id: "tinfoil", models: [] }])).toThrow(expectedError);
  });

  test("rendered error examples come from the runtime envelope helper", () => {
    expect(JSON.parse(api.errors.anthropicShape)).toEqual(JSON.parse(apiErrorBody("anthropic", 400, "max_tokens_required")));
    expect(JSON.parse(api.errors.openAIShape)).toEqual(JSON.parse(apiErrorBody("openai", 400, "max_tokens_required")));
  });

  test("every generated curl request passes the real gate and reaches its documented upstream route", async () => {
    const store = openDb(":memory:");
    const balances = localMeteringLedger(store);
    const token = "0sink_YOUR_KEY";
    store.credit(hashToken(token), 1_000_000_000_000);
    const forwarded: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];

    const handler = createProxyHandler({
      anthropic: { apiKey: "anthropic-upstream", baseUrl: "https://anthropic.invalid", version: "2023-06-01", estimateHold: byteBoundHold },
      openai: { apiKey: "openai-upstream", baseUrl: "https://openai.invalid", estimateHold: byteBoundHold },
      tinfoil: { apiKey: "tinfoil-upstream", baseUrl: "https://tinfoil.invalid", estimateHold: byteBoundHold },
      upstreamTimeoutMs: 1000,
      maxMessagesBodyBytes: MAX_INFERENCE_BODY_BYTES,
      balances,
      upstreamFetch: (async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        forwarded.push({ url, body, headers: new Headers(init?.headers) });
        if (url.endsWith("/v1/messages")) {
          return Response.json({ model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 1 } });
        }
        if (url.endsWith("/v1/responses")) {
          return Response.json({ model: body.model, output: [], usage: { input_tokens: 1, output_tokens: 1 } });
        }
        return Response.json({ model: body.model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      }) as typeof fetch,
    });

    const expected = {
      anthropicMessages: { url: "https://anthropic.invalid/v1/messages", model: api.examples.anthropic },
      openAIChat: { url: "https://openai.invalid/v1/chat/completions", model: api.examples.openai },
      openAIResponses: { url: "https://openai.invalid/v1/responses", model: api.examples.openai },
    } as const;

    try {
      for (const endpoint of api.endpoints) {
        const response = await handler(requestFromDocumentedCurl(endpoint.curl));
        expect(response.status, endpoint.id).toBe(200);
        const sent = forwarded.at(-1)!;
        expect(sent.url, endpoint.id).toBe(expected[endpoint.id].url);
        expect(sent.body.model, endpoint.id).toBe(expected[endpoint.id].model);
        expect(
          [...sent.headers.values()].some((value) => value.includes(token)),
          endpoint.id,
        ).toBe(false);
      }
    } finally {
      store.db.close();
    }
  });

  test("documented stable codes use runtime-generated envelopes while provider 429/529 remain relayed statuses", async () => {
    const codes = new Set(api.errors.codes.map((error) => error.code));
    expect(codes.has("upstream_overloaded")).toBe(false);
    expect(api.errors.relayedStatuses.some((error) => error.status === "429")).toBe(true);
    expect(api.errors.relayedStatuses.some((error) => error.status.startsWith("529"))).toBe(true);

    for (const error of api.errors.codes) {
      const status = Number(error.status);
      if (error.envelope === "own") {
        const response = error.code === "rate_limited"
          ? denyThrottled(1)
          : deny(status, error.code as OwnApiErrorCode);
        expect(response.status, error.code).toBe(status);
        expect(await response.json(), error.code).toMatchObject({ error: error.code });
        continue;
      }

      const openAI = JSON.parse(apiErrorBody("openai", status, error.code)) as { error: { code: string } };
      const anthropic = JSON.parse(apiErrorBody("anthropic", status, error.code)) as { error: { message: string } };
      expect(openAI.error.code, error.code).toBe(error.code);
      expect(anthropic.error.message, error.code).toContain(error.code);
    }
  });

  test("billing copy names every materially different failure charge", () => {
    const copy = api.billing.outcomes.flat().join(" ");
    expect(copy).toContain("Buffered body breaks after 2xx");
    expect(copy).toContain("Input-only charge");
    expect(copy).toContain("Caller leaves before response headers");
    expect(copy).toContain("continues to terminal usage");
    expect(copy).toContain("Caller cancels an active stream or reaches its deadline");
    expect(copy).toContain("Shutdown drains an active stream");
    expect(copy).toContain("Clean 2xx has no parseable usage");
    expect(copy).toContain("otherwise full refund");
    expect(api.billing.outputCapPolicy).toContain("strict by default");
    expect(api.billing.states.flat().join(" ")).toContain("token-count request");
    expect(api.billing.states.flat().join(" ")).toContain("before generation starts");
  });

  test("Tinfoil restrictions include every runtime premium gate", () => {
    const tinfoil = makeTinfoilProvider({ apiKey: "upstream", baseUrl: "https://upstream.invalid", estimateHold });
    const documented = api.restrictions.find((item) => item.scope === "Tinfoil Chat")?.detail ?? "";
    for (const option of ["n", "best_of", "web_search_options", "code_execution_options"]) {
      expect(documented).toContain(option);
    }
    expect(tinfoil.premiumReject({ web_search_options: {} })).toEqual({ status: 400, error: "unsupported_option", feature: "web_search" });
    expect(tinfoil.premiumReject({ code_execution_options: {} })).toEqual({ status: 400, error: "unsupported_option", feature: "code_execution" });
  });

  test("request validation and asynchronous-generation limits are documented", () => {
    expect(api.billing.outputCapPolicy).toContain("positive integer");
    expect(api.billing.outputCapPolicy).toContain("must be equal");
    expect(api.billing.outputCapPolicy).toContain("only when the field is omitted");
    expect(api.runtimeBehavior.find((item) => item.label === "Stream flag")?.detail).toContain("JSON boolean");
    expect(api.restrictions.find((item) => item.scope === "OpenAI Responses")?.detail).toContain("background must be omitted or false");
    const codes = api.errors.codes.map((entry) => entry.code);
    expect(codes).toContain("invalid_max_tokens");
    expect(codes).toContain("invalid_stream");
  });

  test("the public edge and runtime agree on paths and the 32 MiB body cap", async () => {
    expect(MAX_INFERENCE_BODY_BYTES).toBe(32 * 1024 * 1024);
    const caddy = await readFile(new URL("../../core/deploy/Caddyfile", import.meta.url), "utf8");

    for (const endpoint of Object.values(INFERENCE_ENDPOINTS)) {
      const block = caddy.split(`handle ${endpoint.path} {`)[1]?.split("\n\t}", 1)[0];
      expect(block).toContain("max_size 32MiB");
    }
    for (const endpoint of Object.values(INFERENCE_READ_ENDPOINTS)) {
      expect(caddy).toContain(`handle ${endpoint.path}`);
    }
  });
});
