import { expect, test } from "bun:test";
import { priceHoldBound } from "../src/cost/pricing";
import { SEALED_MAX_OUTPUT, SEALED_MODEL, sealedCharge, sealedHoldMicros } from "../src/sealed-pricing";

const report = "prompt=100,completion=10,total=110,model=gpt-oss-120b,cost_usd=0.000021";

test("a provider rejection can report zero usage but cannot charge even a fraction of a microdollar", () => {
  const tiny = "prompt=1,completion=0,total=1,model=gpt-oss-120b,cost_usd=0.00000015";
  expect(sealedCharge([tiny], 400)).toBeUndefined();
  expect(sealedCharge(["prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0"], 400))
    .toEqual({ micros: 0, exceedsLimits: false });
});

test("sealed hold covers the operator's full model context and one capped output", () => {
  expect(sealedHoldMicros()).toBe(priceHoldBound(SEALED_MODEL, 131_072, SEALED_MAX_OUTPUT));
  expect(sealedHoldMicros()).toBeGreaterThan(0);
});

test("charges the token rate card once and treats cached tokens as part of the prompt", () => {
  const reordered = "completion=10, model=gpt-oss-120b,total=110,cached_prompt_tokens=80," +
    "cost_usd=0.000021,uncached_prompt_tokens=20,prompt=100";
  for (const value of [report, reordered]) expect(sealedCharge([value])).toEqual({ micros: 21, exceedsLimits: false });
  expect(sealedCharge(["prompt=1,completion=1,total=2,model=gpt-oss-120b,cost_usd=0.00000075"]))
    .toEqual({ micros: 0, exceedsLimits: false });
  expect(sealedCharge(["prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0"]))
    .toEqual({ micros: 0, exceedsLimits: false });
});

test("marks an attributable charge beyond the pilot bounds, even below the hold's dollar value", () => {
  const tooMuchOutput = "prompt=100,completion=1025,total=1125,model=gpt-oss-120b,cost_usd=0.000630";
  const tooMuchContext = "prompt=131072,completion=1,total=131073,model=gpt-oss-120b,cost_usd=0.0196614";
  expect(sealedCharge([tooMuchOutput])).toEqual({ micros: 630, exceedsLimits: true });
  expect(sealedCharge([tooMuchContext])).toEqual({ micros: 19_661, exceedsLimits: true });
});

test("ambiguous, inconsistent, unsupported and unpriced provider evidence cannot charge", () => {
  const invalid = [
    "", report + ",prompt=100", report + ",new_fee=0", report + ",web_search_calls=1",
    report + ",other_cost_usd=0.000000001", report + ",cached_prompt_tokens=1",
    report + ",cached_prompt_tokens=101,uncached_prompt_tokens=0", report + ",uncached_prompt_tokens=100",
    report.replace("total=110", "total=111"), report.replace("100", "-100"),
    report.replace("100", "1e2"), report.replace("100", "100.0"), report.replace("100", "9007199254740992"),
    report.replace(SEALED_MODEL, "another-model"), report.replace(",cost_usd=0.000021", ""),
    report.replace("0.000021", "0.000022"), report.replace("0.000021", "NaN"),
    report.replace("0.000021", "0.0000210001"), report.replace("cost_usd=", "cost_usd=="),
    "prompt=100000000000,completion=0,total=100000000000,model=gpt-oss-120b,cost_usd=15000",
  ];
  expect(sealedCharge([])).toBeUndefined();
  expect(sealedCharge([report, report])).toBeUndefined();
  for (const value of invalid) expect(sealedCharge([value])).toBeUndefined();
});
