// Browser-safe, side-effect-free public inference contract shared by the proxy runtime and
// build-time documentation. Keep operational prose out of this leaf: it owns only stable wire facts.

export const MAX_INFERENCE_BODY_BYTES = 32 * 1024 * 1024;

export const INFERENCE_ENDPOINTS = {
  anthropicMessages: {
    method: "POST",
    path: "/v1/messages",
    protocol: "anthropic-messages",
    providers: ["anthropic"],
    authPreference: "api-key",
    outputCapFields: ["max_tokens"],
  },
  openAIChat: {
    method: "POST",
    path: "/v1/chat/completions",
    protocol: "openai-chat-completions",
    providers: ["openai", "tinfoil"],
    authPreference: "bearer",
    outputCapFields: ["max_completion_tokens", "max_tokens"],
  },
  openAIResponses: {
    method: "POST",
    path: "/v1/responses",
    protocol: "openai-responses",
    providers: ["openai"],
    authPreference: "bearer",
    outputCapFields: ["max_output_tokens"],
  },
} as const;

export const INFERENCE_READ_ENDPOINTS = {
  models: { method: "GET", path: "/v1/models", auth: "none" },
  balance: { method: "GET", path: "/balance", auth: "proxy-token" },
} as const;

export type InferenceEndpointId = keyof typeof INFERENCE_ENDPOINTS;
export type ProxyAuthPreference = "api-key" | "bearer";
