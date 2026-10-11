// Regenerate src/cost/prices.json from models.dev — the pricing source of truth across providers. Run
// manually, then review and commit the diff (output path is script-relative, so the cwd doesn't matter):
//   bun run cli/sync-prices.ts && git diff src/cost/prices.json
// models.dev `cost` is in USD per MILLION tokens, exactly what pricing.ts wants. Each emitted entry
// carries a `provider` tag (carried straight from models.dev, never inferred) so the runtime can reject a
// model sent to the wrong provider's endpoint locally instead of forwarding it for an upstream 404. This
// runs at dev time only; the proxy itself never calls the network for prices.
import { OFF_CARD_MODEL_MARKERS, type Rate } from "../src/cost";

const SRC = "https://models.dev/api.json";

const res = await fetch(SRC);
if (!res.ok) {
  console.error(`fetch ${SRC} failed: ${res.status}`);
  process.exit(1);
}
const data = (await res.json()) as any;

// models.dev keeps RETIRED Anthropic models in its catalogue (with historical prices), but the live API
// 404s them — so without this filter prices.json carries dead ids that pass our gate, take a hold,
// forward, and get a full refund on the upstream 404 (safe, but a wasted round-trip + a confusing 404
// instead of a clean gate-time 400). This denylist drops ids that 404'd on the live API (probed
// 2026-06-02) so the prune survives re-sync. It fails SAFE: a newly-retired id not yet listed here still
// full-refunds, and removing a still-live id only re-adds it. Re-probe when Anthropic retires more.
// OpenAI has the same kind of denylist (OPENAI_RETIRED below) on top of the modality/cost curation.
const ANTHROPIC_RETIRED = new Set([
  "claude-3-5-haiku-20241022",
  "claude-3-5-haiku-latest",
  "claude-3-5-sonnet-20240620",
  "claude-3-5-sonnet-20241022",
  "claude-3-7-sonnet-20250219",
  "claude-3-haiku-20240307",
  "claude-3-opus-20240229",
  "claude-3-sonnet-20240229",
  "claude-opus-4-0",
  "claude-opus-4-20250514",
  "claude-sonnet-4-0",
  "claude-sonnet-4-20250514",
]);

// OpenAI counterpart: ids models.dev still lists but that 404 `model_not_found` on the live API for our
// account across /v1/models, /v1/chat/completions, AND /v1/responses (probed 2026-06-06). o1-mini and
// o1-preview are the retired first-gen reasoning preview/mini; o3-pro and gpt-5.3-codex-spark 404 on every
// endpoint including their native one. Same fail-SAFE contract as ANTHROPIC_RETIRED: a dead id not yet
// listed still full-refunds, and a still-live id only re-adds on re-sync. Re-probe when OpenAI retires more.
const OPENAI_RETIRED = new Set([
  "gpt-5.3-codex-spark",
  "o1-mini",
  "o1-preview",
  "o3-pro",
]);

// Daybreak aliases require separate approval and provisioning. This account has no Daybreak access
// (confirmed 2026-09-28), so keep both aliases out of the pricebook and public catalogue on every sync.
// Revisit only after account access is enabled and their pricing rules have been verified.
// https://developers.openai.com/api/docs/guides/daybreak
const OPENAI_ACCESS_RESTRICTED = new Set([
  "gpt-daybreak-blue-latest",
  "gpt-daybreak-red-latest",
]);

// A model is billable at our per-token rate cards iff it has input+output token pricing (output > 0) AND
// its ONLY output modality is text. This curates the catalogue down to text-chat models, dropping what we
// can't meter at token rates: embeddings (output cost 0), image generation (output: ["image"]), and
// audio/realtime/tts (non-text output, or absent from models.dev entirely). An excluded id is then
// rejected by the gate as unknown — unless it prefix-extends a priced base (gpt-4o-audio-preview →
// `gpt-4o`); those need a marker in OFF_CARD_MODEL_MARKERS.
function billableTextModel(m: any): boolean {
  const c = m?.cost;
  if (!c || c.input == null || c.output == null || !(c.output > 0)) return false;
  const out = m?.modalities?.output;
  return Array.isArray(out) && out.length === 1 && out[0] === "text";
}

// Some text models bundle fee-bearing built-in tools (web search, deep research) whose per-call cost is
// NOT in the per-token rate card — so exclude them by id (OFF_CARD_MODEL_MARKERS, shared with the
// runtime) even though they pass the modality/cost check. NOTE: this table exclusion is necessary but NOT
// sufficient — the runtime gate ALSO rejects these ids (src/cost/pricing.ts isOffCardModel), because its
// prefix matcher would otherwise re-admit an excluded id as its priced base model.

// Providers to sync, each with its retired-id denylist (ids that 404 upstream despite models.dev listing).
// A reported cache read is a partition of input usage, not a free category. If models.dev omits its
// specialized rate, bill it at the selected card's input rate. Providers without caching report no
// cache-read tokens, while an explicit source price — including zero — always wins.
// contextTierBoundary is absent until the provider's semantics have been checked against its own rate
// card. OpenAI charges more strictly OVER 272K prompt tokens; Anthropic Haiku 5.5 strictly OVER 100K,
// including cache reads and writes. Normalize these exclusive boundaries to inclusive minima (272001
// and 100001). The pricing tests pin verified model/threshold pairs so new tier rules still require review.
// Anthropic verified 2026-10-11: https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing
type ProviderConfig = {
  name: string;
  retired: Set<string>;
  cacheWrite1hInputMultiplier?: number;
  contextTierBoundary?: "inclusive" | "exclusive";
};

const PROVIDERS: ProviderConfig[] = [
  { name: "anthropic", retired: ANTHROPIC_RETIRED, cacheWrite1hInputMultiplier: 2, contextTierBoundary: "exclusive" },
  { name: "openai", retired: OPENAI_RETIRED, contextTierBoundary: "exclusive" },
  { name: "tinfoil", retired: new Set() },
];

// One construction path keeps base and tier invariants aligned: cache reads default to their own card's
// input, Anthropic 1h writes to 2× input, and a missing 1h classification stays billing-neutral at the
// standard cache-write rate.
function buildRate(provider: ProviderConfig, cost: any, label: string): Rate {
  const cache_write = cost?.cache_write ?? 0;
  const rate: Rate = {
    input: cost?.input,
    output: cost?.output,
    cache_read: cost?.cache_read ?? cost?.input,
    cache_write,
    cache_write_1h: cost?.cache_write_1h ??
      (provider.cacheWrite1hInputMultiplier == null ? cache_write : provider.cacheWrite1hInputMultiplier * cost?.input),
  };
  for (const [key, value] of Object.entries(rate)) {
    if (!(typeof value === "number" && Number.isFinite(value) && value >= 0)) {
      throw new Error(`${label}: rate ${key} is not a finite non-negative number: ${value}`);
    }
  }
  if (rate.cache_write_1h < rate.cache_write) {
    throw new Error(`${label}: cache_write_1h (${rate.cache_write_1h}) < cache_write (${rate.cache_write}) would let a 1h-classified write bill less`);
  }
  return rate;
}

function buildContextTiers(provider: ProviderConfig, cost: any, id: string): Array<Rate & { min_total_input_tokens: number }> | undefined {
  const rawTiers = cost?.tiers;
  // context_over_200k is a lossy compatibility projection: it omits the exact threshold. Never silently
  // consume it; require models.dev's authoritative tier array for every curated model that advertises it.
  if (cost?.context_over_200k != null && !(Array.isArray(rawTiers) && rawTiers.length > 0)) {
    throw new Error(`${id}: context_over_200k is present without cost.tiers; exact context threshold is unavailable`);
  }
  if (rawTiers == null) return undefined;
  if (!Array.isArray(rawTiers)) throw new Error(`${id}: cost.tiers is not an array`);
  if (rawTiers.length === 0) return undefined;
  if (!provider.contextTierBoundary) {
    throw new Error(`${id}: ${provider.name} context-tier boundary semantics are not configured; verify the provider rate card before syncing`);
  }

  const seen = new Set<number>();
  const tiers = rawTiers.map((tier: any, index: number) => {
    if (tier?.tier?.type !== "context") {
      throw new Error(`${id}: unsupported cost.tiers[${index}] type ${JSON.stringify(tier?.tier?.type)}; only context tiers can be billed`);
    }
    const size = tier?.tier?.size;
    if (!(Number.isSafeInteger(size) && size > 0)) throw new Error(`${id}: cost.tiers[${index}].tier.size is not a positive safe integer: ${size}`);
    const min_total_input_tokens = provider.contextTierBoundary === "exclusive" ? size + 1 : size;
    if (!Number.isSafeInteger(min_total_input_tokens)) throw new Error(`${id}: normalized context tier threshold is not a safe integer: ${min_total_input_tokens}`);
    if (seen.has(min_total_input_tokens)) throw new Error(`${id}: duplicate context tier threshold ${min_total_input_tokens}`);
    seen.add(min_total_input_tokens);
    return { min_total_input_tokens, ...buildRate(provider, tier, `${id}.tiers[${index}]`) };
  });
  tiers.sort((a, b) => a.min_total_input_tokens - b.min_total_input_tokens);
  return tiers;
}

const out: Record<string, unknown> = {};
const counts: Record<string, number> = {};
for (const provider of PROVIDERS) {
  const { name, retired } = provider;
  const models = data[name]?.models ?? {};
  for (const [id, m] of Object.entries<any>(models)) {
    if (retired.has(id)) continue; // retired upstream — see note above
    if (name === "openai" && OPENAI_ACCESS_RESTRICTED.has(id)) continue;
    // Catalog policy: no OpenAI o-series models, including variants and dated snapshots.
    if (name === "openai" && /^o\d+(?:-|$)/.test(id)) continue;
    if (!billableTextModel(m)) continue;
    if (OFF_CARD_MODEL_MARKERS.some((s) => id.includes(s))) continue; // off-card billing (fee tools / audio) — see note
    // prices.json is id-keyed across ALL providers, so a shared id would silently clobber here. Throw — the
    // tripwire that an id is now served by >1 provider and pricing must move to (provider, id) keys. (This
    // replaces the old cross-source dup-throw in pricing.mergeRawPrices, now that Tinfoil is synced here too.)
    if (id in out) throw new Error(`duplicate priced model id "${id}" across providers (${(out[id] as { provider: string }).provider} vs ${name}) — pricing must key by (provider, id)`);
    const c = m.cost;
    const rate = buildRate(provider, c, id);
    const tiers = buildContextTiers(provider, c, id);
    const entry = {
      provider: name,
      ...rate,
      ...(tiers?.length ? { tiers } : {}),
    };
    out[id] = entry;
    counts[name] = (counts[name] ?? 0) + 1;
  }
}

const sorted = Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
// Resolve relative to this script (cli/), not the cwd, so the file lands in
// src/cost/prices.json no matter where the command is run from.
const dest = new URL("../src/cost/prices.json", import.meta.url);
await Bun.write(dest, JSON.stringify(sorted, null, 2) + "\n");
const summary = Object.entries(counts).map(([p, n]) => `${n} ${p}`).join(", ");
console.log(`wrote src/cost/prices.json (${Object.keys(sorted).length} models: ${summary})`);
