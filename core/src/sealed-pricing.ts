import { priceHoldBound, priceUsage, providerOf } from "./cost/pricing";
import prices from "./cost/prices.json";

export const SEALED_MODEL = "gpt-oss-120b";
export const SEALED_MAX_OUTPUT = 1_024;
// gpt-oss-120b v0.0.29 serves OpenAI's 131,072-token context. These bounds cover one
// tool-free generation from the operator example. Hosted tools can trigger extra calls.
// https://huggingface.co/openai/gpt-oss-120b/blob/b5c939de8f754692c1647ca79fbf85e8c1e70f8a/config.json
const CONTEXT_TOKENS = 131_072;

export function sealedHoldMicros(): number {
  if (!Object.hasOwn(prices, SEALED_MODEL) || providerOf(SEALED_MODEL) !== "tinfoil") {
    throw new Error("sealed model is missing its Tinfoil rate card");
  }
  const hold = priceHoldBound(SEALED_MODEL, CONTEXT_TOKENS, SEALED_MAX_OUTPUT);
  if (!Number.isSafeInteger(hold) || hold <= 0) throw new Error("sealed model has no valid reservation price");
  return hold;
}

const counts = ["prompt", "completion", "total"] as const;
const sidecarKeys = [...counts, "cached_prompt_tokens", "uncached_prompt_tokens", "model"] as const;
const sidecarFields: ReadonlySet<string> = new Set(sidecarKeys);
const quotedFields = ["model", ...counts, "cost_usd"] as const;
const usageKeys = [...sidecarKeys, "cost_usd", "web_search_calls", "other_cost_usd"] as const;
type GatewayReceiptPolicy = { maxOutput: number; allowCounts: boolean; duplicateTrailer?: boolean };
type UsageField = typeof usageKeys[number];
const knownFields: ReadonlySet<string> = new Set(usageKeys);
function isUsageField(name: string): name is UsageField {
  return knownFields.has(name);
}

type Charge = { micros: number; exceedsLimits: boolean };
type Rejection =
  | { reason: "missing_report" | "empty_report" | "malformed_field" | "unknown_field" | "model_mismatch"
      | "output_limit_exceeded" | "token_total_mismatch" | "counts_out_of_bounds" | "tokens_on_error" | "cache_total_mismatch" | "cost_out_of_range"
      | "cost_below_rate_card" | "cost_above_rate_card" | "invalid_rate_card_amount" }
  | { reason: "missing_field" | "empty_field" | "duplicate_field" | "invalid_count" | "expected_zero" | "invalid_amount";
      field: UsageField }
  | { reason: "multiple_reports"; shape: "identical" | "split_fields" | "distinct" };

function tokenCount(raw: string | undefined): number | undefined {
  if (!raw || !/^(0|[1-9]\d*)$/.test(raw)) return undefined;
  const count = Number(raw);
  return Number.isSafeInteger(count) ? count : undefined;
}

// The router formats USD to at most nine decimal places. Discard sub-micros exactly
// as the ledger does, without a floating-point conversion across the rounding boundary.
function reportedMicros(raw: string | undefined): number | undefined {
  if (!raw || !/^(0|[1-9]\d*)(\.\d{1,9})?$/.test(raw)) return undefined;
  const [dollars, fraction = ""] = raw.split(".");
  const micros = Number(dollars + fraction.slice(0, 6).padEnd(6, "0"));
  return Number.isSafeInteger(micros) ? micros : undefined;
}

// Never print unrecognized field names or any values from a provider report.
// https://github.com/tinfoilsh/confidential-model-router/blob/v0.0.179/manager/proxy.go#L583-L615
function parseReport(value: string, status: number, gateway?: GatewayReceiptPolicy): Charge | Rejection {
  if (!value.trim()) return { reason: "empty_report" };
  const fields = new Map<UsageField, string>();
  for (const field of value.split(",")) {
    const pair = field.trim().split("=");
    const [name, value] = pair;
    if (pair.length !== 2) return { reason: "malformed_field" };
    if (!isUsageField(name)) return { reason: "unknown_field" };
    if (!value) return { reason: "empty_field", field: name };
    if (fields.has(name)) return { reason: "duplicate_field", field: name };
    fields.set(name, value);
  }
  // The sidecar can name the model without quoting a price. Any price or fee
  // still requires the full quote, even on a successful gateway response.
  // https://github.com/tinfoilsh/inference/blob/v0.1.21/sidecar/main.go#L732-L760
  const unquoted = gateway?.allowCounts && status === 200 && [...fields.keys()].every(key => sidecarFields.has(key));
  for (const key of unquoted ? counts : quotedFields) {
    if (!fields.has(key)) return { reason: "missing_field", field: key };
  }
  if (fields.has("model") && fields.get("model") !== SEALED_MODEL) return { reason: "model_mismatch" };
  // Keep the existing two-trailer exception limited to previously supported formats.
  if (unquoted && fields.has("model") && gateway.duplicateTrailer) return { reason: "multiple_reports", shape: "identical" };
  if ((fields.get("web_search_calls") ?? "0") !== "0") return { reason: "expected_zero", field: "web_search_calls" };
  if (!/^0(?:\.0{1,9})?$/.test(fields.get("other_cost_usd") ?? "0")) return { reason: "expected_zero", field: "other_cost_usd" };

  const prompt = tokenCount(fields.get("prompt"));
  const completion = tokenCount(fields.get("completion"));
  const total = tokenCount(fields.get("total"));
  if (prompt === undefined) return { reason: "invalid_count", field: "prompt" };
  if (completion === undefined) return { reason: "invalid_count", field: "completion" };
  if (total === undefined) return { reason: "invalid_count", field: "total" };
  if (total - prompt !== completion) return { reason: "token_total_mismatch" };
  // Rejected requests have no billable tokens, including usage too small to reach one ledger microdollar.
  if (status >= 300 && total !== 0) return { reason: "tokens_on_error" };
  // The selected gateway ceiling applies even when the provider supplied a full quote.
  if (gateway && completion > gateway.maxOutput) return { reason: "output_limit_exceeded" };
  const exceedsLimits = total > CONTEXT_TOKENS || completion > SEALED_MAX_OUTPUT;
  // The sidecar uses zero for an unavailable count. Without a quote, accept
  // only a bounded chat with both counts positive before doing any price math.
  if (unquoted && (prompt === 0 || completion === 0 || exceedsLimits)) return { reason: "counts_out_of_bounds" };
  let cached = 0;
  if (fields.has("cached_prompt_tokens") || fields.has("uncached_prompt_tokens")) {
    if (!fields.has("cached_prompt_tokens")) return { reason: "missing_field", field: "cached_prompt_tokens" };
    if (!fields.has("uncached_prompt_tokens")) return { reason: "missing_field", field: "uncached_prompt_tokens" };
    const cacheRead = tokenCount(fields.get("cached_prompt_tokens"));
    const uncached = tokenCount(fields.get("uncached_prompt_tokens"));
    if (cacheRead === undefined) return { reason: "invalid_count", field: "cached_prompt_tokens" };
    if (uncached === undefined) return { reason: "invalid_count", field: "uncached_prompt_tokens" };
    if (prompt - cacheRead !== uncached) return { reason: "cache_total_mismatch" };
    cached = cacheRead;
  }

  const micros = priceUsage(SEALED_MODEL, {
    input_tokens: prompt - cached,
    cache_read_input_tokens: cached,
    output_tokens: completion,
  });
  if (!Number.isSafeInteger(micros)) return { reason: "invalid_rate_card_amount" };
  if (unquoted) {
    // An unsplit prompt is unambiguous only when every possible cache split
    // produces the same debit at this context length.
    if (!fields.has("cached_prompt_tokens") &&
        priceUsage(SEALED_MODEL, { cache_read_input_tokens: prompt, output_tokens: completion }) !== micros) {
      return { reason: "missing_field", field: "cached_prompt_tokens" };
    }
    return { micros, exceedsLimits };
  }

  // Check the quoted total against the committed rate card for new fees or pricing drift.
  const rawCost = fields.get("cost_usd")!; // Required above.
  const quoted = reportedMicros(rawCost);
  if (quoted === undefined) return { reason: "invalid_amount", field: "cost_usd" };
  // A token-only call with no tokens must be exactly free, even below ledger precision.
  if (total === 0 && /[1-9]/.test(rawCost)) return { reason: "cost_above_rate_card" };
  // priceUsage adds integer products before dividing by a million. At this size the
  // numerator could exceed MAX_SAFE_INTEGER, even when the USD amount itself fits.
  if (quoted >= Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000)) return { reason: "cost_out_of_range" };
  if (quoted !== micros) return { reason: quoted < micros ? "cost_below_rate_card" : "cost_above_rate_card" };
  return { micros, exceedsLimits };
}

export function sealedCharge(values: string[], status = 200, gateway?: GatewayReceiptPolicy): Charge | Rejection {
  if (values.length === 0) return { reason: "missing_report" };
  if (values.length === 1) return parseReport(values[0], status, gateway);
  // Some HTTP implementations may split a list into individual field lines. Classify
  // that shape for diagnosis only. Multiple values reaching the parser are ambiguous.
  if (values.every(value => value === values[0])) return { reason: "multiple_reports", shape: "identical" };
  const joined = parseReport(values.join(","), status, gateway);
  return { reason: "multiple_reports", shape: "micros" in joined ? "split_fields" : "distinct" };
}
