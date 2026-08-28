import { expect, test } from "bun:test";
import {
  foldedDisplayAliasBase,
  type PricebookEntry,
} from "../src/cost/catalog-projection";

const base: PricebookEntry = {
  provider: "openai",
  input: 2.5,
  output: 10,
  cache_read: 1.25,
  cache_write: 0,
  cache_write_1h: 0,
};

test("catalogue folding requires an explicit dated alias with an identical complete card", () => {
  const prices: Record<string, PricebookEntry> = {
    "gpt-example": base,
    "gpt-example-2026-01-01": { ...base },
  };

  expect(foldedDisplayAliasBase("gpt-example-2026-01-01", prices)).toBe("gpt-example");
  expect(foldedDisplayAliasBase("gpt-example-2099-12-31", prices)).toBeNull();
  expect(foldedDisplayAliasBase("gpt-example-latest", prices)).toBeNull();

  for (const changed of [
    { provider: "other" },
    { input: 5 },
    { output: 20 },
    { cache_read: 2 },
    { cache_write: 3 },
    { cache_write_1h: 4 },
  ]) {
    prices["gpt-example-2026-02-01"] = { ...base, ...changed };
    expect(foldedDisplayAliasBase("gpt-example-2026-02-01", prices), JSON.stringify(changed)).toBeNull();
  }
});

test("catalogue folding compares context thresholds and all tier rates", () => {
  const tier = {
    min_total_input_tokens: 272_001,
    input: 5,
    output: 15,
    cache_read: 2.5,
    cache_write: 6.25,
    cache_write_1h: 6.25,
  };
  const tiered = { ...base, tiers: [tier] };
  const prices: Record<string, PricebookEntry> = {
    "gpt-tiered": tiered,
    "gpt-tiered-2026-01-01": { ...tiered, tiers: [{ ...tier }] },
  };

  expect(foldedDisplayAliasBase("gpt-tiered-2026-01-01", prices)).toBe("gpt-tiered");

  prices["gpt-tiered-2026-02-01"] = { ...base };
  expect(foldedDisplayAliasBase("gpt-tiered-2026-02-01", prices)).toBeNull();

  prices["gpt-tiered-2026-03-01"] = { ...tiered, tiers: [{ ...tier, min_total_input_tokens: 300_001 }] };
  expect(foldedDisplayAliasBase("gpt-tiered-2026-03-01", prices)).toBeNull();

  prices["gpt-tiered-2026-04-01"] = { ...tiered, tiers: [{ ...tier, cache_write_1h: 12.5 }] };
  expect(foldedDisplayAliasBase("gpt-tiered-2026-04-01", prices)).toBeNull();
});
