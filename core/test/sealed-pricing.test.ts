import { expect, test } from "bun:test";
import { priceHoldBound } from "../src/cost/pricing";
import { SEALED_MAX_OUTPUT, SEALED_MODEL, sealedCharge, sealedHoldMicros } from "../src/sealed-pricing";

const report = "prompt=100,completion=10,total=110,model=gpt-oss-120b,cost_usd=0.000021";

test("a provider rejection can report zero usage but cannot charge even a fraction of a microdollar", () => {
  const tiny = "prompt=1,completion=0,total=1,model=gpt-oss-120b,cost_usd=0.00000015";
  expect(sealedCharge([tiny], 400)).toEqual({ reason: "tokens_on_error" });
  expect(sealedCharge(["prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0"], 400))
    .toEqual({ micros: 0, exceedsLimits: false });
  const positiveFee = "prompt=0,completion=0,total=0,model=gpt-oss-120b,cost_usd=0.000000001";
  for (const status of [200, 400]) {
    expect(sealedCharge([positiveFee], status)).toEqual({ reason: "cost_above_rate_card" });
  }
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

test("compares positive token usage at the ledger's whole-microdollar precision", () => {
  expect(sealedCharge([report.replace("0.000021", "0.000021999")])).toEqual({ micros: 21, exceedsLimits: false });
  expect(sealedCharge([report.replace("0.000021", "0.000020999")])).toEqual({ reason: "cost_below_rate_card" });
});

test("reports the failed check using only fixed reasons and recognized field names", () => {
  for (const [value, rejection] of [
    ["   ", { reason: "empty_report" }],
    [report + ",prompt=100", { reason: "duplicate_field", field: "prompt" }],
    [report + ",private-name=private-value", { reason: "unknown_field" }],
    [report + ",web_search_calls=1", { reason: "expected_zero", field: "web_search_calls" }],
    [report + ",other_cost_usd=0.000000001", { reason: "expected_zero", field: "other_cost_usd" }],
    [report + ",cached_prompt_tokens=1", { reason: "missing_field", field: "uncached_prompt_tokens" }],
    [report + ",uncached_prompt_tokens=100", { reason: "missing_field", field: "cached_prompt_tokens" }],
    [report + ",cached_prompt_tokens=101,uncached_prompt_tokens=0", { reason: "cache_total_mismatch" }],
    [report + ",cached_prompt_tokens=X,uncached_prompt_tokens=0", { reason: "invalid_count", field: "cached_prompt_tokens" }],
    [report + ",cached_prompt_tokens=0,uncached_prompt_tokens=X", { reason: "invalid_count", field: "uncached_prompt_tokens" }],
    [report.replace("total=110", "total=111"), { reason: "token_total_mismatch" }],
    [report.replace("total=110", "total=X"), { reason: "invalid_count", field: "total" }],
    [report.replace("completion=10", "completion=X"), { reason: "invalid_count", field: "completion" }],
    [report.replace(SEALED_MODEL, "private-value"), { reason: "model_mismatch" }],
    [report.replace(SEALED_MODEL, ""), { reason: "empty_field", field: "model" }],
    [report.replace(`,model=${SEALED_MODEL}`, ""), { reason: "missing_field", field: "model" }],
    [report.replace(",cost_usd=0.000021", ""), { reason: "missing_field", field: "cost_usd" }],
    [report.replace("0.000021", "0.000022"), { reason: "cost_above_rate_card" }],
    [report.replace("0.000021", "0.000020"), { reason: "cost_below_rate_card" }],
    [report.replace("0.000021", "NaN"), { reason: "invalid_amount", field: "cost_usd" }],
    [report.replace("0.000021", "0.0000210001"), { reason: "invalid_amount", field: "cost_usd" }],
    [report.replace("cost_usd=", "cost_usd=="), { reason: "malformed_field" }],
    [report.replace("0.000021", "15000"), { reason: "cost_out_of_range" }],
  ] as const) {
    expect(sealedCharge([value])).toEqual(rejection);
  }
  for (const badCount of ["-100", "1e2", "100.0", "9007199254740992"]) {
    expect(sealedCharge([report.replace("100", badCount)])).toEqual({ reason: "invalid_count", field: "prompt" });
  }
});

test("multiple values remain unbillable even when a joined report would be valid", () => {
  expect(sealedCharge([])).toEqual({ reason: "missing_report" });
  expect(sealedCharge([report, report])).toEqual({ reason: "multiple_reports", shape: "identical" });
  expect(sealedCharge(report.split(","))).toEqual({ reason: "multiple_reports", shape: "split_fields" });
  expect(sealedCharge([report, "private-value"])).toEqual({ reason: "multiple_reports", shape: "distinct" });
});

// https://github.com/tinfoilsh/inference/blob/v0.1.21/sidecar/main.go#L732-L760
const gateway = { maxOutput: SEALED_MAX_OUTPUT, allowCounts: true };
const counts = "prompt=74,completion=53,total=127";
const withCache = "prompt=11,completion=3,total=14,cached_prompt_tokens=5,uncached_prompt_tokens=6";
const model = ",model=gpt-oss-120b";

test.each(["", model])("only an eligible gateway response can use sidecar counts with suffix '%s'", suffix => {
  expect(sealedCharge([counts + suffix], 200, gateway)).toEqual({ micros: 42, exceedsLimits: false });
  expect(sealedCharge([withCache + suffix], 200, gateway)).toEqual({ micros: 3, exceedsLimits: false });
  for (const value of [counts + suffix, withCache + suffix]) {
    expect(sealedCharge([value])).toEqual({ reason: "missing_field", field: suffix ? "cost_usd" : "model" });
    expect(sealedCharge([value], 200, { ...gateway, allowCounts: false })).toHaveProperty("reason");
  }
});

test("gateway receipts can reorder fields or supply a complete quote", () => {
  expect(sealedCharge(["total=14, uncached_prompt_tokens=6,completion=3,cached_prompt_tokens=5,prompt=11"], 200, gateway))
    .toEqual({ micros: 3, exceedsLimits: false });
  expect(sealedCharge([report], 200, gateway)).toEqual({ micros: 21, exceedsLimits: false });
});

test("the gateway checks the output limit independently of receipt format", () => {
  const over = { reason: "output_limit_exceeded" } as const;
  expect(sealedCharge([counts], 200, { maxOutput: 52, allowCounts: true })).toEqual(over);
  expect(sealedCharge([counts + model], 200, { maxOutput: 52, allowCounts: true })).toEqual(over);
  for (const allowCounts of [true, false]) {
    expect(sealedCharge([report], 200, { maxOutput: 9, allowCounts })).toEqual(over);
    expect(sealedCharge([report], 200, { maxOutput: 10, allowCounts })).toEqual({ micros: 21, exceedsLimits: false });
  }
});

test("gateway billing never ignores a model mismatch, fee or invalid quote", () => {
  expect(sealedCharge([counts + ",model=other"], 200, gateway)).toEqual({ reason: "model_mismatch" });
  for (const value of [
    counts + ",model=", counts + model + model, counts + model + ",cost_usd=invalid",
    counts + model + ",web_search_calls=0", counts + model + ",other_cost_usd=0", counts + model + ",another_fee=0",
    counts + ",cost_usd=0.0000429", counts + ",other_cost_usd=0",
    counts + ",web_search_calls=1", counts + ",another_fee=0", report.replace(SEALED_MODEL, "other"),
    report.replace("0.000021", "0.000020"), report.replace("0.000021", "0.000022"),
    report + ",web_search_calls=1", report + ",other_cost_usd=0.01",
  ]) expect(sealedCharge([value], 200, gateway)).toHaveProperty("reason");
});

test.each(["", model])("gateway counts with suffix '%s' must describe one bounded successful generation", suffix => {
  for (const value of [
    "prompt=74,completion=53", "prompt=74,total=127", "completion=53,total=127",
    "prompt=0,completion=0,total=0", "prompt=1,completion=0,total=1", "prompt=0,completion=1,total=1",
    "prompt=1,completion=1025,total=1026", "prompt=131072,completion=1,total=131073",
    "prompt=9007199254740990,completion=1,total=9007199254740991",
    counts + ",prompt=74", counts.replace("74", "074"), counts.replace("53", "-1"), counts.replace("127", "128"),
    counts + ",cached_prompt_tokens=1", counts + ",uncached_prompt_tokens=73",
    withCache.replace("=6", "=7"), withCache.replace("=5", "=5.0"),
  ]) expect(sealedCharge([value + suffix], 200, gateway)).toHaveProperty("reason");
  const receipt = counts + suffix;
  for (const status of [201, 204, 302, 400, 412, 503]) {
    expect(sealedCharge([receipt], status, gateway)).toHaveProperty("reason");
  }
  expect(sealedCharge([receipt, receipt], 200, gateway)).toEqual({ reason: "multiple_reports", shape: "identical" });
  expect(sealedCharge(receipt.split(","), 200, gateway)).toEqual({ reason: "multiple_reports", shape: "split_fields" });
  expect(sealedCharge(["prompt=130048,completion=1024,total=131072" + suffix], 200, gateway))
    .toEqual({ micros: 20121, exceedsLimits: false });
});
