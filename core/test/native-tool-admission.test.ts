import { expect, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import { priceUsage } from "../src/cost";
import { byteBoundHold, type HoldEstimator } from "../src/hold";
import { requiredPricedModel } from "./support/priced-model";

const ANTHROPIC = "claude-opus-4-8";
const OPENAI = "gpt-4o";
const TINFOIL = requiredPricedModel("tinfoil");
const messages = [{ role: "user", content: "Use the supplied tools." }];
const anthropicBody = { model: ANTHROPIC, messages, max_tokens: 16 };
const responsesBody = { model: OPENAI, input: "Use the supplied tools.", max_output_tokens: 16 };
const schema = { type: "object", properties: { shell: { type: "string" }, mcp_servers: { type: "array" } } };
const functionTools = ["shell", "mcp"].map((name) => ({ type: "function", function: { name, parameters: schema } }));

function harness(reply: string = "", streaming = false) {
  const calls = { estimate: 0, open: 0, settle: 0, upstream: 0 };
  const forwarded: any[] = [];
  const charged: number[] = [];
  const estimateHold: HoldEstimator = (input) => { calls.estimate++; return byteBoundHold(input); };
  const handler = createProxyHandler({
    anthropic: { apiKey: "test-key", baseUrl: "https://anthropic.example", version: "2023-06-01", estimateHold },
    openai: { apiKey: "test-key", baseUrl: "https://openai.example", estimateHold },
    tinfoil: { apiKey: "test-key", baseUrl: "https://tinfoil.example", estimateHold },
    upstreamTimeoutMs: 1_000, maxMessagesBodyBytes: 1_000_000,
    balances: {
      getBalance: async () => 1_000_000,
      openHold: async () => { calls.open++; return true; },
      settleHold: async (_id, amount) => { calls.settle++; charged.push(amount); return true; },
    },
    upstreamFetch: (async (_url, init) => {
      calls.upstream++;
      forwarded.push(JSON.parse(String(init?.body)));
      return new Response(reply, { headers: { "content-type": streaming ? "text/event-stream" : "application/json" } });
    }) as typeof fetch,
  });
  const send = (path: string, body: object, headers: Record<string, string> = {}) => handler(new Request(`https://proxy.local${path}`, {
    method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
  return { send, calls, forwarded, charged };
}

const rejected = [
  ...["server", "client"].map((execution) => ({
    name: `OpenAI native video read (${execution})`, path: "/v1/responses",
    body: { ...responsesBody, model: "gpt-6.3-astra", tools: [{ type: "video_read", execution }] },
  })),
  { name: "OpenAI hosted shell", path: "/v1/responses", body: { ...responsesBody, tools: [{ type: "shell", environment: { type: "container_auto" } }] } },
  { name: "OpenAI reused container", path: "/v1/responses", body: { ...responsesBody, tools: [{ type: "shell", environment: { type: "container_reference", container_id: "cntr_example" } }] } },
  { name: "OpenAI native local shell", path: "/v1/responses", body: { ...responsesBody, tools: [{ type: "shell", environment: { type: "local" } }] } },
  { name: "OpenAI legacy local shell", path: "/v1/responses", body: { ...responsesBody, tools: [{ type: "local_shell" }] } },
  { name: "OpenAI remote MCP", path: "/v1/responses", body: { ...responsesBody, tools: [{ type: "mcp", server_label: "remote", server_url: "https://mcp.example" }] } },
  { name: "OpenAI MCP connector", path: "/v1/responses", body: { ...responsesBody, tools: [{ type: "mcp", server_label: "connector", connector_id: "connector_example" }] } },
  { name: "Anthropic MCP server", path: "/v1/messages", body: { ...anthropicBody, mcp_servers: [{ type: "url", name: "remote", url: "https://mcp.example" }] } },
  { name: "Anthropic MCP toolset", path: "/v1/messages", body: { ...anthropicBody, tools: [{ type: "mcp_toolset", mcp_server_name: "remote" }] } },
  { name: "Anthropic native web fetch", path: "/v1/messages", body: { ...anthropicBody, tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] } },
  { name: "Anthropic web fetch with dynamic filtering", path: "/v1/messages", body: { ...anthropicBody, tools: [{ type: "web_fetch_20260318", name: "web_fetch" }] } },
];

for (const scenario of rejected) {
  for (const stream of [false, true]) {
    test(`${scenario.name} (${stream ? "streamed" : "buffered"}) is rejected before counting, holding or forwarding`, async () => {
      const { send, calls, charged } = harness();
      const response = await send(scenario.path, { ...scenario.body, stream }, { "anthropic-beta": "mcp-client-2025-11-20" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { message: "unsupported_tool" } });
      expect(calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
      expect(charged).toEqual([]);
    });
  }
}

const inputToolItems = [
  { type: "tool_search_output", execution: "client", call_id: "call_search_1", status: "completed" },
  { type: "additional_tools", role: "developer" },
];

for (const item of inputToolItems) {
  for (const tool of [
    { type: "mcp", server_label: "remote", server_url: "https://mcp.example" },
    { type: "shell", environment: { type: "container_auto" } },
    { type: "local_shell" },
    { type: "web_search_preview" },
    { type: "video_read", execution: "server" },
  ]) {
    for (const stream of [false, true]) {
      test(`OpenAI ${tool.type} in ${item.type} (${stream ? "streamed" : "buffered"}) is rejected before spending`, async () => {
        const { send, calls, charged } = harness();
        const input = [{ role: "user", content: "Use the discovered tools." }, { ...item, tools: [tool] }];
        const response = await send("/v1/responses", { ...responsesBody, input, stream });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { message: "unsupported_tool" } });
        expect(calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
        expect(charged).toEqual([]);
      });
    }
  }
}

for (const item of inputToolItems) {
  for (const stream of [false, true]) {
    test(`OpenAI client tools in ${item.type} (${stream ? "streamed" : "buffered"}) preserve input order and content`, async () => {
      const toolText = JSON.stringify({ type: "additional_tools", role: "developer", tools: [{ type: "shell" }] });
      const input = [
        { role: "user", content: [{ type: "input_text", text: toolText }] },
        { type: "function_call_output", call_id: "call_previous", output: toolText },
        { ...item, tools: [
          { type: "function", name: "mcp", parameters: schema },
          { type: "custom", name: "shell" },
        ] },
      ];
      const result = { model: OPENAI, output: [], usage: { input_tokens: 1, output_tokens: 1 } };
      const reply = stream ? `data: ${JSON.stringify({ type: "response.completed", response: result })}\n\n` : JSON.stringify(result);
      const { send, calls, forwarded, charged } = harness(reply, stream);
      const response = await send("/v1/responses", { ...responsesBody, input, stream });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(reply);
      expect(forwarded[0].input).toEqual(input);
      expect(calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
      expect(charged).toEqual([priceUsage(OPENAI, { input_tokens: 1, output_tokens: 1 })]);
    });
  }
}

for (const cacheOptions of [{ mode: "explicit" }, { mode: "explicit", ttl: "30m" }]) {
  for (const stream of [false, true]) {
    test(`Responses forwards ${cacheOptions.ttl ?? "default"} cache lifetimes and settles ${stream ? "streamed" : "buffered"} writes`, async () => {
      const model = "gpt-5.6";
      const example = { type: "input_text", text: "Reference", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } };
      const quoted = JSON.stringify(example);
      const body = {
        model, stream, max_output_tokens: 16, prompt_cache_options: cacheOptions,
        input: [
          { role: "user", content: [{ type: "input_text", text: quoted, prompt_cache_breakpoint: cacheOptions }] },
          { type: "function_call", name: "example", call_id: "call_1", arguments: "{}" },
          { type: "function_call_output", call_id: "call_1", output: quoted },
          { type: "custom_tool_call", name: "echo", call_id: "call_2", input: quoted },
          { type: "custom_tool_call_output", call_id: "call_2", output: quoted },
        ],
        prompt: { id: "pmpt_1", variables: { example: quoted } },
        metadata: { example: quoted },
        tools: [
          { type: "function", name: "example", strict: false, parameters: {
            type: "object", properties: { reference: { type: "object", default: example } },
          } },
          { type: "custom", name: "echo" },
        ],
      };
      const usage = { input_tokens: 40, output_tokens: 2, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 16 } };
      const result = { model, output: [], usage };
      const reply = stream ? `data: ${JSON.stringify({ type: "response.completed", response: result })}\n\n` : JSON.stringify(result);
      const { send, calls, forwarded, charged } = harness(reply, stream);
      const response = await send("/v1/responses", body);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(reply);
      expect(forwarded).toStrictEqual([{ ...body, store: false, service_tier: "default" }]);
      expect(calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
      expect(charged).toEqual([priceUsage(model, {
        input_tokens: 16, cache_read_input_tokens: 8, cache_creation_input_tokens: 16, output_tokens: 2,
      })]);
    });
  }
}

for (const option of ["web_search_options", "code_execution_options"]) {
  test(`Tinfoil ${option} retains its existing pre-spend rejection`, async () => {
    const { send, calls } = harness();
    const response = await send("/v1/chat/completions", { model: TINFOIL, messages, max_completion_tokens: 16, [option]: {} });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: "unsupported_option" } });
    expect(calls).toEqual({ estimate: 0, open: 0, settle: 0, upstream: 0 });
  });
}

const allowed = [
  {
    name: "Astra client function named video_read", path: "/v1/responses", model: "gpt-6.3-astra",
    body: { ...responsesBody, model: "gpt-6.3-astra", tools: [{ type: "function", name: "video_read", parameters: schema }] },
    result: { model: "gpt-6.3-astra", output: [{ type: "function_call", call_id: "call_1", name: "video_read", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
  },
  {
    name: "Anthropic client tools", path: "/v1/messages", model: ANTHROPIC,
    body: { ...anthropicBody, mcp_servers: [], tools: [
      { name: "mcp", input_schema: schema }, { name: "shell", input_schema: schema },
      { name: "web_fetch", input_schema: schema },
      { type: "bash_20250124", name: "bash" }, { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
    ] },
    result: { model: ANTHROPIC, content: [{ type: "tool_use", id: "tool_1", name: "mcp", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } },
  },
  {
    name: "OpenAI Responses client tools", path: "/v1/responses", model: OPENAI,
    body: { ...responsesBody, tools: [
      { type: "function", name: "mcp", parameters: schema }, { type: "custom", name: "shell" },
      { type: "namespace", name: "local_shell", tools: [{ type: "function", name: "shell", parameters: schema }] },
    ] },
    result: { model: OPENAI, output: [{ type: "function_call", call_id: "call_1", name: "mcp", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
  },
  ...[OPENAI, TINFOIL].map((model) => ({
    name: `${model} Chat client tools`, path: "/v1/chat/completions", model,
    body: { model, messages, max_completion_tokens: 16, tools: functionTools },
    result: { model, choices: [{ message: { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "shell", arguments: "{}" } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
  })),
];

for (const scenario of allowed) {
  for (const stream of [false, true]) {
    test(`${scenario.name} (${stream ? "streamed" : "buffered"}) passes through unchanged and settles once`, async () => {
      const events = scenario.path === "/v1/messages" ? [
        { type: "message_start", message: { model: scenario.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool_1", name: "mcp", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ] : scenario.path === "/v1/responses" ? [
        { type: "response.function_call_arguments.delta", delta: "{}" },
        { type: "response.completed", response: scenario.result },
      ] : [
        { model: scenario.model, choices: [{ delta: { tool_calls: [{ index: 0, type: "function", function: { name: "shell", arguments: "{}" } }] } }] },
        { model: scenario.model, choices: [], usage: scenario.result.usage },
      ];
      const reply = stream ? events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify(scenario.result);
      const { send, calls, forwarded, charged } = harness(reply, stream);
      const response = await send(scenario.path, { ...scenario.body, stream });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(reply);
      expect(forwarded[0].tools).toEqual(scenario.body.tools);
      expect(calls).toEqual({ estimate: 1, open: 1, settle: 1, upstream: 1 });
      expect(charged).toEqual([priceUsage(scenario.model, { input_tokens: 1, output_tokens: 1 })]);
    });
  }
}
