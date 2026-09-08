// The provider seam: everything that differs between upstream API shapes (Anthropic Messages today;
// OpenAI Chat Completions / Responses added behind the same record). The money skeleton — hold → forward
// → clamp-refund, in handleMetered (handler.ts) — is shared and provider-agnostic; only these edges are
// parameterized. Built by the per-provider factories (providers/anthropic.ts, providers/openai.ts), each
// closing over its own creds/estimator; selectProviders (providers/index.ts) assembles the active set.
import type { HoldEstimator } from "../hold";
import type { Metered, UsageScanner, ScannerCtx } from "../cost";
import type { OutputCap } from "./output-cap";

// Fixed, provider-authored labels: never include request values in aggregate feature metrics.
export type PremiumFeature =
  | "service_tier" | "web_search" | "web_fetch" | "n" | "modalities" | "audio_output" | "audio_input"
  | "background" | "file_search" | "code_interpreter" | "computer_use" | "image_generation"
  | "mcp" | "shell" | "local_shell" | "inference_geo" | "code_execution" | "best_of";

export type PremiumRejection = { status: number; error: string; feature: PremiumFeature };

export type Provider = {
  id: string;
  baseUrl: string;
  upstreamPath: string; // path appended to baseUrl; mirrors the inbound path (exact-routed)
  estimateHold: HoldEstimator; // sizes the pre-flight hold (count_tokens-style per provider; byte fallback)
  // --- gate (runs before any spend) ---
  readToken: (req: Request) => string | null; // Anthropic: x-api-key, falling back to Authorization: Bearer. OpenAI: Bearer, falling back to x-api-key.
  // Reject anything the flat rate card can't bill (premium tiers / fee-bearing tools), before forwarding.
  premiumReject: (body: any) => PremiumRejection | null;
  outputCap: (body: any) => OutputCap; // invalid explicit values must never select the configured default
  ownsModel: (model: string) => boolean; // model is priced AND belongs to this provider (cross-provider gate)
  // --- forward ---
  extraStrip?: Set<string>; // headers to strip beyond the shared STRIP set (e.g. openai-organization)
  // Given the client's raw `anthropic-beta` value (stripped by default), return the flat-rate-safe subset to
  // forward, or null to drop it. Only the Anthropic provider sets this (see safeAnthropicBeta).
  forwardBeta?: (clientBeta: string) => string | null;
  injectAuth: (headers: Headers) => void; // inject our upstream key (+ version) after stripping the client's
  // Forward the same effective output cap used to size the hold, in the provider's native field.
  prepareBody: (raw: string, body: any, streaming: boolean, outputCap: number) => string;
  // --- settle ---
  extractUsage: (text: string) => Metered; // buffered response → {model, usage}
  makeScanner: (ctx: ScannerCtx) => UsageScanner; // streaming meter (provider-shaped SSE); ctx feeds the disconnect bill
};
