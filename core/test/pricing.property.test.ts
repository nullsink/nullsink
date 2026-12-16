// Property tests for the billing math in src/pricing.ts. These are pure functions over an effectively
// infinite input space (any model string × any usage), so we assert universal invariants against an
// INDEPENDENT reference oracle built from the same prices.json — never by re-deriving the answer the
// way the implementation does (that would only prove the code equals itself).
//
// Covered:
//   - model lookup (via isPriced/priceUsage): exact-or-dated-suffix match, LONGEST id wins, and the
//     critical non-match — appended digits without a "-" must NOT match a shorter id
//     (claude-opus-4-1 must never absorb claude-opus-4-12345, a potentially pricier model).
//   - priceUsage: tier-aware exact cost vs a BigInt oracle, non-negativity, truncation in the user's
//     favor (floor), and the response→request fallback (a request can never end up unpriced/free).
//   - fixed-card monotonicity plus context selection, whole-request repricing, and sound tier-aware holds.
import { test, expect } from "bun:test";
import fc from "fast-check";
import { buildRate } from "../cli/model-rate";
import {
  assertRateInvariants,
  costOf,
  costOfCard,
  holdBoundOf,
  holdBoundOfCard,
  isPriced,
  mergeRawPrices,
  normalizeRateCard,
  priceHoldBound,
  priceUsage,
  rateForInput,
  totalInputTokens,
  type Rate,
  type Usage,
} from "../src/cost";
import prices from "../src/cost/prices.json";

type UsdTokenRate = { input: number; output: number; cache_read: number; cache_write: number; cache_write_1h: number };
type UsdContextTier = UsdTokenRate & { min_total_input_tokens: number };
type UsdRate = UsdTokenRate & { provider: string; tiers?: UsdContextTier[] };
// The oracle reads the same single prices.json the table does (all providers incl. Tinfoil are synced there
// now), so it stays a faithful independent check of the real rates.
const PRICES = prices as Record<string, UsdRate>;
const IDS = Object.keys(PRICES);
const retiredGpt4oSnapshot = "gpt-4o-2024-05-13";

// Independent reimplementation of the matcher: among every registered id that is an exact match, or that
// `model` extends by a DATED suffix only (-YYYYMMDD / -YYYY-MM-DD), the LONGEST id wins. A dash-separated
// NAMED variant must NOT match: variants are priced independently of their base, so absorbing one would
// serve it at the wrong rate (gpt-5.6-pro at gpt-5.6's card). Mirrors lookup's contract without copying
// its code.
function oracleRate(model: string): UsdRate | undefined {
  if (model === retiredGpt4oSnapshot) return undefined;
  let best: { id: string; rate: UsdRate } | undefined;
  for (const [id, rate] of Object.entries(PRICES)) {
    const dated = model.startsWith(id + "-") && /^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(model.slice(id.length + 1));
    if ((model === id || dated) && (!best || id.length > best.id.length)) {
      best = { id, rate };
    }
  }
  return best?.rate;
}

// Scale USD/Mtok → micro-dollars/Mtok exactly as pricing.ts does (Math.round), then sum the cost in
// BigInt and floor by truncating the division. BigInt keeps the oracle independent of the float path
// the implementation takes, so a precision bug there would show up as a divergence.
function oracleCostAtRate(rate: UsdTokenRate, u: Usage): number {
  const m = (usd: number) => BigInt(Math.round(usd * 1_000_000));
  // Split the cache-write total into its 1-hour and standard tiers, clamping the 1h slice to the total —
  // mirroring pricing.ts so the oracle stays an INDEPENDENT check, not a copy. Both tiers now come
  // straight off the entry's own rate card (cache_write_1h is on disk, per provider), no provider logic.
  const total = BigInt(u.cache_creation_input_tokens ?? 0);
  const raw1h = BigInt(Math.max(0, u.cache_creation_1h_input_tokens ?? 0));
  const write1h = raw1h < total ? raw1h : total;
  const write5m = total - write1h;
  const cacheWrite1hMicro = m(rate.cache_write_1h);
  const sum =
    BigInt(u.input_tokens ?? 0) * m(rate.input) +
    BigInt(u.output_tokens ?? 0) * m(rate.output) +
    write5m * m(rate.cache_write) +
    write1h * cacheWrite1hMicro +
    BigInt(u.cache_read_input_tokens ?? 0) * m(rate.cache_read);
  return Number(sum / 1_000_000n); // non-negative, so truncation == floor
}

// Independently choose the highest raw inclusive threshold reached by total input, then price the whole
// request at that card. cache_creation_1h_input_tokens is deliberately absent from total: it is a subset.
function oracleCost(card: UsdRate, u: Usage): number {
  const totalInput =
    (u.input_tokens ?? 0) +
    (u.cache_read_input_tokens ?? 0) +
    (u.cache_creation_input_tokens ?? 0);
  let selected: UsdTokenRate = card;
  let selectedMin = 0;
  for (const tier of card.tiers ?? []) {
    if (tier.min_total_input_tokens <= totalInput && tier.min_total_input_tokens >= selectedMin) {
      selected = tier;
      selectedMin = tier.min_total_input_tokens;
    }
  }
  return oracleCostAtRate(selected, u);
}

const scaleUsdRate = (rate: UsdTokenRate): Rate => ({
  input: Math.round(rate.input * 1_000_000),
  output: Math.round(rate.output * 1_000_000),
  cache_read: Math.round(rate.cache_read * 1_000_000),
  cache_write: Math.round(rate.cache_write * 1_000_000),
  cache_write_1h: Math.round(rate.cache_write_1h * 1_000_000),
});

const registeredArb = fc.constantFrom(...IDS);
const fieldArb = fc.constantFrom(
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_creation_1h_input_tokens",
  "cache_read_input_tokens",
) as fc.Arbitrary<keyof Usage>;

// Token counts bounded to a realistic range. The cap keeps the worst-case product
// (≈ 4 × 1e6 tokens × 75e6 micro-rate ≈ 3e14) well inside Number's safe-integer range, so the
// float path and the BigInt oracle must agree exactly; huge adversarial counts that lose float
// precision are a separate (documented) concern, not asserted here. Optional fields exercise the ?? 0.
const tokenArb = fc.option(fc.nat({ max: 1_000_000 }), { nil: undefined });
const usageArb: fc.Arbitrary<Usage> = fc.record({
  input_tokens: tokenArb,
  output_tokens: tokenArb,
  cache_creation_input_tokens: tokenArb,
  // Generated INDEPENDENTLY of the total (so 1h > total occurs) to exercise priceUsage's clamp; the oracle
  // clamps identically, so the equality + monotonicity properties still hold on those adversarial draws.
  cache_creation_1h_input_tokens: tokenArb,
  cache_read_input_tokens: tokenArb,
});

// A spread of model strings: exact ids, dated suffixes (both -YYYYMMDD and -YYYY-MM-DD), digits appended
// WITHOUT a dash (one safety boundary), dash-separated NAMED variants (the other: -pro/-nova/… must not
// absorb into the base id), the specific claude-opus-4-1 vs claude-opus-4-12345 trap, and random noise.
const datedArb = fc
  .tuple(registeredArb, fc.integer({ min: 0, max: 99_999_999 }))
  .map(([id, n]) => `${id}-${String(n).padStart(8, "0")}`);
const isoDatedArb = fc
  .tuple(registeredArb, fc.integer({ min: 2024, max: 2027 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 28 }))
  .map(([id, y, mo, d]) => `${id}-${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
const namedVariantArb = fc
  .tuple(registeredArb, fc.constantFrom("pro", "nova", "max", "preview", "latest", "audio-preview", "20a"))
  .map(([id, v]) => `${id}-${v}`);
const noDashArb = fc
  // Up to 10 digits, so the appended run can reach the 8-digit DATED window: a matcher that forgets the
  // dash requirement would see `${id}1` + a valid date and absorb `gpt-5.6120260101` at gpt-5.6's rate.
  .tuple(registeredArb, fc.integer({ min: 0, max: 9_999_999_999 }))
  .map(([id, n]) => `${id}${n}`);
const opus41TrapArb = fc.integer({ min: 0, max: 99_999 }).map((n) => `claude-opus-4-1${n}`);
const modelArb = fc.oneof(registeredArb, datedArb, isoDatedArb, namedVariantArb, noDashArb, opus41TrapArb, fc.string());

// Strings guaranteed NOT priced (filtered through the oracle so the set can't silently rot).
const unpricedArb = fc
  .constantFrom("gpt-4", "claude", "claude-opus-4-2", "claude-opus-4-12345", "gpt-5.6-pro", "unknown", "")
  .filter((m) => oracleRate(m) === undefined);

test("isPriced agrees with the longest-prefix oracle", () => {
  fc.assert(
    fc.property(modelArb, (model) => {
      expect(isPriced(model)).toBe(oracleRate(model) !== undefined);
    }),
    { numRuns: 1000 },
  );
});

test("priceUsage equals the BigInt oracle when priced, throws when not", () => {
  fc.assert(
    fc.property(modelArb, usageArb, (model, usage) => {
      const rate = oracleRate(model);
      if (rate === undefined) {
        expect(() => priceUsage(model, usage)).toThrow();
      } else {
        expect(priceUsage(model, usage)).toBe(oracleCost(rate, usage));
      }
    }),
    { numRuns: 1000 },
  );
});

test("priceUsage is non-negative and never overcharges (floor) on priced models", () => {
  fc.assert(
    fc.property(registeredArb, usageArb, (model, usage) => {
      const got = priceUsage(model, usage);
      expect(got).toBeGreaterThanOrEqual(0);
      expect(got).toBe(oracleCost(PRICES[model]!, usage)); // == floor of the exact cost
    }),
  );
});

test("costOf is monotonic within every fixed base/tier rate: more tokens never costs less", () => {
  fc.assert(
    fc.property(registeredArb, usageArb, fieldArb, fc.nat({ max: 1_000_000 }), (model, usage, field, delta) => {
      // models.dev does not promise one context card is monotonically dearer than the previous card, so
      // crossing a threshold is not a universal monotonicity law. The invariant belongs to costOf at each
      // fixed card (especially cache_write_1h >= cache_write), which is what this property pins.
      for (const raw of [PRICES[model]!, ...(PRICES[model]!.tiers ?? [])]) {
        const rate = scaleUsdRate(raw);
        const base = costOf(rate, usage);
        const bumped = costOf(rate, { ...usage, [field]: (usage[field] ?? 0) + delta });
        expect(bumped).toBeGreaterThanOrEqual(base);
      }
    }),
  );
});

test("1-hour cache writes bill 2× input, 5-minute writes 1.25×, and a lying 1h>total can't undercharge", () => {
  // Concrete tiers on a known model: haiku input is $1/Mtok → 5-min write $1.25, 1-hour write $2.00 per Mtok.
  const haiku = (u: Usage) => priceUsage("claude-haiku-4-5", u);
  expect(haiku({ cache_creation_input_tokens: 1_000_000 })).toBe(1_250_000); // all 5-min → 1.25×
  expect(haiku({ cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 1_000_000 })).toBe(2_000_000); // all 1-hour → 2×
  expect(haiku({ cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 500_000 })).toBe(1_625_000); // half/half
  // A negative 1h slice (garbled/hostile) is floored to 0 → all-5-min; the lower clamp must never let it
  // drive the 5-min remainder ABOVE the total (which would overcharge) or below 0.
  expect(haiku({ cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: -50_000 })).toBe(1_250_000);
  // A report claiming MORE 1-hour than the total is clamped to the total — never cheaper than all-1-hour.
  expect(haiku({ cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 5_000_000 })).toBe(2_000_000);
  // Pre-5.6 OpenAI has no cache-write fee in either tier, even if a 1h field somehow appeared.
  expect(priceUsage("gpt-4o-mini", { cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 1_000_000 })).toBe(0);
});

test("gpt-5.6 cache writes bill 1.25× input, and a 1h-classified write bills the SAME — never free", () => {
  // The incident pin: gpt-5.6 is the first OpenAI family with a cache-write fee (1.25× input). Read the
  // dollar amount from the synced card so a legitimate source price change does not block price-sync CI.
  // OpenAI has no 1-hour tier, so its cache_write_1h = cache_write on the rate card: a usage report that
  // classifies write tokens as 1-hour is billing-neutral, not a discount to zero (the old synthesis).
  const rate = PRICES["gpt-5.6"]!;
  expect(rate.cache_write).toBe(rate.input * 1.25);
  expect(rate.cache_write_1h).toBe(rate.cache_write);
  const tokens = 100_000; // remain below the long-context boundary; that card is tested separately below
  const expected = Math.floor(tokens * rate.cache_write);
  const sol = (u: Usage) => priceUsage("gpt-5.6", u);
  expect(sol({ cache_creation_input_tokens: tokens })).toBe(expected);
  expect(sol({ cache_creation_input_tokens: tokens, cache_creation_1h_input_tokens: tokens })).toBe(expected); // same, not 0
  expect(sol({ cache_creation_input_tokens: tokens, cache_creation_1h_input_tokens: 40_000 })).toBe(expected); // any split, same
});

test("missing cache-read prices fall back to the selected input rate, while explicit zero survives", () => {
  // Missing specialized cache-read pricing is handled as a provider-neutral billing invariant. OpenAI
  // Pro cards exercise it because models.dev omits cache_read when cached input has no discount. Since
  // the usage adapter removes cached tokens from ordinary input, translating an omission to zero would
  // make fully cached prompts free. The scheduled price sync runs before this suite, so these assertions
  // guard the generated artifact rather than only the runtime math.
  // Check every surviving GPT-5 Pro card without requiring retired releases to stay listed.
  const proIds = IDS.filter((id) => /^gpt-5[.]\d+-pro$/.test(id));
  expect(proIds.length).toBeGreaterThan(0);
  for (const id of proIds) {
    const card = PRICES[id]!;
    expect(card.cache_read, `${id} base`).toBe(card.input);
    for (const tier of card.tiers ?? []) {
      expect(tier.cache_read, `${id} tier ${tier.min_total_input_tokens}`).toBe(tier.input);
      // Cached input must switch to the selected tier's input rate at its inclusive minimum.
      const below = { cache_read_input_tokens: tier.min_total_input_tokens - 1 };
      const at = { cache_read_input_tokens: tier.min_total_input_tokens };
      expect(priceUsage(id, below)).toBe(oracleCost(card, below));
      expect(priceUsage(id, at)).toBe(oracleCostAtRate(tier, at));
    }
    const million = 1_000_000;
    expect(priceUsage(id, { cache_read_input_tokens: million })).toBe(priceUsage(id, { input_tokens: million }));
  }

  const source = { input: 2, output: 4 };
  expect(buildRate(source, "fixture").cache_read).toBe(2);
  expect(buildRate({ ...source, cache_read: 0 }, "fixture").cache_read).toBe(0);
});

test.each([
  "gpt-5.6-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra",
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
  "gpt-6-luna-healthcare", "gpt-6.1-terra-healthcare", "gpt-6.2-astra-healthcare", "gpt-6.2-sol-healthcare",
  "gpt-6.3-astra-healthcare",
])("%s uses base rates through 272K input and reprices the whole request above it", (model) => {
  const card = PRICES[model]!;
  expect(card.tiers).toHaveLength(1);
  const long = card.tiers![0]!;
  expect(long.min_total_input_tokens).toBe(272_001); // OpenAI says strictly over 272K
  // Provider-verified multipliers apply to the entire request, including cached input and output.
  for (const key of ["input", "cache_read", "cache_write", "cache_write_1h"] as const) {
    expect(long[key]).toBe(card[key] * 2);
  }
  expect(long.output).toBe(card.output * 1.5);

  const atBoundary: Usage = {
    input_tokens: 100_000,
    cache_read_input_tokens: 100_000,
    cache_creation_input_tokens: 72_000,
    cache_creation_1h_input_tokens: 72_000, // subset only; must not push total input above 272K
    output_tokens: 10_000,
  };
  const aboveBoundary: Usage = { ...atBoundary, input_tokens: 100_001 };

  expect(priceUsage(model, atBoundary)).toBe(oracleCostAtRate(card, atBoundary));
  expect(priceUsage(model, aboveBoundary)).toBe(oracleCostAtRate(long, aboveBoundary));
  expect(priceUsage(model, aboveBoundary)).toBe(oracleCost(card, aboveBoundary));
  expect(priceUsage(model, aboveBoundary)).toBeGreaterThan(oracleCostAtRate(card, aboveBoundary)); // output changed cards too
});

test("claude-haiku-5-5 reprices the whole request strictly above 100K total input, including caches", () => {
  // Verified 2026-10-11: https://platform.claude.com/docs/en/models/haiku-5-5/overview#pricing
  const model = "claude-haiku-5-5";
  const card = PRICES[model]!;
  expect(card.tiers).toHaveLength(1);
  const long = card.tiers![0]!;
  expect(long.min_total_input_tokens).toBe(100_001);
  for (const key of ["input", "output", "cache_read", "cache_write", "cache_write_1h"] as const) {
    expect(long[key]).toBe(card[key] * 5);
  }
  for (const rate of [card, long]) {
    expect(rate.cache_read).toBeCloseTo(rate.input * 0.1, 10);
    expect(rate.cache_write).toBe(rate.input * 1.25);
    expect(rate.cache_write_1h).toBe(rate.input * 2);
  }

  const atBoundary: Usage = {
    input_tokens: 30_000,
    cache_read_input_tokens: 40_000,
    cache_creation_input_tokens: 30_000,
    cache_creation_1h_input_tokens: 20_000, // a subset of writes, never added to total input again
    output_tokens: 10_000,
  };
  expect(priceUsage(model, { ...atBoundary, input_tokens: 29_999 })).toBe(
    oracleCostAtRate(card, { ...atBoundary, input_tokens: 29_999 }),
  );
  expect(priceUsage(model, atBoundary)).toBe(oracleCostAtRate(card, atBoundary));
  // Each input category can cross the boundary; output tokens alone cannot select a higher card.
  for (const key of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) {
    const aboveBoundary = { ...atBoundary, [key]: atBoundary[key]! + 1 };
    expect(priceUsage(model, aboveBoundary)).toBe(oracleCostAtRate(long, aboveBoundary));
    expect(priceUsage(model, aboveBoundary)).toBeGreaterThan(oracleCostAtRate(card, aboveBoundary));
    expect(priceHoldBound(model, 100_001, 10_000, { oneHourCache: true })).toBeGreaterThanOrEqual(
      priceUsage(model, aboveBoundary),
    );
  }
});

test("the synced Anthropic context tiers are exactly the provider-verified model/threshold rules", () => {
  // Preserve the review gate after enabling Anthropic tier normalization: a new model or boundary
  // must be checked against provider docs before the scheduled sync can open a bot MR.
  const verified = Object.entries(PRICES)
    .filter(([, card]) => card.provider === "anthropic" && (card.tiers?.length ?? 0) > 0)
    .map(([id, card]) => [id, card.tiers!.map((tier) => tier.min_total_input_tokens)] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  expect(verified).toEqual([["claude-haiku-5-5", [100_001]]]);
});

test.each([
  "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
  "gpt-6.1-terra-healthcare", "gpt-6.2-astra-healthcare", "gpt-6.2-sol-healthcare", "gpt-6.3-astra-healthcare",
])("%s cache reads cost 5% of input and standard cache writes cost 1.25x on both context cards", (model) => {
  // These ratios apply to each card's input price, so ordinary dollar-price changes can still sync.
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol#pricing-notes
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra#pricing-notes
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra#pricing
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol#pricing
  const card = PRICES[model]!;
  for (const rate of [card, ...card.tiers!]) {
    expect(rate.cache_read).toBe(rate.input * 0.05);
    expect(rate.cache_write).toBe(rate.input * 1.25);
    expect(rate.cache_write_1h).toBe(rate.cache_write);
  }
});

test("the synced OpenAI context tiers are exactly the provider-verified model/threshold rules", () => {
  // sync-prices regenerates prices.json before this suite runs in the scheduled pipeline. Pin only the
  // semantic part of each rule — model id + normalized threshold(s), never the dollar rates — so ordinary
  // price changes still flow through automatically while a new model, boundary, or additional tier stops
  // the job for provider-doc verification before it can open a bot MR.
  const verified = Object.entries(PRICES)
    .filter(([, card]) => card.provider === "openai" && (card.tiers?.length ?? 0) > 0)
    .map(([id, card]) => [id, card.tiers!.map((tier) => tier.min_total_input_tokens)] as const)
    .sort(([a], [b]) => a.localeCompare(b));

  expect(verified).toEqual([
    ["gpt-5.4", [272_001]],
    ["gpt-5.4-pro", [272_001]],
    ["gpt-5.5", [272_001]],
    ["gpt-5.5-pro", [272_001]],
    ["gpt-5.6", [272_001]],
    ["gpt-5.6-luna", [272_001]],
    ["gpt-5.6-sol", [272_001]],
    ["gpt-5.6-terra", [272_001]],
    // Verified 2026-09-05: full-request long-context pricing starts strictly above 272K input.
    // https://developers.openai.com/api/docs/models/gpt-6-astra#pricing-notes
    ["gpt-6-astra", [272_001]],
    // Verified 2026-09-23: above 272K, full-request input/cache rates double and output is 1.5x.
    // https://developers.openai.com/api/docs/models/gpt-6-luna#pricing-notes
    ["gpt-6-luna", [272_001]],
    // Healthcare configurations verified 2026-12-16 against the Standard short and long tables.
    // https://developers.openai.com/api/docs/pricing#specialized-models
    ["gpt-6-luna-healthcare", [272_001]],
    // https://developers.openai.com/api/docs/models/gpt-6-sol#pricing-notes
    ["gpt-6-sol", [272_001]],
    // Verified 2026-09-30: the same full-request multipliers start strictly above 272K input.
    // https://developers.openai.com/api/docs/models/gpt-6.1-sol#pricing-notes
    ["gpt-6.1-sol", [272_001]],
    // Verified 2026-10-27: above 272K, full-request input/cache rates double and output is 1.5x.
    // https://developers.openai.com/api/docs/models/gpt-6.1-terra#pricing-notes
    ["gpt-6.1-terra", [272_001]],
    ["gpt-6.1-terra-healthcare", [272_001]],
    // Verified 2026-11-18: both models reprice the full request above 272K input tokens.
    // https://developers.openai.com/api/docs/models/gpt-6.2-astra#pricing
    ["gpt-6.2-astra", [272_001]],
    // Both GPT-6.2 healthcare configurations use long-context rates above 272K input tokens.
    // https://developers.openai.com/api/docs/pricing#healthcare-model-configurations
    ["gpt-6.2-astra-healthcare", [272_001]],
    // https://developers.openai.com/api/docs/models/gpt-6.2-sol#pricing
    ["gpt-6.2-sol", [272_001]],
    ["gpt-6.2-sol-healthcare", [272_001]],
    // Verified 2026-12-16. The full request switches rates strictly above 272K input.
    // https://developers.openai.com/api/docs/models/gpt-6.3-astra
    ["gpt-6.3-astra", [272_001]],
    ["gpt-6.3-astra-healthcare", [272_001]],
  ]);
});

// The sync job runs this suite against its freshly generated catalogue, including flat-rate models
// such as Daybreak Red that the context-tier verification above would not catch.
test.each(["gpt-daybreak-blue-latest", "gpt-daybreak-red-latest"])("%s stays unavailable without Daybreak account access", (model) => {
  expect(PRICES[model]).toBeUndefined();
  expect(isPriced(model)).toBe(false);
});

// OpenAI can return the base ID for a healthcare request. Settlement looks up that response ID.
// https://github.com/anomalyco/models.dev/pull/14581
test.each([
  "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
])("%s and its healthcare configuration bill identically when the response names the base model", (base) => {
  expect(PRICES[`${base}-healthcare`]).toEqual(PRICES[base]);
});

test.each(["gpt-6-astra", "gpt-6.1-sol"])("%s stays priced while its healthcare variant lacks a verified cache-write rate", (base) => {
  const healthcare = `${base}-healthcare`;
  expect(PRICES[healthcare]).toBeUndefined();
  expect(isPriced(healthcare)).toBe(false);
  expect(isPriced(base)).toBe(true);
});

test.each([
  ["gpt-5", "2025-08-07"], ["gpt-5-mini", "2025-08-07"],
  ["gpt-5-nano", "2025-08-07"], ["gpt-5-pro", "2025-10-06"],
])("%s and its retired snapshot stay unavailable after sync", (model, date) => {
  expect(isPriced(model)).toBe(false);
  expect(isPriced(`${model}-${date}`)).toBe(false);
});

test("the retired May 2024 GPT-4o snapshot cannot inherit the base rate", () => {
  expect(PRICES[retiredGpt4oSnapshot]).toBeUndefined();
  expect(isPriced(retiredGpt4oSnapshot)).toBe(false);
  expect(() => priceUsage(retiredGpt4oSnapshot, { input_tokens: 1 })).toThrow("no price for model");
  expect(isPriced("gpt-4o")).toBe(true);
  expect(isPriced("gpt-4o-2024-08-06")).toBe(true);
});

test("a NAMED variant is never absorbed by its base id; dated releases still are", () => {
  // The wildcard trap behind the incident's price sync: gpt-5.6 is priced, so before the dated-suffix
  // rule a future gpt-5.6-pro (~$30/$180 if history repeats) would have matched it and served ~6× under
  // cost. Named variants must be unpriced until the sync adds them explicitly.
  expect(isPriced("gpt-5.6-pro")).toBe(false);
  expect(isPriced("gpt-5.6-nova")).toBe(false);
  expect(isPriced("gpt-5.6120260101")).toBe(false); // no-dash char + valid date: the dash is load-bearing
  expect(isPriced("o3-deep-research")).toBe(false); // off-card id can't ride its priced base either
  expect(isPriced("gpt-4o-audio-preview")).toBe(false);
  // Dated releases of a priced id resolve to that id's own rate — the most specific one. Compare with
  // the source-backed base id instead of pinning a models.dev dollar value that legitimately changes.
  expect(isPriced("gpt-5.6-luna-2026-01-01")).toBe(true);
  expect(priceUsage("gpt-5.6-luna-2026-01-01", { input_tokens: 1_000_000 })).toBe(
    priceUsage("gpt-5.6-luna", { input_tokens: 1_000_000 }),
  );
  expect(isPriced("claude-opus-4-8-20260101")).toBe(true);
});

test("costOf / holdBoundOf are PURE: they price against any Rate, with no prices.json involved", () => {
  // A hand-built rate, NOT from the table (micro-dollars per Mtok): input $2, output $8, cache_read $0.2,
  // 5-min write $2.5, 1-hour write $4. This is the whole point — the cost engine works off a Rate alone.
  const rate: Rate = { input: 2_000_000, output: 8_000_000, cache_read: 200_000, cache_write: 2_500_000, cache_write_1h: 4_000_000 };
  expect(costOf(rate, { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBe(10_000_000); // 2 + 8
  expect(costOf(rate, { cache_creation_input_tokens: 1_000_000 })).toBe(2_500_000); // all 5-min
  expect(costOf(rate, { cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 1_000_000 })).toBe(4_000_000); // all 1-hour
  expect(costOf(rate, { cache_creation_input_tokens: 1_000_000, cache_creation_1h_input_tokens: 5_000_000 })).toBe(4_000_000); // clamp still applies
  // holdBoundOf: dearest input tier × inputTokens + output × maxTokens; the 1h tier is gated on the opt.
  expect(holdBoundOf(rate, 1_000_000, 0)).toBe(2_500_000); // max(input 2, cache_read .2, cache_write 2.5)
  expect(holdBoundOf(rate, 1_000_000, 0, { oneHourCache: true })).toBe(4_000_000); // ...+ cache_write_1h 4
  expect(holdBoundOf(rate, 0, 1_000_000)).toBe(8_000_000); // output term
});

test("rate cards switch at inclusive normalized thresholds and choose the highest matching tier", () => {
  const rate = (input: number): Rate => ({ input, output: input * 10, cache_read: input, cache_write: input, cache_write_1h: input });
  const card = normalizeRateCard("synthetic", rate(1_000_000), [
    { minTotalInputTokens: 200, rate: rate(3_000_000) }, // deliberately out of order: normalization sorts
    { minTotalInputTokens: 100, rate: rate(2_000_000) },
  ]);

  expect(card.tiers.map((tier) => tier.minTotalInputTokens)).toEqual([100, 200]);
  expect(rateForInput(card, 99).input).toBe(1_000_000);
  expect(rateForInput(card, 100).input).toBe(2_000_000);
  expect(rateForInput(card, 199).input).toBe(2_000_000);
  expect(rateForInput(card, 200).input).toBe(3_000_000);
});

test("total input includes uncached, cache-read, and cache-write tokens exactly once", () => {
  const usage: Usage = {
    input_tokens: 40,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 30,
    cache_creation_1h_input_tokens: 29, // a subset of cache_creation_input_tokens, never added again
    output_tokens: 10_000,
  };
  expect(totalInputTokens(usage)).toBe(100);
});

test("costOfCard applies one selected card to the whole request, including output and cache tokens", () => {
  const base: Rate = { input: 1_000_000, output: 10_000_000, cache_read: 100_000, cache_write: 2_000_000, cache_write_1h: 3_000_000 };
  const long: Rate = { input: 2_000_000, output: 15_000_000, cache_read: 200_000, cache_write: 4_000_000, cache_write_1h: 6_000_000 };
  const card = normalizeRateCard("synthetic", base, [{ minTotalInputTokens: 100, rate: long }]);
  const below: Usage = { input_tokens: 99, output_tokens: 1_000_000 };
  const at: Usage = { input_tokens: 40, cache_read_input_tokens: 30, cache_creation_input_tokens: 30, output_tokens: 1_000_000 };

  expect(costOfCard(card, below)).toBe(costOf(base, below));
  expect(costOfCard(card, at)).toBe(costOf(long, at));
  expect(costOfCard(card, at)).not.toBe(costOf(base, at)); // unchanged output is repriced too
});

test("holdBoundOfCard maximizes every rate card reachable below the input upper bound", () => {
  // The first tier is deliberately cheaper for output. A sound hold cannot assume later tiers are always
  // dearer: with actual input just below the boundary, the base card can still be the worst realizable bill.
  const base: Rate = { input: 5_000_000, output: 20_000_000, cache_read: 5_000_000, cache_write: 5_000_000, cache_write_1h: 5_000_000 };
  const first: Rate = { input: 10_000_000, output: 1_000_000, cache_read: 10_000_000, cache_write: 10_000_000, cache_write_1h: 10_000_000 };
  const distant: Rate = { input: 100_000_000, output: 100_000_000, cache_read: 100_000_000, cache_write: 100_000_000, cache_write_1h: 100_000_000 };
  const card = normalizeRateCard("synthetic", base, [
    { minTotalInputTokens: 100, rate: first },
    { minTotalInputTokens: 200, rate: distant },
  ]);

  expect(holdBoundOfCard(card, 99, 100)).toBe(holdBoundOf(base, 99, 100));
  expect(holdBoundOfCard(card, 100, 100)).toBe(Math.max(holdBoundOf(base, 100, 100), holdBoundOf(first, 100, 100)));
  expect(holdBoundOfCard(card, 199, 100)).toBe(Math.max(holdBoundOf(base, 199, 100), holdBoundOf(first, 199, 100)));
  expect(holdBoundOfCard(card, 200, 100)).toBe(
    Math.max(holdBoundOf(base, 200, 100), holdBoundOf(first, 200, 100), holdBoundOf(distant, 200, 100)),
  );
});

test("normalizeRateCard rejects malformed and duplicate thresholds and invalid tier rates", () => {
  const ok: Rate = { input: 2, output: 8, cache_read: 1, cache_write: 3, cache_write_1h: 3 };
  const tier = (minTotalInputTokens: number, rate: Rate = ok) => ({ minTotalInputTokens, rate });

  expect(() => normalizeRateCard("m", ok, [tier(0)])).toThrow(/positive safe integer/);
  expect(() => normalizeRateCard("m", ok, [tier(1.5)])).toThrow(/positive safe integer/);
  expect(() => normalizeRateCard("m", ok, [tier(Number.NaN)])).toThrow(/positive safe integer/);
  expect(() => normalizeRateCard("m", ok, [tier(100), tier(100)])).toThrow(/duplicate context tier/);
  expect(() => normalizeRateCard("m", ok, [tier(100, { ...ok, output: Infinity })])).toThrow(/finite non-negative/);
});

test("priceUsage / priceHoldBound are thin wrappers: they delegate to the pure fns over the table rate", () => {
  // Reconstruct the table's Rate from prices.json exactly as pricing.ts builds it, then assert the wrappers
  // equal the pure fn applied to it — pinning the delegation + the table construction without reaching into
  // module internals (the model lookup is private).
  const m = (usd: number) => Math.round(usd * 1_000_000);
  const e = PRICES["claude-opus-4-8"]!;
  const rate: Rate = { input: m(e.input), output: m(e.output), cache_read: m(e.cache_read), cache_write: m(e.cache_write), cache_write_1h: m(e.cache_write_1h) };
  const usage: Usage = { input_tokens: 1234, output_tokens: 567, cache_creation_input_tokens: 89, cache_creation_1h_input_tokens: 12, cache_read_input_tokens: 34 };
  expect(priceUsage("claude-opus-4-8", usage)).toBe(costOf(rate, usage));
  expect(priceHoldBound("claude-opus-4-8", 5000, 1000, { oneHourCache: true })).toBe(holdBoundOf(rate, 5000, 1000, { oneHourCache: true }));
  expect(priceHoldBound("claude-opus-4-8", 5000, 1000)).toBe(holdBoundOf(rate, 5000, 1000));
});

test("fallback: priced primary wins; unpriced primary falls back; neither throws", () => {
  // A priced response model is always used as-is, regardless of the fallback.
  fc.assert(
    fc.property(registeredArb, registeredArb, usageArb, (primary, fallback, usage) => {
      expect(priceUsage(primary, usage, { fallbackModel: fallback })).toBe(priceUsage(primary, usage));
    }),
  );
  // An unpriced response model bills via the (priced) request fallback — never free.
  fc.assert(
    fc.property(unpricedArb, registeredArb, usageArb, (bad, fallback, usage) => {
      expect(priceUsage(bad, usage, { fallbackModel: fallback })).toBe(priceUsage(fallback, usage));
    }),
  );
  // Neither priced → it throws (the gate makes this unreachable in practice).
  fc.assert(
    fc.property(unpricedArb, usageArb, (bad, usage) => {
      expect(() => priceUsage(bad, usage)).toThrow();
      expect(() => priceUsage(bad, usage, { fallbackModel: "also-not-real" })).toThrow();
    }),
  );
});

// The price-table merge is the tripwire for an id served by >1 provider: a duplicate across sources must
// THROW (else one source silently shadows the other). Exercises the throw the committed files never trigger.
test("mergeRawPrices throws on a duplicate id across sources, merges disjoint ones", () => {
  const e = { provider: "x", input: 1, output: 1, cache_read: 0, cache_write: 0, cache_write_1h: 0 };
  expect(() => mergeRawPrices({ a: e }, { a: e })).toThrow(/duplicate priced model id/);
  expect(() => mergeRawPrices({ a: e, b: e })).not.toThrow(); // one source is internally id-unique
  expect(mergeRawPrices({ a: e }, { b: e }).map(([id]) => id).sort()).toEqual(["a", "b"]);
});

// The load-time tripwire for a bad rate card: a prices.json that could bill NaN, mint balance, or break
// monotonicity must refuse to boot. Exercises the throws the committed (generator-validated) file never
// triggers, and every-field acceptance on a good rate.
test("assertRateInvariants: rejects non-finite/negative rates and a 1h write tier below the standard one", () => {
  const ok: Rate = { input: 2, output: 8, cache_read: 1, cache_write: 3, cache_write_1h: 3 };
  expect(assertRateInvariants("m", ok)).toBe(ok);
  expect(() => assertRateInvariants("m", { ...ok, output: NaN })).toThrow(/finite non-negative/);
  expect(() => assertRateInvariants("m", { ...ok, input: -1 })).toThrow(/finite non-negative/);
  expect(() => assertRateInvariants("m", { ...ok, cache_read: Infinity })).toThrow(/finite non-negative/);
  expect(() => assertRateInvariants("m", { ...ok, cache_write_1h: 2 })).toThrow(/would bill less/);
  // The incident shape: a non-zero standard write tier with a zero 1h tier (the old non-Anthropic synthesis).
  expect(() => assertRateInvariants("gpt-5.6", { ...ok, cache_write: 6.25, cache_write_1h: 0 })).toThrow(/would bill less/);
});
