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

const usageKeys = new Set([
  "model", "prompt", "completion", "total", "cached_prompt_tokens", "uncached_prompt_tokens",
  "web_search_calls", "other_cost_usd", "cost_usd",
]);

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

// Accept exactly one report from the provider connection. Unknown fields require
// review: a new billable component could invalidate this token-only pilot's price.
// https://github.com/tinfoilsh/confidential-model-router/blob/v0.0.179/manager/proxy.go#L583-L615
export function sealedCharge(values: string[], status = 200): { micros: number; exceedsLimits: boolean } | undefined {
  if (values.length !== 1) return undefined;
  const fields = new Map<string, string>();
  for (const field of values[0].split(",")) {
    const pair = field.trim().split("=");
    const [name, value] = pair;
    if (pair.length !== 2 || !usageKeys.has(name) || !value || fields.has(name)) return undefined;
    fields.set(name, value);
  }
  if (fields.get("model") !== SEALED_MODEL || (fields.get("web_search_calls") ?? "0") !== "0" ||
      !/^0(?:\.0{1,9})?$/.test(fields.get("other_cost_usd") ?? "0")) return undefined;

  const prompt = tokenCount(fields.get("prompt"));
  const completion = tokenCount(fields.get("completion"));
  const total = tokenCount(fields.get("total"));
  if (prompt === undefined || completion === undefined || total === undefined || total - prompt !== completion) {
    return undefined;
  }
  // Rejected requests have no billable tokens, including usage too small to reach one ledger microdollar.
  if (status >= 300 && total !== 0) return undefined;
  let cached = 0;
  if (fields.has("cached_prompt_tokens") || fields.has("uncached_prompt_tokens")) {
    const cacheRead = tokenCount(fields.get("cached_prompt_tokens"));
    const uncached = tokenCount(fields.get("uncached_prompt_tokens"));
    if (cacheRead === undefined || uncached === undefined || prompt - cacheRead !== uncached) return undefined;
    cached = cacheRead;
  }

  // cost_usd is absent if any component was unpriced. Use the committed rate card to
  // charge, checking the reported total for new fees or pricing drift before settlement.
  const quoted = reportedMicros(fields.get("cost_usd"));
  // priceUsage adds integer products before dividing by a million. At this size the
  // numerator could exceed MAX_SAFE_INTEGER, even when the USD amount itself fits.
  if (quoted === undefined || quoted >= Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000)) return undefined;
  const micros = priceUsage(SEALED_MODEL, {
    input_tokens: prompt - cached,
    cache_read_input_tokens: cached,
    output_tokens: completion,
  });
  if (micros !== quoted) return undefined;
  return { micros, exceedsLimits: total > CONTEXT_TOKENS || completion > SEALED_MAX_OUTPUT };
}
