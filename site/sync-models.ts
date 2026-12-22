// Regenerate src/data/models.json — the committed projection the /models page renders. Run manually, then
// review and commit the diff (paths are script-relative, so cwd doesn't matter):
//   bun run sync:models && git diff src/data/models.json
//
// The list is the canonical display projection of the proxy's explicit pricebook: it's derived from
// core/src/cost/prices.json (core's own snapshot of models.dev, refreshed by core/cli/sync-prices.ts). We
// read that committed file rather than hitting models.dev again, so every displayed id has an exact rate
// card the proxy owns. The static site imports the committed projection; it never performs a runtime model
// lookup while building the catalogue.
//
// We collapse dated aliases: prices.json carries both the canonical id and its dated twin
// (claude-haiku-4-5 + claude-haiku-4-5-20251001, gpt-4o + gpt-4o-2024-08-06). The page wants the
// canonical id, so a dated id is dropped WHEN its undated base has the identical provider and complete
// card. A differently priced dated release must remain visible. A "-latest" pointer with no undated base
// (gpt-5-chat-latest) has no base to fold into, so it stays.
import { readFileSync, writeFileSync } from "node:fs";
import {
  foldedDisplayAliasBase,
  type PricebookEntry,
} from "../core/src/cost/catalog-projection";

const PRICES = new URL("../core/src/cost/prices.json", import.meta.url);
const OUT = new URL("src/data/models.json", import.meta.url);

// The providers to vendor, with display labels. This is just the data source; the /models page groups them
// into route/source tiers in src/lib/models/catalog.ts. A provider absent from prices.json yields no group
// (filtered out below), so a key here that the proxy doesn't price yet costs nothing.
const PROVIDERS = [
  { key: "anthropic", label: "Anthropic" },
  { key: "openai", label: "OpenAI" },
  { key: "tinfoil", label: "Tinfoil" },
];

const prices = JSON.parse(readFileSync(PRICES, "utf8")) as Record<string, PricebookEntry>;
const ids = Object.keys(prices);

// A dated suffix: -YYYYMMDD (Anthropic) or -YYYY-MM-DD (OpenAI). Drop an explicit alias only if the
// undated base has the identical owner and complete rate card, so a model that exists only in dated/latest form — or
// whose dated release has its own price — is never hidden.
function isDatedAlias(id: string): boolean {
  return foldedDisplayAliasBase(id, prices) != null;
}

// Display order within a provider: a curated FAMILY rank (flagship → small) is the primary key, then newest
// version first, then a variant tier (pro → base → mini → nano). Curated because a model's tier isn't in its
// id or its price — Anthropic priced legacy Opus *above* the current one. New versions sort themselves;
// only a brand-new family needs a line here. Families not listed fall to the bottom; the /models preview
// shows the head of this order.
const FAMILY: Record<string, string[]> = {
  anthropic: ["claude-fable", "claude-opus", "claude-sonnet", "claude-haiku"],
  openai: ["gpt-6", "gpt-5", "gpt-4.1", "gpt-4o", "gpt-4", "gpt-3"],
  tinfoil: ["glm", "kimi", "gpt-oss-120b", "llama", "gemma", "gpt-oss"],
};

// First (longest) matching family prefix wins; an unlisted family sorts last.
function familyRank(id: string, fams: string[]): number {
  let rank = fams.length;
  let len = -1;
  fams.forEach((p, i) => {
    if (id.startsWith(p) && p.length > len) {
      rank = i;
      len = p.length;
    }
  });
  return rank;
}

// Variant tier inside one version: pro → base → codex* → chat → mini/flash → nano. gpt-5.6's named tiers map
// onto the same ladder: sol is the flagship (base rates), terra the mid tier, luna the small one.
function variantRank(id: string): number {
  if (id.includes("pro")) return 0;
  if (id.includes("codex")) return id.includes("max") ? 2 : id.includes("mini") ? 4 : 3;
  if (id.includes("chat")) return 5;
  if (id.includes("mini") || id.includes("terra") || id.endsWith("-flash")) return 6;
  if (id.includes("nano") || id.includes("luna")) return 7;
  return 1; // base (incl. sol — same card as the bare id)
}

function ordered(modelIds: string[], fams: string[]): string[] {
  return [...modelIds].sort((a, b) => {
    const byFamily = familyRank(a, fams) - familyRank(b, fams);
    if (byFamily !== 0) return byFamily;
    const na = a.match(/\d+/g)?.map(Number) ?? [];
    const nb = b.match(/\d+/g)?.map(Number) ?? [];
    for (let i = 0; i < Math.max(na.length, nb.length); i++) {
      const x = na[i] ?? -1;
      const y = nb[i] ?? -1;
      if (x !== y) return y - x; // newer version first
    }
    return variantRank(a) - variantRank(b);
  });
}

const providers = PROVIDERS.map(({ key, label }) => ({
  id: key,
  label,
  models: ordered(
    ids.filter((id) => prices[id].provider === key && !isDatedAlias(id)),
    FAMILY[key] ?? [],
  ),
})).filter((p) => p.models.length > 0);

const total = providers.reduce((n, p) => n + p.models.length, 0);
writeFileSync(OUT, JSON.stringify({ providers }, null, 2) + "\n");
console.log(`sync:models — wrote ${total} models across ${providers.length} providers to ${OUT}`);
