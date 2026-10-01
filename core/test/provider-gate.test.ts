// Provider gate tests for surviving mutants in the outputCap boundary and the server-tool denylists (the
// existing gate tests cover some reject reasons but skip these specific fee-bearing tools and the m>0 edge).
// (Gaps surfaced by mutation testing.)
import { test, expect } from "bun:test";
import { makeAnthropicProvider } from "../src/providers/anthropic";
import { makeOpenAIProviders } from "../src/providers/openai";
import { makeTinfoilProvider } from "../src/providers/tinfoil";
import type { HoldEstimator } from "../src/hold";

const estimateHold = (() => ({ micros: 0, inputTokens: 0 })) as unknown as HoldEstimator;
const anthropic = makeAnthropicProvider({ apiKey: "k", baseUrl: "https://up", version: "2023-06-01", estimateHold });
const { chat, responses } = makeOpenAIProviders({ apiKey: "k", baseUrl: "https://up", estimateHold });
const tinfoil = makeTinfoilProvider({ apiKey: "k", baseUrl: "https://up", estimateHold });

test("outputCap distinguishes an invalid zero cap from omission", () => {
  expect(anthropic.outputCap({ max_tokens: 0 })).toEqual({ kind: "invalid" });
  expect(anthropic.outputCap({ max_tokens: 5 })).toEqual({ kind: "valid", value: 5 });
  expect(chat.outputCap({ max_completion_tokens: 0 })).toEqual({ kind: "invalid" });
  expect(chat.outputCap({ max_tokens: 0 })).toEqual({ kind: "invalid" });
  expect(responses.outputCap({ max_output_tokens: 0 })).toEqual({ kind: "invalid" });
  expect(responses.outputCap({ max_output_tokens: 5 })).toEqual({ kind: "valid", value: 5 });
});

test("openai chat outputCap accepts equal aliases and rejects conflicting ones", () => {
  expect(chat.outputCap({ max_completion_tokens: 5, max_tokens: 9 })).toEqual({ kind: "invalid" });
  expect(chat.outputCap({ max_completion_tokens: 5, max_tokens: 5 })).toEqual({ kind: "valid", value: 5 });
  expect(chat.outputCap({ max_tokens: 7 })).toEqual({ kind: "valid", value: 7 });
});

// outputCap / premiumReject must tolerate a null body and a malformed tools array (the gate runs on
// upstream-adjacent parsed input) — pins the `body?.`/`t?.type` optional-chaining + the non-string type coercion.
test("the gate functions don't crash on a null body or malformed tool entries", () => {
  expect(anthropic.outputCap(null)).toEqual({ kind: "missing" });
  expect(chat.outputCap(null)).toEqual({ kind: "missing" });
  expect(responses.outputCap(null)).toEqual({ kind: "missing" });
  expect(anthropic.premiumReject({ tools: [null, { type: 123 }] })).toBeNull(); // non-server / non-string types → not rejected, no throw
  expect(responses.premiumReject({ tools: [null, { type: 123 }] })).toBeNull();
});

// providers/anthropic.ts:35 — the server-tool denylist is `web_search || code_execution`; the code_execution
// clause is untested (existing gate test only sends web_search), so dropping it forwards a fee-bearing tool.
test("anthropic premiumReject rejects code_execution as well as web_search", () => {
  expect(anthropic.premiumReject({ tools: [{ type: "code_execution_20250825" }] })).toEqual({ status: 400, error: "unsupported_tool", feature: "code_execution" });
  expect(anthropic.premiumReject({ tools: [{ type: "web_search_20250305" }] })).toEqual({ status: 400, error: "unsupported_tool", feature: "web_search" });
  expect(anthropic.premiumReject({ tools: [{ type: "custom_user_tool" }] })).toBeNull(); // client tools are just tokens
});

test("Anthropic rejects native web fetch even with caller-supplied limits or disabled tool choice", () => {
  for (const type of ["web_fetch_20250910", "web_fetch_20260209", "web_fetch_20260309", "web_fetch_20260318"]) {
    for (const tool_choice of [undefined, { type: "auto" }, { type: "none" }]) {
      expect(anthropic.premiumReject({
        tools: [{ type, name: "web_fetch", max_uses: 1, max_content_tokens: 100, allowed_callers: ["direct"] }],
        tool_choice,
      })).toEqual({ status: 400, error: "unsupported_tool", feature: "web_fetch" });
    }
  }
  expect(anthropic.premiumReject({ tools: [{
    name: "web_fetch", input_schema: { type: "object", properties: { type: { const: "web_fetch_20260318" } } },
  }] })).toBeNull();
});

// providers/openai.ts:103-114 — the Responses built-in-tool denylist has four fee-bearing prefixes; the gate
// tests don't exercise file_search / computer_use / image_generation, so dropping any clause under-bills.
test("openai responses premiumReject rejects each fee-bearing built-in tool", () => {
  // Suffixed variants on purpose: the denylist is PREFIX-matched (startsWith), so a versioned tool id must
  // still be caught — and this kills the startsWith→endsWith mutant an exact string would leave equivalent.
  for (const [type, feature] of [
    ["web_search_preview", "web_search"], ["file_search_2025", "file_search"], ["computer_use_preview", "computer_use"],
    ["image_generation_v1", "image_generation"], ["code_interpreter_2025", "code_interpreter"],
  ] as const) {
    expect(responses.premiumReject({ tools: [{ type }] })).toEqual({ status: 400, error: "unsupported_tool", feature });
  }
  expect(responses.premiumReject({ tools: [{ type: "function" }] })).toBeNull(); // function tools are allowed
});

test("OpenAI Responses rejects native MCP and shell tools independent of environment or tool choice", () => {
  for (const tool of [
    { type: "mcp", server_label: "remote", server_url: "https://mcp.example" },
    { type: "mcp", server_label: "connector", connector_id: "connector_example" },
    { type: "shell" },
    { type: "shell", environment: { type: "container_auto" } },
    { type: "shell", environment: { type: "container_reference", container_id: "cntr_example" } },
    { type: "shell", environment: { type: "local" } },
    { type: "local_shell" },
  ] as const) {
    for (const tool_choice of [undefined, "auto", "none"]) {
      expect(responses.premiumReject({ tools: [{ type: "function", name: "allowed" }, tool], tool_choice }))
        .toEqual({ status: 400, error: "unsupported_tool", feature: tool.type });
    }
  }
});

test("Anthropic rejects native MCP configuration and toolsets without relying on a beta header", () => {
  for (const mcp_servers of [[{ type: "url", name: "remote", url: "https://mcp.example" }], {}, "remote", false, 0]) {
    expect(anthropic.premiumReject({ mcp_servers })).toEqual({ status: 400, error: "unsupported_tool", feature: "mcp" });
  }
  expect(anthropic.premiumReject({ tools: [{ type: "mcp_toolset", mcp_server_name: "remote" }] }))
    .toEqual({ status: 400, error: "unsupported_tool", feature: "mcp" });
  expect(anthropic.premiumReject({ mcp_servers: null })).toBeNull();
  expect(anthropic.premiumReject({ mcp_servers: [] })).toBeNull();
});

test("client tool names and nested schemas do not opt into native MCP or shell", () => {
  for (const name of ["shell", "local_shell", "mcp", "mcp_toolset"]) {
    const schema = { type: "object", properties: { mcp_servers: { type: "array" }, shell: { type: "string" } } };
    expect(responses.premiumReject({ tools: [{ type: "function", name, parameters: schema }, { type: "custom", name }] })).toBeNull();
    expect(anthropic.premiumReject({ tools: [{ name, input_schema: schema }] })).toBeNull();
  }
  expect(responses.premiumReject({ tools: [{ type: "namespace", name: "mcp", tools: [{ type: "function", name: "shell" }] }] })).toBeNull();
  expect(anthropic.premiumReject({ tools: [{ type: "bash_20250124", name: "bash" }, { type: "text_editor_20250728", name: "str_replace_based_edit_tool" }] })).toBeNull();
});

test("Responses input tool declarations use the same known-tool gate as top-level tools", () => {
  for (const type of ["tool_search_output", "additional_tools"]) {
    for (const [toolType, feature] of [
      ["mcp", "mcp"], ["shell", "shell"], ["local_shell", "local_shell"], ["web_search_preview", "web_search"],
      ["file_search", "file_search"], ["code_interpreter", "code_interpreter"], ["computer_use_preview", "computer_use"], ["image_generation", "image_generation"],
    ] as const) {
      expect(responses.premiumReject({ input: [{ type, tools: [{ type: toolType }] }] }))
        .toEqual({ status: 400, error: "unsupported_tool", feature });
    }
    for (const tools of [undefined, null, {}, [], [null, { type: 123 }]]) {
      expect(responses.premiumReject({ input: [{ type, tools }] })).toBeNull();
    }
  }
  expect(responses.premiumReject({ input: [null, { type: 123 }, { type: "message", tools: [{ type: "shell" }] }] })).toBeNull();
});

test("non-tool premium gates return fixed feature labels without changing their public errors", () => {
  for (const [body, feature, error] of [
    [{ service_tier: "private-tier-value" }, "service_tier", "unsupported_option"],
    [{ web_search_options: {} }, "web_search", "unsupported_tool"],
    [{ n: 2 }, "n", "unsupported_option"],
    [{ modalities: ["audio"] }, "modalities", "unsupported_option"],
    [{ audio: {} }, "audio_output", "unsupported_option"],
    [{ messages: [{ content: [{ type: "input_audio" }] }] }, "audio_input", "unsupported_option"],
  ] as const) expect(chat.premiumReject(body)).toEqual({ status: 400, error, feature });

  expect(responses.premiumReject({ background: true })).toEqual({ status: 400, error: "unsupported_option", feature: "background" });
  expect(responses.premiumReject({ service_tier: "private-tier-value" })).toEqual({ status: 400, error: "unsupported_option", feature: "service_tier" });
  expect(responses.premiumReject({ input: [{ content: [{ type: "input_audio" }] }] }))
    .toEqual({ status: 400, error: "unsupported_option", feature: "audio_input" });
  expect(anthropic.premiumReject({ inference_geo: "private-region-value" }))
    .toEqual({ status: 400, error: "unsupported_option", feature: "inference_geo" });

  for (const [body, feature] of [
    [{ n: 2 }, "n"], [{ best_of: 2 }, "best_of"], [{ web_search_options: {} }, "web_search"], [{ code_execution_options: {} }, "code_execution"],
  ] as const) expect(tinfoil.premiumReject(body)).toEqual({ status: 400, error: "unsupported_option", feature });
});

test("premium features preserve first-match priority and tool-list order", () => {
  expect(chat.premiumReject({ service_tier: "flex", web_search_options: {}, n: 2 })?.feature).toBe("service_tier");
  expect(chat.premiumReject({ web_search_options: {}, n: 2 })?.feature).toBe("web_search");
  expect(chat.premiumReject({ n: 2, modalities: ["audio"], audio: {} })?.feature).toBe("n");
  expect(chat.premiumReject({ modalities: ["audio"], audio: {}, messages: [{ content: [{ type: "input_audio" }] }] })?.feature).toBe("modalities");

  const input = [{ type: "additional_tools", role: "developer", tools: [{ type: "mcp" }] }];
  expect(responses.premiumReject({ background: true, service_tier: "flex", tools: [{ type: "shell" }] })?.feature).toBe("background");
  expect(responses.premiumReject({ service_tier: "flex", tools: [{ type: "shell" }] })?.feature).toBe("service_tier");
  expect(responses.premiumReject({ tools: [{ type: "shell" }, { type: "mcp" }], input })?.feature).toBe("shell");
  expect(responses.premiumReject({ tools: [{ type: "mcp" }, { type: "shell" }] })?.feature).toBe("mcp");
  expect(responses.premiumReject({ input: [...input, { type: "tool_search_output", tools: [{ type: "shell" }] }] })?.feature).toBe("mcp");
  expect(responses.premiumReject({ input: [{ content: [{ type: "input_audio" }] }, ...input] })?.feature).toBe("mcp");

  const mcp_servers = [{ type: "url", name: "remote", url: "https://mcp.example" }];
  expect(anthropic.premiumReject({ inference_geo: "us", mcp_servers, tools: [{ type: "code_execution_20250825" }] })?.feature).toBe("inference_geo");
  expect(anthropic.premiumReject({ mcp_servers, tools: [{ type: "code_execution_20250825" }] })?.feature).toBe("mcp");
  expect(anthropic.premiumReject({ tools: [{ type: "code_execution_20250825" }, { type: "web_search_20250305" }] })?.feature).toBe("code_execution");
  expect(anthropic.premiumReject({ tools: [{ type: "web_search_20250305" }, { type: "code_execution_20250825" }] })?.feature).toBe("web_search");

  expect(tinfoil.premiumReject({ n: 2, best_of: 2, web_search_options: {}, code_execution_options: {} })?.feature).toBe("n");
  expect(tinfoil.premiumReject({ best_of: 2, web_search_options: {}, code_execution_options: {} })?.feature).toBe("best_of");
  expect(tinfoil.premiumReject({ web_search_options: {}, code_execution_options: {} })?.feature).toBe("web_search");
});

// providers/openai.ts:164 — ownsModel must reject off-card ids that PREFIX-match a priced base (search-preview
// would re-admit at gpt-4o's base rate and under-bill the per-call search fee).
test("openai ownsModel rejects off-card *-search-preview but accepts the priced base", () => {
  expect(chat.ownsModel("gpt-4o-search-preview")).toBe(false);
  expect(chat.ownsModel("gpt-4o")).toBe(true);
  expect(chat.ownsModel("claude-opus-4-8")).toBe(false); // wrong provider
});
