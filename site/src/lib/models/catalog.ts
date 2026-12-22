import priceSnapshot from "../../../../core/src/cost/prices.json";
import modelSnapshot from "../../data/models.json";
import {
  foldedDisplayAliasBase,
  type PricebookEntry,
} from "../../../../core/src/cost/catalog-projection";

type PriceRecord = PricebookEntry;

type ProviderMeta = {
  trust: "sealed" | "closed";
  trustLabel: string;
  trustNote: string;
  source: "open-weight" | "proprietary";
  sourceLabel: string;
  routes: string[];
  website: string;
};

export type CatalogModel = {
  id: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  tiers: CatalogContextTier[];
};

export type CatalogContextTier = {
  minTotalInputTokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
};

export type CatalogProvider = {
  id: string;
  label: string;
  trust: ProviderMeta["trust"];
  trustLabel: string;
  trustNote: string;
  source: ProviderMeta["source"];
  sourceLabel: string;
  routes: string[];
  website: string;
  models: CatalogModel[];
};

const providerMeta: Record<string, ProviderMeta> = {
  tinfoil: {
    trust: "sealed",
    trustLabel: "Sealed route",
    trustNote: "Attested enclave",
    source: "open-weight",
    sourceLabel: "Open-weight",
    routes: ["/v1/chat/completions"],
    website: "https://tinfoil.sh",
  },
  anthropic: {
    trust: "closed",
    trustLabel: "Direct route",
    trustNote: "Provider policy",
    source: "proprietary",
    sourceLabel: "Proprietary",
    routes: ["/v1/messages"],
    website: "https://www.anthropic.com",
  },
  openai: {
    trust: "closed",
    trustLabel: "Direct route",
    trustNote: "Provider policy",
    source: "proprietary",
    sourceLabel: "Proprietary",
    routes: ["/v1/chat/completions", "/v1/responses"],
    website: "https://openai.com",
  },
};

const prices = priceSnapshot as Record<string, PriceRecord>;
const providerOrder = new Map([
  ["tinfoil", 0],
  ["anthropic", 1],
  ["openai", 2],
]);

function naturalList(values: string[]): string {
  if (values.length < 2) return values[0] ?? "";
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function isFoldedDatedAlias(id: string): boolean {
  return foldedDisplayAliasBase(id, prices) != null;
}

for (const provider of modelSnapshot.providers) {
  const expected = Object.entries(prices)
    .filter(([id, price]) => price.provider === provider.id && !isFoldedDatedAlias(id))
    .map(([id]) => id);
  const listed = new Set(provider.models);
  const missing = expected.filter((id) => !listed.has(id));
  if (missing.length > 0 || listed.size !== expected.length) {
    throw new Error(
      `models: site snapshot is stale for ${provider.id}; run site sync:models (${missing.join(", ") || "unexpected IDs"})`,
    );
  }
}

export const modelProviders: CatalogProvider[] = modelSnapshot.providers
  .map((provider) => {
    const meta = providerMeta[provider.id];
    if (!meta) throw new Error(`models: missing display metadata for provider ${provider.id}`);

    const models = provider.models.map((id) => {
      const price = prices[id];
      if (!price) throw new Error(`models: ${id} is listed for the site but absent from prices.json`);
      if (price.provider !== provider.id) {
        throw new Error(`models: ${id} belongs to ${price.provider}, not ${provider.id}`);
      }
      return {
        id,
        input: price.input,
        output: price.output,
        cacheRead: price.cache_read,
        cacheWrite: price.cache_write,
        cacheWrite1h: price.cache_write_1h,
        tiers: (price.tiers ?? []).map((tier) => ({
          minTotalInputTokens: tier.min_total_input_tokens,
          input: tier.input,
          output: tier.output,
          cacheRead: tier.cache_read,
          cacheWrite: tier.cache_write,
          cacheWrite1h: tier.cache_write_1h,
        })),
      };
    });

    return { ...provider, ...meta, models };
  })
  .sort((a, b) => (providerOrder.get(a.id) ?? 99) - (providerOrder.get(b.id) ?? 99));

export const modelCount = modelProviders.reduce((total, provider) => total + provider.models.length, 0);
export const modelProviderList = naturalList(modelProviders.map((provider) => provider.label));

export function formatModelPrice(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: value < 1 ? 3 : 2,
  }).format(value);
}

export function formatContextBoundary(minTotalInputTokens: number): string {
  const boundary = minTotalInputTokens - 1;
  if (boundary >= 1_000 && boundary % 1_000 === 0) {
    return `${new Intl.NumberFormat("en-US").format(boundary / 1_000)}K`;
  }
  return new Intl.NumberFormat("en-US").format(boundary);
}
