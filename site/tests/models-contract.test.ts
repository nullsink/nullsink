import { describe, expect, test } from "bun:test";
import priceSnapshot from "../../core/src/cost/prices.json";
import type { PricebookEntry } from "../../core/src/cost/catalog-projection";
import { formatContextBoundary, modelProviders } from "../src/lib/models/catalog";

const prices = priceSnapshot as Record<string, PricebookEntry>;
const explicitDatedSuffix = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
const displayed = new Map(
  modelProviders.flatMap((provider) =>
    provider.models.map((model) => [model.id, { provider: provider.id, ...model }] as const),
  ),
);

describe("Model catalogue projection", () => {
  test("context boundary copy stays exact while compacting whole thousands", () => {
    expect(formatContextBoundary(272_001)).toBe("272K");
    expect(formatContextBoundary(272_500)).toBe("272,499");
  });

  test("every displayed priced row reproduces all five committed rates exactly", () => {
    for (const [id, model] of displayed) {
      const price = prices[id];
      expect(price, `${id} is absent from the explicit pricebook`).toBeDefined();
      expect({
        provider: model.provider,
        input: model.input,
        output: model.output,
        cache_read: model.cacheRead,
        cache_write: model.cacheWrite,
        cache_write_1h: model.cacheWrite1h,
        ...(model.tiers.length > 0 ? {
          tiers: model.tiers.map((tier) => ({
            min_total_input_tokens: tier.minTotalInputTokens,
            input: tier.input,
            output: tier.output,
            cache_read: tier.cacheRead,
            cache_write: tier.cacheWrite,
            cache_write_1h: tier.cacheWrite1h,
          })),
        } : {}),
      }).toEqual(price);
    }
  });

  test("the only hidden explicit pricebook IDs are equal-rate dated aliases of displayed bases", () => {
    const foldedAliases: string[] = [];

    for (const [id, aliasPrice] of Object.entries(prices)) {
      if (displayed.has(id)) continue;

      const match = explicitDatedSuffix.exec(id);
      expect(match, `${id} is hidden but is not an explicit dated alias`).not.toBeNull();
      const baseId = id.slice(0, match!.index);
      expect(displayed.has(baseId), `${id} is hidden without displayed base ${baseId}`).toBe(true);
      expect(aliasPrice, `${id} differs from displayed base ${baseId}`).toEqual(prices[baseId]);
      foldedAliases.push(id);
    }

    const expectedDisplayIds = Object.keys(prices).filter((id) => !foldedAliases.includes(id)).sort();
    expect([...displayed.keys()].sort()).toEqual(expectedDisplayIds);
  });
});
