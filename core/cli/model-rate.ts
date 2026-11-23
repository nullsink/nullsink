import type { Rate } from "../src/cost";

type SourceRate = {
  input: number;
  output: number;
  cache_read?: number | null;
  cache_write?: number | null;
  cache_write_1h?: number | null;
};

// Base and context tiers each default missing cache prices from their own input and write rates.
export function buildRate(cost: SourceRate, label: string, cacheWrite1hInputMultiplier?: number): Rate {
  const cache_write = cost.cache_write ?? 0;
  const rate: Rate = {
    input: cost.input,
    output: cost.output,
    cache_read: cost.cache_read ?? cost.input,
    cache_write,
    cache_write_1h: cost.cache_write_1h ??
      (cacheWrite1hInputMultiplier == null ? cache_write : cacheWrite1hInputMultiplier * cost.input),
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
