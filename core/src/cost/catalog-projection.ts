// Pure build-time policy for the compact human model catalogue. The runtime accepts syntactically dated
// suffixes by resolving them to a priced base, but the human catalogue folds only EXPLICIT pricebook entries
// whose complete card is identical. A dated release with its own rate must remain visible.
export type PricebookRate = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
};

export type PricebookContextTier = PricebookRate & {
  min_total_input_tokens: number;
};

export type PricebookEntry = PricebookRate & {
  provider: string;
  tiers?: PricebookContextTier[];
};

const EXPLICIT_DATED_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

const SAME_RATE_FIELDS = ["input", "output", "cache_read", "cache_write", "cache_write_1h"] as const;

function sameRate(a: PricebookRate, b: PricebookRate): boolean {
  return SAME_RATE_FIELDS.every((field) => a[field] === b[field]);
}

function sameTiers(a: PricebookEntry, b: PricebookEntry): boolean {
  const aTiers = a.tiers ?? [];
  const bTiers = b.tiers ?? [];
  return aTiers.length === bTiers.length && aTiers.every((tier, index) => {
    const other = bTiers[index];
    return other != null
      && tier.min_total_input_tokens === other.min_total_input_tokens
      && sameRate(tier, other);
  });
}

export function foldedDisplayAliasBase(
  id: string,
  prices: Readonly<Record<string, PricebookEntry>>,
): string | null {
  const match = EXPLICIT_DATED_SUFFIX.exec(id);
  if (match == null) return null;

  const baseId = id.slice(0, match.index);
  const alias = prices[id];
  const base = prices[baseId];
  if (
    alias == null
    || base == null
    || alias.provider !== base.provider
    || !sameRate(alias, base)
    || !sameTiers(alias, base)
  ) return null;

  return baseId;
}
