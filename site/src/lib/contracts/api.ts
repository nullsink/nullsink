import {
  INFERENCE_ENDPOINTS,
  INFERENCE_READ_ENDPOINTS,
  MAX_INFERENCE_BODY_BYTES,
  type InferenceEndpointId,
} from "../../../../core/src/contracts/public-api";
import { INFERENCE_BILLING_OUTCOME_HEADER } from "../../../../core/src/http/headers";
import { apiErrorBody } from "../../../../core/src/http/errors";
import { modelProviders } from "../models/catalog";

type ProviderId = "anthropic" | "openai" | "tinfoil";

const preferredExampleModels: Record<ProviderId, string> = {
  anthropic: "claude-opus-4-8",
  openai: "gpt-5.6",
  tinfoil: "glm-5-2",
};

export function selectApiExampleModels(
  providers: readonly { id: string; models: readonly { id: string }[] }[],
): Record<ProviderId, string> {
  const examples = {} as Record<ProviderId, string>;
  for (const providerId of Object.keys(preferredExampleModels) as ProviderId[]) {
    const models = providers.find((provider) => provider.id === providerId)?.models;
    // Preserve familiar examples while available, then follow the canonical catalog when retired.
    const model = models?.find((candidate) => candidate.id === preferredExampleModels[providerId]) ?? models?.[0];
    if (!model) throw new Error(`api docs: no canonical ${providerId} model is available for an example`);
    examples[providerId] = model.id;
  }
  return examples;
}

const exampleModels = selectApiExampleModels(modelProviders);

const endpointCopy: Record<InferenceEndpointId, { label: string; summary: string; sdkBasePath: string }> = {
  anthropicMessages: {
    label: "Anthropic Messages",
    summary: "Claude using the Messages request and response format.",
    sdkBasePath: "/",
  },
  openAIChat: {
    label: "OpenAI Chat Completions",
    summary: "OpenAI and Tinfoil models using the Chat Completions format.",
    sdkBasePath: "/v1",
  },
  openAIResponses: {
    label: "OpenAI Responses",
    summary: "OpenAI models using the Responses request and response format.",
    sdkBasePath: "/v1",
  },
};

const providerLabels: Record<ProviderId, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  tinfoil: "Tinfoil",
};

function sdkAuthHeader(convention: "api-key" | "bearer"): string {
  return convention === "api-key" ? "x-api-key: 0sink_YOUR_KEY" : "Authorization: Bearer 0sink_YOUR_KEY";
}

function prettyError(provider: "anthropic" | "openai", status: number, code: string): string {
  return JSON.stringify(JSON.parse(apiErrorBody(provider, status, code)), null, 2);
}

function curlFor(id: InferenceEndpointId, origin: string): string {
  const endpoint = INFERENCE_ENDPOINTS[id];
  const headers = [`-H '${sdkAuthHeader(endpoint.sdkAuthConvention)}'`, `-H 'content-type: application/json'`];
  if (id === "anthropicMessages") headers.push(`-H 'anthropic-version: 2023-06-01'`);

  const body = id === "anthropicMessages"
    ? { model: exampleModels.anthropic, max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }
    : id === "openAIChat"
      ? { model: exampleModels.openai, max_completion_tokens: 1024, messages: [{ role: "user", content: "hello" }] }
      : { model: exampleModels.openai, max_output_tokens: 1024, input: "hello" };

  return [
    `curl ${origin}${endpoint.path} \\`,
    ...headers.map((header) => `  ${header} \\`),
    `  -d '${JSON.stringify(body, null, 2)}'`,
  ].join("\n");
}

function formatBytes(bytes: number): string {
  return `${bytes / 1024 / 1024} MiB`;
}

export function createApiReference(origin: string) {
  const normalizedOrigin = origin.replace(/\/$/, "");
  const endpoints = (Object.keys(INFERENCE_ENDPOINTS) as InferenceEndpointId[]).map((id) => {
    const endpoint = INFERENCE_ENDPOINTS[id];
    return {
      id,
      ...endpoint,
      ...endpointCopy[id],
      sdkBaseUrl: `${normalizedOrigin}${endpointCopy[id].sdkBasePath === "/" ? "" : endpointCopy[id].sdkBasePath}`,
      providersLabel: endpoint.providers.map((provider) => providerLabels[provider as ProviderId]).join(" + "),
      sdkAuthHeader: sdkAuthHeader(endpoint.sdkAuthConvention),
      curl: curlFor(id, normalizedOrigin),
    };
  });

  return {
    origin: normalizedOrigin,
    endpoints,
    reads: INFERENCE_READ_ENDPOINTS,
    maxBodyLabel: formatBytes(MAX_INFERENCE_BODY_BYTES),
    examples: exampleModels,
    compatibility: [
      { provider: "Anthropic", modelOwner: "anthropic", messages: "Yes", chat: "No", responses: "No" },
      { provider: "OpenAI", modelOwner: "openai", messages: "No", chat: "Yes", responses: "Yes" },
      { provider: "Tinfoil", modelOwner: "tinfoil", messages: "No", chat: "Yes", responses: "No" },
    ],
    runtimeBehavior: [
      { label: "Provider credentials", detail: "nullsink checks your API key and never forwards it to the provider. Requests use nullsink’s own provider credentials." },
      { label: "OpenAI retention flag", detail: "Chat Completions and Responses are forwarded with store: false." },
      { label: "Streaming usage", detail: "Chat Completions streams include usage information so nullsink can calculate the charge when the stream finishes." },
      { label: "Stream flag", detail: "When present, stream must be a JSON boolean (true or false). Strings, numbers, and null are rejected." },
      { label: "Provider identity headers", detail: "OpenAI organization/project headers and Anthropic organization identifiers are stripped." },
      { label: "Anthropic betas", detail: "Reviewed beta markers may pass. Other markers, including premium betas, are stripped." },
      { label: "Anthropic fast mode", detail: 'Send "speed": "fast" on a model with fast_mode_multiplier in GET /v1/models. nullsink reserves credit at the fast rate and settles at the speed Anthropic reports, including for streamed responses. If an accepted fast request has billable usage without a reported speed, the fast rate applies.' },
    ],
    restrictions: [
      { scope: "Anthropic Messages", detail: "inference_geo and fee-bearing web-search or code-execution server tools are rejected." },
      { scope: "OpenAI Chat", detail: "Premium service tiers, web search, multiple choices, and audio input/output are rejected." },
      { scope: "OpenAI Responses", detail: "Premium service tiers, built-in hosted tools, audio input, and 12-hour prompt caching are rejected. The default 30-minute cache lifetime is supported. background must be omitted or false: asynchronous generation is unsupported. Function tools remain usable." },
      { scope: "Tinfoil Chat", detail: "n and best_of must be absent or exactly 1. web_search_options and code_execution_options are rejected as unsupported_option; function tools remain usable." },
    ],
    billing: {
      outputCapPolicy: "Send a positive integer output cap no greater than 9007199254740991 so nullsink can reserve a safe maximum. The runtime is strict by default; an operator may configure a fallback that applies only when the field is omitted. Invalid values, including null, are rejected even with a fallback. If both Chat cap fields are supplied, they must be equal; the proxy forwards one cap matching the hold.",
      states: [
        ["01", "Check", "Validate your API key, endpoint, model, request format, and output limit. A free provider token-count request may help calculate the hold."],
        ["02", "Reserve", "Set aside credit for the input and maximum output before generation starts. Each active request reserves its own hold."],
        ["03", "Generate", "Send the request with nullsink’s provider credentials and track usage."],
        ["04", "Settle", "Charge the usage supported by the response and return the unused part of the hold."],
      ],
      outcomes: [
        ["Rejected before generation", "No generation; a token-count sizing call may have run", "No charge"],
        ["Non-2xx or transport failure before 2xx", "No accepted usage evidence", "Full refund"],
        ["Buffered body breaks after 2xx", "Accepted input count or conservative input estimate", "Input-only charge; remainder refunded"],
        ["Provider stream fails", "Reported or visible work when present", "Evidenced partial charge, otherwise full refund"],
        ["Caller leaves before response headers", "The accepted request continues to terminal usage", "Normal terminal charge; remainder refunded"],
        ["Caller cancels an active stream or reaches its deadline", "Reported or visible work; input floor if neither is available", "Partial or input-only charge; remainder refunded"],
        ["Shutdown drains an active stream", "Reported or visible work when present", "Evidenced partial charge, otherwise full refund"],
        ["Clean 2xx has no parseable usage", "No billable usage evidence", "Full refund; metering anomaly recorded"],
        ["Clean completion", "Final provider usage", "Exact charge; remainder refunded"],
        ["Crash leaves a hold open", "No completed settlement", "Hold recovered and refunded on boot"],
      ],
    },
    errors: {
      billingOutcomeHeader: INFERENCE_BILLING_OUTCOME_HEADER,
      anthropicShape: prettyError("anthropic", 400, "max_tokens_required"),
      openAIShape: prettyError("openai", 400, "max_tokens_required"),
      ownShape: JSON.stringify({ error: "invalid_token" }, null, 2),
      codes: [
        { code: "unsupported_endpoint", status: "404", envelope: "own", meaning: "A wrong method reached a routed API path, or the proxy received an unrecognized path directly.", retry: "Change route", creditEffect: "No spend" },
        { code: "missing_api_key", status: "401", envelope: "native", meaning: "No usable authentication header was sent.", retry: "No", creditEffect: "No spend" },
        { code: "invalid_token", status: "401", envelope: "native", meaning: "The API key is unknown.", retry: "No", creditEffect: "No spend" },
        { code: "conflicting_credentials", status: "400", envelope: "native", meaning: "x-api-key and Authorization: Bearer contain different keys.", retry: "Send one credential, or the same key in both headers.", creditEffect: "No spend" },
        { code: "insufficient_balance", status: "402", envelope: "native", meaning: "Available credit cannot cover the upfront hold for input plus maximum output. The final charge may be lower.", retry: "Reduce maximum output tokens or add credit, then retry. If other requests are active, wait for their holds to settle.", creditEffect: "No spend" },
        { code: "invalid_json", status: "400", envelope: "native", meaning: "The request body is not valid JSON.", retry: "Change request", creditEffect: "No spend" },
        { code: "unsupported_model", status: "400", envelope: "native", meaning: "The model is not available on this endpoint/provider.", retry: "Change request", creditEffect: "No spend" },
        { code: "ambiguous_model", status: "400", envelope: "native", meaning: "More than one provider owns the bare ID; use provider/model.", retry: "Change request", creditEffect: "No spend" },
        { code: "max_tokens_required", status: "400", envelope: "native", meaning: "The endpoint-specific output cap was omitted and this service has no configured default.", retry: "Change request", creditEffect: "No spend" },
        { code: "invalid_stream", status: "400", envelope: "native", meaning: "The stream field was supplied with a value other than the JSON booleans true or false.", retry: "Change request", creditEffect: "No spend" },
        { code: "unsupported_option", status: "400", envelope: "native", meaning: "The request uses an unsupported option, such as premium pricing or background generation.", retry: "Change request", creditEffect: "No spend" },
        { code: "unsupported_tool", status: "400", envelope: "native", meaning: "A server-side tool with an additional fee is not supported on this endpoint.", retry: "Change request", creditEffect: "No spend" },
        { code: "payload_too_large", status: "413", envelope: "native", meaning: `The request exceeds ${formatBytes(MAX_INFERENCE_BODY_BYTES)}.`, retry: "Reduce request", creditEffect: "No spend" },
        { code: "rate_limited", status: "429", envelope: "own", meaning: "A nullsink public-read throttle is busy.", retry: "Yes, back off", creditEffect: "No hold" },
        { code: "invalid_max_tokens", status: "400", envelope: "native", meaning: "The output cap cannot be safely used to reserve credit.", retry: "Change request", creditEffect: "No spend" },
        { code: "upstream_unreachable", status: "502", envelope: "native", meaning: "The upstream connection failed, or a buffered 2xx response body broke.", retry: "Yes", creditEffect: "Full refund before 2xx; input-only charge after 2xx" },
        { code: "service_unavailable", status: "503", envelope: "native", meaning: "Cost estimation was unavailable, operator credentials or billing were masked, or the public edge could not complete the exchange with the proxy.", retry: "Use header", creditEffect: "No charge before reservation; masked provider errors refund the hold. An edge failure does not establish the billing outcome." },
        { code: "upstream_timeout", status: "504", envelope: "native", meaning: "The upstream call or buffered 2xx response body exceeded its time limit.", retry: "Yes", creditEffect: "Full refund before 2xx; input-only charge after 2xx" },
      ],
      retryPolicy: "For relayed provider errors, nullsink preserves an upstream x-should-retry value of true or false. If the header is absent or invalid, the defaults below apply. Model-not-found errors and masked operator credential or billing errors remain terminal. Retry-After is preserved on relayed responses; use it with bounded retries and backoff.",
      relayedStatuses: [
        { status: "408 / 409", meaning: "Provider request timeout or conflict", body: "Provider status, body, and code preserved", retry: "Provider hint; otherwise true", creditEffect: "Full refund" },
        { status: "429", meaning: "Provider throttle", body: "Provider status, body, and code preserved", retry: "Provider hint; otherwise true", creditEffect: "Full refund" },
        { status: "529 / non-private 5xx", meaning: "Provider overload or server response", body: "Provider status, body, and code preserved", retry: "Provider hint; otherwise true", creditEffect: "Full refund" },
        { status: "404 / model_not_found", meaning: "Provider cannot serve the requested model", body: "Provider status, body, and code preserved", retry: "false; change model", creditEffect: "Full refund" },
        { status: "Other non-private non-2xx", meaning: "Provider rejected the request", body: "Provider status, body, and code preserved", retry: "Provider hint; otherwise false", creditEffect: "Full refund" },
      ],
    },
    recipes: {
      anthropicTypeScript: `import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  apiKey: process.env.NULLSINK_API_KEY,
  baseURL: "${origin}",
});

const message = await client.messages.create({
  model: "${exampleModels.anthropic}",
  max_tokens: 1024,
  messages: [{ role: "user", content: "hello" }],
});`,
      openAITypeScript: `import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.NULLSINK_API_KEY,
  baseURL: "${origin}/v1",
});

const response = await client.responses.create({
  model: "${exampleModels.openai}",
  max_output_tokens: 1024,
  input: "hello",
});`,
      claudeCode: `export ANTHROPIC_BASE_URL=${origin}
export ANTHROPIC_AUTH_TOKEN=0sink_YOUR_KEY
export ANTHROPIC_MODEL=${exampleModels.anthropic}
claude`,
    },
  };
}
