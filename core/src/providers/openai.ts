// Provider #2: OpenAI. Built only when OPENAI_API_KEY is configured (selectProviders only calls this when
// its config is given); otherwise its endpoints 404. Chat Completions and Responses share everything except
// their request/response shape (gate, body mutation, usage extraction), so a small factory (makeBase) supplies
// the common edges (auth, model ownership, org strip, the count-endpoint hold) and each endpoint passes its
// shape-specific parts. Was built inline in createHandler before the providers/ seam.
import { providerOf, isOffCardModel, extractOpenAIChatUsage, openaiChatScanner, extractOpenAIResponsesUsage, openaiResponsesScanner } from "../cost";
import type { HoldEstimator } from "../hold";
import type { PremiumFeature, PremiumRejection, Provider } from "./types";
import { readOutputCap } from "./output-cap";

// --- OpenAI Chat Completions provider pieces (the shape passed to makeBase below) ---

// Declarative reject list: request features the flat per-token rate card can't bill. Readable at a glance
// and testable by iteration; each rule → a gate error returned BEFORE forwarding, so a reject never spends.
// (Off-card MODELS — search-preview / deep-research / audio / realtime — are rejected separately, by
// ownsModel via isOffCardModel, since they're a model-id concern not a body feature. The audio rules below
// are the body-level backstop for that id gate.)
function hasUnsupportedServiceTier(body: any): boolean {
  const tier = body?.service_tier;
  return tier != null && tier !== "auto" && tier !== "default";
}

const OPENAI_CHAT_REJECTS: Array<{ reason: string; when: (body: any) => boolean; error: string; feature: PremiumFeature }> = [
  {
    reason: "non-Standard service tiers bill at rates outside the Standard card",
    when: hasUnsupportedServiceTier,
    error: "unsupported_option",
    feature: "service_tier",
  },
  {
    reason: "built-in web search carries per-call fees outside the per-token rates",
    when: (b) => b?.web_search_options != null,
    error: "unsupported_tool",
    feature: "web_search",
  },
  {
    // Any present n other than exactly 1 multiplies output cost beyond a single-completion hold. Reject
    // non-numbers too (e.g. "2") — if upstream coerced one we'd under-size the hold. (rejected in v1)
    reason: "n other than 1 multiplies output cost beyond a single-completion hold (rejected in v1)",
    when: (b) => b?.n != null && b.n !== 1,
    error: "unsupported_option",
    feature: "n",
  },
  {
    // Audio output tokens bill ~8× the text output rate and our usage mapping doesn't split them out, so
    // any non-text modality under-bills. Fail closed: anything other than absent or exactly ["text"] is
    // rejected — this also backstops the isOffCardModel id gate for a future audio-capable id without an
    // "audio" marker in it (audio output can't be requested without this field).
    reason: "non-text output modalities bill at audio rates the flat per-token card doesn't cover",
    when: (b) => b?.modalities != null && !(Array.isArray(b.modalities) && b.modalities.length === 1 && b.modalities[0] === "text"),
    error: "unsupported_option",
    feature: "modalities",
  },
  {
    reason: "the audio output config only exists to request audio output, which bills at off-card rates",
    when: (b) => b?.audio != null,
    error: "unsupported_option",
    feature: "audio_output",
  },
  {
    // Audio INPUT (input_audio content parts) bills at audio input rates (~16× text). On a text-only
    // model the upstream would 400 this anyway (full refund); rejecting here keeps it free.
    reason: "input_audio content parts bill at audio input rates the flat per-token card doesn't cover",
    when: (b) =>
      Array.isArray(b?.messages) &&
      b.messages.some(
        (m: any) => Array.isArray(m?.content) && m.content.some((p: any) => p?.type === "input_audio"),
      ),
    error: "unsupported_option",
    feature: "audio_input",
  },
];

function openaiChatPremiumReject(body: any): PremiumRejection | null {
  for (const r of OPENAI_CHAT_REJECTS) if (r.when(body)) return { status: 400, error: r.error, feature: r.feature };
  return null;
}

// OpenAI's output ceiling: max_completion_tokens (current) or the legacy max_tokens. REQUIRED here — the
// API lets you omit it (run to context), but the hold needs a sound output bound.
function openaiChatOutputCap(body: any) {
  return readOutputCap(body, ["max_completion_tokens", "max_tokens"]);
}

// Outbound mutations, both privacy- and billing-driven:
//   • store:false — disable optional OpenAI application-state storage/server-side chaining (clients resend
//     context instead). This does not control OpenAI's separate abuse-monitoring logs; upstream retention
//     remains governed by the operator account's approved data controls and OpenAI policy.
//   • service_tier:default — omitted/auto follows the operator Project setting and could silently select a
//     premium tier, while nullsink currently exposes and bills only the Standard card.
//   • stream_options.include_usage (streaming only) — OpenAI omits usage from streams unless asked, and
//     without it a streamed response carries NO usage → we'd refund in full (free usage). This makes the
//     final chunk carry exact usage; the scanner's content fallback covers a mid-stream disconnect.
function openaiChatPrepareBody(_raw: string, body: any, streaming: boolean, outputCap: number): string {
  const out: Record<string, unknown> = { ...(body ?? {}), store: false, service_tier: "default" };
  // Keep legacy-only requests compatible; equal aliases and defaults use the current field.
  if (Object.hasOwn(body, "max_tokens") && !Object.hasOwn(body, "max_completion_tokens")) {
    out.max_tokens = outputCap;
  } else {
    out.max_completion_tokens = outputCap;
    delete out.max_tokens;
  }
  if (streaming) out.stream_options = { ...(body?.stream_options ?? {}), include_usage: true };
  return JSON.stringify(out);
}

// --- OpenAI Responses provider pieces (POST /v1/responses — OpenAI's newer endpoint) ---

// Native tools need both bounded billing and partial-output accounting. Hosted shell adds container fees;
// MCP can add server-side input, and native shell command output isn't covered by our fallback scanner.
// Ordinary client-run function/custom tools remain allowed, regardless of their names.
function unsupportedResponsesToolFeature(tools: unknown): PremiumFeature | null {
  if (!Array.isArray(tools)) return null;
  for (const t of tools) {
    const type = typeof (t as any)?.type === "string" ? (t as any).type : "";
    if (type.startsWith("web_search")) return "web_search";
    if (type.startsWith("file_search")) return "file_search";
    if (type.startsWith("code_interpreter")) return "code_interpreter";
    if (type.startsWith("computer_use")) return "computer_use";
    if (type.startsWith("image_generation")) return "image_generation";
    // Hosted reads add media after the hold. Client video calls lack partial-stream accounting.
    if (type === "video_read") return "video_read";
    if (type === "mcp") return "mcp";
    if (type === "shell") return "shell";
    if (type === "local_shell") return "local_shell";
  }
  return null;
}

function hasTwelveHourBreakpoint(part: any): boolean {
  return part?.prompt_cache_breakpoint?.ttl === "12h";
}

// Responses accepts cache lifetimes on the request and on individual content parts.
// Check only those slots so client tool schemas, result text, and metadata stay opaque.
function requestsTwelveHourCache(body: any): boolean {
  if (body?.prompt_cache_options?.ttl === "12h") return true;

  const variables = body?.prompt?.variables;
  if (variables && typeof variables === "object" && !Array.isArray(variables) &&
      Object.values(variables).some(hasTwelveHourBreakpoint)) return true;

  if (!Array.isArray(body?.input)) return false;
  return body.input.some((item: any) => {
    if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      return Array.isArray(item.output) && item.output.some(hasTwelveHourBreakpoint);
    }
    return (item?.type == null || item.type === "message") &&
      Array.isArray(item?.content) && item.content.some(hasTwelveHourBreakpoint);
  });
}

function openaiResponsesPremiumReject(body: any): PremiumRejection | null {
  // Async work has no terminal usage in this POST response and no later settlement path here.
  if (Object.hasOwn(body ?? {}, "background") && body.background !== false) return { status: 400, error: "unsupported_option", feature: "background" };
  if (hasUnsupportedServiceTier(body)) return { status: 400, error: "unsupported_option", feature: "service_tier" };
  if (requestsTwelveHourCache(body)) {
    return {
      status: 400,
      error: "unsupported_option",
      feature: "prompt_cache_12h",
      message: '12-hour prompt caching is unsupported. Use "30m" or omit the ttl field in prompt_cache_options and any prompt_cache_breakpoint.',
    };
  }
  const toolFeature = unsupportedResponsesToolFeature(body?.tools);
  if (toolFeature) return { status: 400, error: "unsupported_tool", feature: toolFeature };
  // These input items introduce callable tools too. Inspect their declared tools only, not arbitrary
  // message content, function results, or tool parameter schemas.
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.type !== "tool_search_output" && item?.type !== "additional_tools") continue;
      const feature = unsupportedResponsesToolFeature(item.tools);
      if (feature) return { status: 400, error: "unsupported_tool", feature };
    }
  }
  // Audio INPUT parts bill at off-card rates — same body-level backstop as the chat audio rules (id gate
  // is primary).
  if (
    Array.isArray(body?.input) &&
    body.input.some(
      (item: any) => Array.isArray(item?.content) && item.content.some((p: any) => p?.type === "input_audio"),
    )
  )
    return { status: 400, error: "unsupported_option", feature: "audio_input" };
  return null; // no n param on Responses (removed by OpenAI)
}

// Responses output ceiling: max_output_tokens. REQUIRED (the API allows omitting it) so the hold has a bound.
function openaiResponsesOutputCap(body: any) {
  return readOutputCap(body, ["max_output_tokens"]);
}

// store:false for privacy and service_tier:default for Standard-card billing (as with chat). NO
// include_usage needed — Responses streams usage by default in its terminal event.
function openaiResponsesPrepareBody(_raw: string, body: any, _streaming: boolean, outputCap: number): string {
  const out: Record<string, unknown> = { ...(body ?? {}), store: false, service_tier: "default" };
  out.max_output_tokens = outputCap;
  return JSON.stringify(out);
}

export type OpenAIConfig = { apiKey: string; baseUrl: string; estimateHold: HoldEstimator };

// The common edges shared by both OpenAI endpoints; each passes its shape-specific parts via `shape`.
function makeBase(
  cfg: OpenAIConfig,
  shape: Pick<Provider, "upstreamPath" | "premiumReject" | "outputCap" | "prepareBody" | "extractUsage" | "makeScanner">,
): Provider {
  return {
    id: "openai",
    baseUrl: cfg.baseUrl,
    estimateHold: cfg.estimateHold,
    // Priced AND tagged openai AND not off-card. The off-card check is load-bearing, not redundant with
    // the price-table curation: findModel matches by prefix, so an excluded id (o3-deep-research,
    // gpt-4o-audio-preview) would re-admit as its priced base (`o3`/`gpt-4o`) and under-bill. So claude-*
    // (wrong provider), *-search-preview (fee-bearing) and *-audio-preview (audio rates) all →
    // unsupported_model before forwarding.
    ownsModel: (model) => providerOf(model) === "openai" && !isOffCardModel(model),
    extraStrip: new Set(["openai-organization", "openai-project"]), // don't let the client pin/leak our org
    injectAuth: (headers) => headers.set("authorization", `Bearer ${cfg.apiKey}`),
    ...shape,
  };
}

// Build both OpenAI providers from one config. selectProviders (providers/index.ts) calls this only when
// OPENAI_API_KEY is set, so the two endpoints 404 when OpenAI is disabled — unchanged behavior.
export function makeOpenAIProviders(cfg: OpenAIConfig): { chat: Provider; responses: Provider } {
  const chat = makeBase(cfg, {
    upstreamPath: "/v1/chat/completions",
    premiumReject: openaiChatPremiumReject,
    outputCap: openaiChatOutputCap,
    prepareBody: openaiChatPrepareBody,
    extractUsage: extractOpenAIChatUsage,
    makeScanner: (ctx) => openaiChatScanner(ctx),
  });
  const responses = makeBase(cfg, {
    upstreamPath: "/v1/responses",
    premiumReject: openaiResponsesPremiumReject,
    outputCap: openaiResponsesOutputCap,
    prepareBody: openaiResponsesPrepareBody,
    extractUsage: extractOpenAIResponsesUsage,
    makeScanner: (ctx) => openaiResponsesScanner(ctx),
  });
  return { chat, responses };
}
