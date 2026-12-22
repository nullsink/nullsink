// Shared usage types — the canonical metered shape the cost math prices, plus the streaming-scanner seam
// both providers' adapters conform to. Provider-agnostic, so the handler that drives scanners stays so too.
import type { Usage } from "../pricing";

// Provenance, not completeness: provider-reported usage may be cumulative rather than final.
export type UsageEvidence = "reported" | "estimated";
export type AnthropicSpeed = "standard" | "fast";
// Fixed billing-policy labels only: never retain upstream category strings or explanations.
export type UpfrontRefusal = {
  billing: "billed" | "free" | "unclassified";
  policyWarning?: true;
};
// Some provider-reported counters are informational, not billable. Keep that distinction explicit:
// null means missing evidence and can trigger an input-floor charge on cancellation.
export type Metered = {
  model: string;
  usage: Usage;
  evidence: UsageEvidence;
  speed?: AnthropicSpeed; // present only when Anthropic reports a recognized speed
  unbilled?: "upfront_refusal";
  upfrontRefusal?: UpfrontRefusal;
} | null;

// The streaming-meter seam: feed decoded chunks as they pass to the client, read result() at termination.
// `evidenced_only` is used for provider failures and shutdown: provider usage is always returned, but
// an OpenAI fallback exists only after visible output. This prevents a metadata-only frame from becoming a
// charge when nullsink/provider caused termination. Anthropic requires reported input usage before it
// estimates any output, so the same snapshot is usable in either mode.
export type UsageScanner = {
  feed(chunk: string): void;
  result(mode?: "evidenced_only"): Metered;
  errored(): boolean;
};

// Per-request context for OpenAI's pre-terminal fallback. `inputTokens` is already a billable count/estimate,
// never the byte-based reservation bound; output reservations deliberately do not cross this seam.
export type ScannerCtx = {
  model: string;
  inputTokens: number;
};

export function isUsageCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// The existing disconnect heuristic, shared by the provider adapters. It is not a tokenizer: only
// terminal provider usage can give an exact output count, including work absent from the visible stream.
export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}
