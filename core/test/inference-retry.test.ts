import { expect, spyOn, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import { byteBoundHold } from "../src/hold";
import { hashToken, openDb } from "../src/ledger/db";
import { localMeteringLedger } from "../src/ledger/port";
import { requiredPricedModel } from "./support/priced-model";
import { OPENAI_MODEL } from "./support/openai-fixture";

const INITIAL_BALANCE = 1_000_000_000;
const TOKEN = "pr_retry_contract";
const ERROR_BODY = JSON.stringify({ error: { type: "api_error", message: "Synthetic provider detail" } });
const RETRY_AFTER = "Wed, 16 Sep 2026 12:00:00 GMT";
const apis = [
  { name: "Anthropic Messages", path: "/v1/messages", body: { model: "claude-opus-4-8", max_tokens: 16 } },
  { name: "OpenAI Chat", path: "/v1/chat/completions", body: { model: OPENAI_MODEL, max_completion_tokens: 16 } },
  { name: "OpenAI Responses", path: "/v1/responses", body: { model: OPENAI_MODEL, max_output_tokens: 16 } },
  { name: "Tinfoil Chat", path: "/v1/chat/completions", body: { model: requiredPricedModel("tinfoil"), max_completion_tokens: 16 } },
];

type ErrorCase = {
  status: number;
  hint?: string;
  retry: "true" | "false";
  body?: string;
  masked?: boolean;
};

const opposingHints: ErrorCase[] = [
  { status: 400, hint: "true", retry: "true" },
  { status: 422, hint: "true", retry: "true" },
  { status: 408, hint: "false", retry: "false" },
  { status: 409, hint: "false", retry: "false" },
  { status: 429, hint: "false", retry: "false" },
  { status: 500, hint: "false", retry: "false" },
  { status: 529, hint: "false", retry: "false" },
];
// Both SDKs recognize only exact true/false values. Empty, case-changed, combined and other invalid
// values must use the status fallback instead of being treated as a truthy string or relayed unchanged.
const fallbackStatuses: Array<[number, "true" | "false"]> = [
  [400, "false"], [408, "true"], [409, "true"], [422, "false"],
  [429, "true"], [500, "true"], [529, "true"],
];
const fallbackCases: ErrorCase[] = fallbackStatuses.flatMap(([status, retry]) => [undefined, "", "TRUE", "False", "false, true", "1"].map((hint) => ({
  status, retry, hint,
})));
const terminalOverrides: ErrorCase[] = [
  ...[401, 402, 403, 407].map((status) => ({ status, hint: "true", retry: "false" as const, masked: true })),
  { status: 429, hint: "true", retry: "false", masked: true, body: JSON.stringify({ error: { code: "insufficient_quota", message: "Synthetic private account detail" } }) },
  { status: 500, hint: "true", retry: "false", masked: true, body: JSON.stringify({ error: { type: "authentication_error", message: "Synthetic private account detail" } }) },
  { status: 404, hint: "true", retry: "false" },
  { status: 400, hint: "true", retry: "false", body: JSON.stringify({ error: { code: "model_not_found", message: "Synthetic unavailable model" } }) },
];

for (const api of apis) {
  for (const stream of [false, true]) {
    test(`${api.name}: ${stream ? "streaming-request" : "buffered"} HTTP errors preserve retry advice, refunds and terminal overrides`, async () => {
      const logs = spyOn(console, "error").mockImplementation(() => {});
      const store = openDb(":memory:");
      const hash = hashToken(TOKEN);
      store.credit(hash, INITIAL_BALANCE);
      let current: ErrorCase;
      let forwards = 0;
      const providerConfig = { apiKey: "synthetic-provider-key", baseUrl: "https://unused.invalid", estimateHold: byteBoundHold };
      const handler = createProxyHandler({
        anthropic: { ...providerConfig, version: "2023-06-01" },
        openai: providerConfig,
        tinfoil: providerConfig,
        upstreamTimeoutMs: 1000,
        maxMessagesBodyBytes: 33_554_432,
        balances: localMeteringLedger(store),
        upstreamFetch: (async () => {
          forwards++;
          return new Response(current.body ?? ERROR_BODY, {
            status: current.status,
            headers: {
              "content-type": "application/json",
              "retry-after": RETRY_AFTER,
              "retry-after-ms": "12000",
              ...(current.hint === undefined ? {} : { "x-should-retry": current.hint }),
            },
          });
        }) as unknown as typeof fetch,
      });
      try {
        for (const fixture of [...opposingHints, ...fallbackCases, ...terminalOverrides]) {
          current = fixture;
          const label = `${fixture.status}, hint=${JSON.stringify(fixture.hint)}, masked=${!!fixture.masked}`;
          const beforeForwards = forwards;
          const response = await handler(new Request(`https://proxy.invalid${api.path}`, {
            method: "POST",
            headers: { "x-api-key": TOKEN, "content-type": "application/json" },
            body: JSON.stringify({
              ...api.body, stream,
              ...(api.path === "/v1/responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }),
            }),
          }));
          expect(response.status, label).toBe(fixture.masked ? 503 : fixture.status);
          expect(response.headers.get("x-should-retry"), label).toBe(fixture.retry);
          expect(response.headers.get("retry-after"), label).toBe(fixture.masked ? null : RETRY_AFTER);
          expect(response.headers.get("retry-after-ms"), label).toBe(fixture.masked ? null : "12000");
          const body = await response.text();
          if (fixture.masked) {
            expect(body, label).toContain("service_unavailable");
            expect(body, label).not.toContain("Synthetic");
          } else {
            expect(body, label).toBe(fixture.body ?? ERROR_BODY);
          }
          expect(forwards - beforeForwards, label).toBe(1); // The proxy advises the caller; it does not retry.
          expect(store.getBalance(hash), label).toBe(INITIAL_BALANCE);
          expect(store.db.query("SELECT COUNT(*) AS n FROM holds").get(), label).toEqual({ n: 0 });
        }
      } finally {
        store.db.close();
        logs.mockRestore();
      }
    });
  }
}
