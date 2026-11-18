import { afterEach, expect, spyOn, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import { byteBoundHold, type HoldEstimator } from "../src/hold";
import * as metrics from "../src/metrics";
import type { PremiumFeature } from "../src/providers/types";
import { requiredPricedModel } from "./support/priced-model";

const models = { anthropic: "claude-opus-4-8", openai: "gpt-4o", tinfoil: requiredPricedModel("tinfoil") };
type ProviderId = keyof typeof models;
const messages = [{ role: "user", content: "private-prompt-marker" }];
const paths = { anthropic: "/v1/messages", chat: "/v1/chat/completions", responses: "/v1/responses", tinfoil: "/v1/chat/completions" };
type Route = keyof typeof paths;
const bodies = {
  anthropic: { model: models.anthropic, messages, max_tokens: 16 },
  chat: { model: models.openai, messages, max_completion_tokens: 16 },
  responses: { model: models.openai, input: "private-prompt-marker", max_output_tokens: 16 },
  tinfoil: { model: `tinfoil/${models.tinfoil}`, messages, max_completion_tokens: 16 },
};
afterEach(() => metrics.reset(0));

function harness(route: Route) {
  const provider: ProviderId = route === "chat" || route === "responses" ? "openai" : route;
  const calls = { estimate: 0, open: 0, settle: 0, upstream: 0 };
  const estimateHold: HoldEstimator = (input) => { calls.estimate++; return byteBoundHold(input); };
  const config = { apiKey: "private-upstream-key", baseUrl: "https://provider.example", estimateHold };
  const handler = createProxyHandler({
    anthropic: { ...config, version: "2023-06-01" }, openai: config, tinfoil: config,
    upstreamTimeoutMs: 1_000, maxMessagesBodyBytes: 1_000_000,
    balances: {
      getBalance: async () => 1_000_000_000,
      openHold: async () => { calls.open++; return true; },
      settleHold: async () => { calls.settle++; return true; },
    },
    upstreamFetch: (async () => {
      calls.upstream++;
      const usage = route === "chat" || route === "tinfoil"
        ? { prompt_tokens: 1, completion_tokens: 1 } : { input_tokens: 1, output_tokens: 1 };
      return Response.json({ model: models[provider], usage });
    }) as unknown as typeof fetch,
  });
  return {
    calls, provider,
    send: (extra: object, authenticated = true) => handler(new Request(`https://proxy.local${paths[route]}`, {
      method: "POST", headers: { "content-type": "application/json", ...(authenticated ? { authorization: "Bearer private-client-key" } : {}) },
      body: JSON.stringify({ ...bodies[route], ...extra }),
    })),
  };
}

const longBreakpoint = { mode: "explicit", ttl: "12h" };
const cachedText = { type: "input_text", text: "Shared reference", prompt_cache_breakpoint: longBreakpoint };
const twelveHourCacheRequests = [
  { prompt_cache_options: { ttl: "12h" } },
  { input: [{ role: "developer", content: [cachedText] }] },
  {
    prompt_cache_options: { mode: "explicit", ttl: "30m" },
    input: [
      { role: "developer", content: "Shared instructions" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "First part" }, cachedText] },
    ],
  },
  { input: [{ type: "function_call_output", call_id: "call_1", output: [cachedText] }] },
  { input: [{ type: "custom_tool_call_output", call_id: "call_2", output: [
    { type: "input_image", detail: "auto", file_id: "file_image", prompt_cache_breakpoint: longBreakpoint },
  ] }] },
  { prompt: { id: "pmpt_1", variables: {
    document: { type: "input_file", file_id: "file_doc", prompt_cache_breakpoint: longBreakpoint },
  } } },
];

const cases: Array<{ route: Route; feature: PremiumFeature; body: object; error: string }> = [
  { route: "anthropic", feature: "inference_geo", body: { inference_geo: "eu" }, error: "unsupported_option" },
  { route: "anthropic", feature: "speed", body: { speed: "fast" }, error: "unsupported_option" },
  { route: "anthropic", feature: "speed", body: { model: "claude-fable-5-2", speed: "turbo" }, error: "unsupported_option" },
  { route: "anthropic", feature: "web_search", body: { tools: [{ type: "web_search_20250305" }] }, error: "unsupported_tool" },
  { route: "anthropic", feature: "web_fetch", body: { tools: [{ type: "web_fetch_20260318" }] }, error: "unsupported_tool" },
  { route: "anthropic", feature: "code_execution", body: { tools: [{ type: "code_execution_20250825" }] }, error: "unsupported_tool" },
  { route: "anthropic", feature: "mcp", body: { mcp_servers: [{ name: "private-server-name", url: "https://private.example" }] }, error: "unsupported_tool" },
  { route: "anthropic", feature: "mcp", body: { tools: [{ type: "mcp_toolset", mcp_server_name: "private-server-name" }] }, error: "unsupported_tool" },
  { route: "chat", feature: "service_tier", body: { service_tier: "priority" }, error: "unsupported_option" },
  { route: "chat", feature: "web_search", body: { web_search_options: {} }, error: "unsupported_tool" },
  { route: "chat", feature: "n", body: { n: 2 }, error: "unsupported_option" },
  { route: "chat", feature: "modalities", body: { modalities: ["private-modality-value"] }, error: "unsupported_option" },
  { route: "chat", feature: "audio_output", body: { audio: { voice: "private-voice" } }, error: "unsupported_option" },
  { route: "chat", feature: "audio_input", body: { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "private-audio-data" } }] }] }, error: "unsupported_option" },
  { route: "responses", feature: "background", body: { background: true }, error: "unsupported_option" },
  { route: "responses", feature: "service_tier", body: { service_tier: "private-tier-value" }, error: "unsupported_option" },
  ...twelveHourCacheRequests.map((body) => ({
    route: "responses" as const, feature: "prompt_cache_12h" as const,
    body: { ...body, model: "gpt-5.6" }, error: "unsupported_option",
  })),
  ...["web_search", "file_search", "code_interpreter", "computer_use", "image_generation"].map((feature) => ({
    route: "responses" as const, feature: feature as PremiumFeature,
    body: { tools: [{ type: `${feature}_private-version`, name: "private-tool-name" }] }, error: "unsupported_tool",
  })),
  ...["mcp", "shell", "local_shell"].map((feature) => ({
    route: "responses" as const, feature: feature as PremiumFeature,
    body: { tools: [{ type: feature, server_url: "https://private.example", name: "private-tool-name" }] }, error: "unsupported_tool",
  })),
  { route: "responses", feature: "audio_input", body: { input: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "private-audio-data" } }] }] }, error: "unsupported_option" },
  { route: "responses", feature: "mcp", body: { input: [{ type: "tool_search_output", tools: [{ type: "mcp" }] }] }, error: "unsupported_tool" },
  { route: "responses", feature: "shell", body: { input: [{ type: "additional_tools", role: "developer", tools: [{ type: "shell" }] }] }, error: "unsupported_tool" },
  { route: "tinfoil", feature: "n", body: { n: 2 }, error: "unsupported_option" },
  { route: "tinfoil", feature: "best_of", body: { best_of: 2 }, error: "unsupported_option" },
  { route: "tinfoil", feature: "web_search", body: { web_search_options: {} }, error: "unsupported_option" },
  { route: "tinfoil", feature: "code_execution", body: { code_execution_options: {} }, error: "unsupported_option" },
];

for (const [index, scenario] of cases.entries()) {
  test(`${scenario.route} ${scenario.feature} (${index}): records the fixed reason without changing the rejection`, async () => {
    for (const stream of [false, true]) {
      metrics.reset(0);
      const h = harness(scenario.route);
      const response = await h.send({ ...scenario.body, stream });
      expect(response.status).toBe(400);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(await response.json()).toEqual(h.provider === "anthropic"
        ? { type: "error", error: { type: "invalid_request_error", message: scenario.error } }
        : { error: { message: scenario.error, type: "invalid_request_error", code: scenario.error } });
      expect(h.calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
      const snapshot = metrics.snapshot();
      expect(snapshot.gate).toEqual({ auth: 0, request: 0, model: 0, premium: 1, funds: 0 });
      expect(snapshot.premium).toEqual({ [scenario.feature]: 1 });
      expect(snapshot.requests).toBe(0);
      expect(metrics.formatMetricsLine(snapshot, 60_000)).toEqual({
        level: "info", line: `gate:premium=1 premium:${scenario.feature}=1 (last 1m)`,
      });
    }
  });
}

test("earlier authentication/model gates do not count features from requests they did not admit", async () => {
  for (const authenticated of [false, true]) {
    metrics.reset(0);
    const h = harness("responses");
    const response = await h.send({ model: "unknown-model", tools: [{ type: "mcp" }] }, authenticated);
    expect(response.status).toBe(authenticated ? 400 : 401);
    expect(metrics.snapshot().premium).toEqual({});
    expect(metrics.snapshot().gate.premium).toBe(0);
    expect(h.calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
  }
});

test("ordinary client tools and accepted defaults add no premium counts on any route", async () => {
  for (const route of Object.keys(paths) as Route[]) {
    metrics.reset(0);
    const h = harness(route);
    const tool = route === "anthropic" ? { name: "mcp", input_schema: { type: "object" } }
      : route === "responses" ? { type: "function", name: "shell", parameters: { type: "object" } }
      : { type: "function", function: { name: "shell", parameters: { type: "object" } } };
    const speed = route === "anthropic" ? { speed: "standard" } : {};
    expect((await h.send({ tools: [tool], n: 1, best_of: 1, background: false, service_tier: "default", modalities: ["text"], mcp_servers: [], ...speed })).status).toBe(200);
    expect(metrics.snapshot().premium).toEqual({});
    expect(metrics.snapshot().gate.premium).toBe(0);
    expect(h.calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
  }
});

test("Responses admits standard cache lifetimes and treats client data as opaque", async () => {
  const quoted = JSON.stringify(cachedText);
  for (const ttl of [undefined, "30m"]) {
    const h = harness("responses");
    const response = await h.send({
      model: "gpt-5.6",
      prompt_cache_options: { mode: "explicit", ttl },
      input: [
        { role: "user", content: [{ type: "input_text", text: quoted, prompt_cache_breakpoint: { mode: "explicit", ttl } }] },
        { type: "function_call_output", call_id: "call_1", output: quoted },
        { type: "custom_tool_call_output", call_id: "call_2", output: quoted },
      ],
      prompt: { id: "pmpt_1", variables: { example: quoted } },
      metadata: { example: quoted },
      tools: [{ type: "function", name: "example", parameters: { type: "object", const: cachedText } }],
    });
    expect(response.status).toBe(200);
    expect(h.calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
    expect(metrics.snapshot().premium).toEqual({});
  }
});

test("premium rejection emits no per-request logs or raw request fields", async () => {
  metrics.reset(0);
  const spies = [spyOn(console, "log"), spyOn(console, "info"), spyOn(console, "warn"), spyOn(console, "error")];
  try {
    const h = harness("responses");
    await h.send({ tools: [{ type: "web_search_private-version", name: "private-tool-name", server_url: "https://private.example" }] });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    const line = metrics.formatMetricsLine(metrics.snapshot(), 60_000)!;
    expect(line).toEqual({ level: "info", line: "gate:premium=1 premium:web_search=1 (last 1m)" });
    expect(JSON.stringify(metrics.snapshot())).not.toContain("private-");
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
