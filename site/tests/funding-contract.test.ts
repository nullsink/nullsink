import { afterEach, describe, expect, test } from "bun:test";
import { isValidTokenFormat } from "../../core/src/token-format";
import { getBalance, getOrderStatus, getRails, requestFundingJson, requestQuote, type ApiFailure } from "../src/lib/fund/contracts";
import {
  ambiguousQuoteMessage,
  asFailure,
  balanceFailureMessage,
  formatTimeLeft,
  quoteFailureMessage,
  quoteOutcomeIsAmbiguous,
  recoveryStatusDetail,
  serviceFailureMessage,
  statusDetail,
} from "../src/lib/fund/presentation";
import { canRequestReplacement, formatFundingFeePercent, fundingAmountPresets, fundingPricePreview, parseCreditAmount, paymentAmountRelation, paymentBalanceOutcome } from "../src/lib/fund/state";
import { generateToken, hashToken, maskToken } from "../src/lib/fund/token";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function json(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

describe("local bearer-key contract", () => {
  test("generated keys use the canonical format and server-compatible SHA-256", async () => {
    for (let index = 0; index < 50; index++) {
      const token = generateToken();
      expect(isValidTokenFormat(token)).toBe(true);
      expect(await hashToken(token)).toBe(new Bun.CryptoHasher("sha256").update(token).digest("hex"));
    }
  });

  test("masked keys preserve their exact visual length and identifying edges", () => {
    const token = generateToken();
    const masked = maskToken(token);
    expect(masked.length).toBe(token.length);
    expect(masked.slice(0, 6)).toBe("0sink_");
    expect(masked.slice(-4)).toBe(token.slice(-4));
    expect(masked.slice(6, -4)).toBe("•".repeat(token.length - 10));
  });
});

describe("funding API boundary", () => {
  test("rails and configured purchase limits are accepted only as one valid contract", async () => {
    globalThis.fetch = (() => Promise.resolve(json({
      default: "monero",
      purchase: { min_usd: 5, max_usd: 250, markup_multiplier: 1.1 },
      rails: [
        { name: "monero", unit: "XMR", confirmations: 10 },
        { name: "bitcoin", unit: "BTC", confirmations: 3 },
      ],
    }))) as typeof fetch;

    expect(await getRails()).toEqual({
      default: "monero",
      purchase: { min_usd: 5, max_usd: 250, markup_multiplier: 1.1 },
      rails: [
        { name: "monero", unit: "XMR", confirmations: 10 },
        { name: "bitcoin", unit: "BTC", confirmations: 3 },
      ],
    });

    globalThis.fetch = (() => Promise.resolve(json({
      default: "monero",
      rails: [{ name: "monero", unit: "XMR", confirmations: 10 }],
    }))) as typeof fetch;
    expect(getRails()).rejects.toMatchObject({ kind: "invalid_response" });

    globalThis.fetch = (() => Promise.resolve(json({
      default: "monero",
      purchase: { min_usd: 5, max_usd: 250, markup_multiplier: 0.9 },
      rails: [{ name: "monero", unit: "XMR", confirmations: 10 }],
    }))) as typeof fetch;
    expect(getRails()).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("quote and zero-confirmation status requests carry only the derived hash plus order-scoping data", async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ path: String(input), init });
      if (String(input) === "/buy") return Promise.resolve(json({
        pay_to: "bc1q-test-address",
        pay_uri: "bitcoin:bc1q-test-address?amount=0.00010000",
        amount: "0.00010000",
        unit: "BTC",
        rate_usd: 100_000,
        confirmations_required: 3,
        expires_at: Date.now() + 60_000,
      }));
      return Promise.resolve(json({ state: "confirming", confirmations: 0, required: 3, received: "0.00010000", expected: "0.00010000", unit: "BTC" }));
    }) as typeof fetch;

    const hash = "a".repeat(64);
    await requestQuote(hash, 10, "bitcoin");
    expect(await getOrderStatus(hash, "bc1q-test-address")).toMatchObject({ state: "confirming", confirmations: 0 });

    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ hash, credit_usd: 10, rail: "bitcoin" });
    expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({ hash, address: "bc1q-test-address" });
    expect(requests.every((request) => request.init?.cache === "no-store")).toBe(true);
    expect(requests.every((request) => request.init?.signal instanceof AbortSignal)).toBe(true);
    expect(JSON.stringify(requests)).not.toContain("0sink_");
  });

  test("recovery status is hash-only and accepts a known open-order expiry", async () => {
    let captured: RequestInit | undefined;
    const expiresAt = Date.now() + 60_000;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      captured = init;
      return Promise.resolve(json({
        state: "waiting",
        confirmations: 0,
        required: 3,
        received: "0.00000000",
        expected: "0.00010000",
        unit: "BTC",
        expires_at: expiresAt,
      }));
    }) as typeof fetch;

    const hash = "d".repeat(64);
    expect(await getOrderStatus(hash)).toMatchObject({ state: "waiting", expires_at: expiresAt });
    expect(JSON.parse(String(captured?.body))).toEqual({ hash });
  });

  test("the shared request deadline aborts and classifies a stalled response", async () => {
    let aborts = 0;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      signal?.addEventListener("abort", () => {
        aborts += 1;
        reject(new Error("aborted"));
      }, { once: true });
    })) as typeof fetch;

    await expect(requestFundingJson("/rails", { cache: "no-store" }, 5)).rejects.toMatchObject({
      kind: "network",
      code: "timeout",
    });
    expect(aborts).toBe(1);
  });

  test("the raw key crosses only the balance header and the response is not cached", async () => {
    let captured: RequestInit | undefined;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      captured = init;
      return Promise.resolve(json({ balance_usd: 12.345678 }));
    }) as typeof fetch;

    const token = generateToken();
    expect(await getBalance(token)).toBe(12.345678);
    expect(captured?.headers).toEqual({ accept: "application/json", "x-api-key": token });
    expect(captured?.cache).toBe("no-store");
  });

  test("unsafe wallet URLs and malformed response values fail closed", async () => {
    globalThis.fetch = (() => Promise.resolve(json({
      pay_to: "address",
      pay_uri: "javascript:alert(1)",
      amount: "1.0",
      unit: "XMR",
      rate_usd: 150,
      confirmations_required: 10,
      expires_at: Date.now() + 60_000,
    }))) as typeof fetch;
    expect(requestQuote("b".repeat(64), 10, "monero")).rejects.toMatchObject({ kind: "invalid_response" });

    globalThis.fetch = (() => Promise.resolve(json({
      pay_to: "shown-address",
      pay_uri: "monero:different-address?tx_amount=1.0",
      amount: "1.0",
      unit: "XMR",
      rate_usd: 150,
      confirmations_required: 10,
      expires_at: Date.now() + 60_000,
    }))) as typeof fetch;
    expect(requestQuote("b".repeat(64), 10, "monero")).rejects.toMatchObject({ kind: "invalid_response" });

    globalThis.fetch = (() => Promise.resolve(json({
      pay_to: "address",
      pay_uri: "bitcoin:address?amount=1.0",
      amount: "1.0",
      unit: "XMR",
      rate_usd: 150,
      confirmations_required: 10,
      expires_at: Date.now() + 60_000,
    }))) as typeof fetch;
    expect(requestQuote("b".repeat(64), 10, "monero")).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("contradictory payment progress fails closed", async () => {
    globalThis.fetch = (() => Promise.resolve(json({
      state: "waiting",
      received: "0.100000000000",
      expected: "0.100000000000",
      unit: "XMR",
      confirmations: 0,
      required: 10,
    }))) as typeof fetch;
    expect(getOrderStatus("c".repeat(64))).rejects.toMatchObject({ kind: "invalid_response" });
  });
});

describe("money-safe local state rules", () => {
  test("quick amounts stay restrained and inside the live purchase range", () => {
    expect(fundingAmountPresets(5, 2_000)).toEqual([10, 25, 50, 100]);
    expect(fundingAmountPresets(20, 40)).toEqual([25]);
    expect(fundingAmountPresets(51, 2_000)).toEqual([100]);
    expect(fundingAmountPresets(101, 2_000)).toEqual([]);
    expect(fundingAmountPresets(Number.NaN, 50)).toEqual([]);
  });

  test("amounts are never silently rounded and must stay within live limits", () => {
    expect(parseCreditAmount("10", 2, 100)).toBe(10);
    expect(parseCreditAmount("10.25", 2, 100)).toBe(10.25);
    expect(parseCreditAmount("10.005", 2, 100)).toBeNull();
    expect(parseCreditAmount("1.99", 2, 100)).toBeNull();
    expect(parseCreditAmount("100.01", 2, 100)).toBeNull();
  });

  test("the funding price preview derives a cents-consistent service fee from live terms", () => {
    expect(fundingPricePreview(10, 1.1)).toEqual([10, 1, 11]);
    expect(fundingPricePreview(5, 1)).toEqual([5, 0, 5]);
    expect(fundingPricePreview(10.01, 1.125)).toEqual([10.01, 1.25, 11.26]);
  });

  test("the visible service fee percentage comes from the live multiplier", () => {
    expect(formatFundingFeePercent(1)).toBe("0%");
    expect(formatFundingFeePercent(1.1)).toBe("10%");
    expect(formatFundingFeePercent(1.125)).toBe("12.5%");
  });

  test("a replacement quote is possible only after expiry plus a successful waiting status", () => {
    expect(canRequestReplacement({ expired: true, paymentSeen: false, statusReadFailed: false, status: "waiting" })).toBe(true);
    for (const status of [undefined, "detected", "confirming", "finalizing", "closed"] as const) {
      expect(canRequestReplacement({ expired: true, paymentSeen: false, statusReadFailed: false, status })).toBe(false);
    }
    expect(canRequestReplacement({ expired: false, paymentSeen: false, statusReadFailed: false, status: "waiting" })).toBe(false);
    expect(canRequestReplacement({ expired: true, paymentSeen: true, statusReadFailed: false, status: "waiting" })).toBe(false);
    expect(canRequestReplacement({ expired: true, paymentSeen: false, statusReadFailed: true, status: "waiting" })).toBe(false);
  });

  test("a closed order with no visible balance keeps checking across the credit-delivery gap", () => {
    expect(paymentBalanceOutcome({ confirmationObserved: false, state: "closed", balance: null })).toBe("keep-checking");
    expect(paymentBalanceOutcome({ confirmationObserved: true, state: "finalizing", balance: null })).toBe("keep-checking");
    expect(paymentBalanceOutcome({ confirmationObserved: true, state: "finalizing", balance: 10 })).toBe("confirmed");
    expect(paymentBalanceOutcome({ confirmationObserved: false, state: "closed", balance: 10 })).toBe("closed-with-balance");
  });

  test("partial and overpayments are classified from verbatim coin amounts without float math", () => {
    expect(paymentAmountRelation("0.000000000000", "0.100000000000")).toBe("none");
    expect(paymentAmountRelation("0.099999999999", "0.100000000000")).toBe("partial");
    expect(paymentAmountRelation("0.100000000000", "0.1")).toBe("exact");
    expect(paymentAmountRelation("10.000000000001", "9.999999999999")).toBe("over");
    expect(paymentAmountRelation("invalid", "1.0")).toBeNull();
  });
});

describe("funding presentation decisions", () => {
  const failure = (kind: ApiFailure["kind"], code: string, retryAfterSec?: number): ApiFailure => ({
    kind,
    code,
    status: kind === "rate_limited" ? 429 : 0,
    retryAfterSec,
  });

  test("unknown exceptions become network failures without obscuring typed failures", () => {
    const typed = failure("rate_limited", "busy_try_later", 12);
    expect(asFailure(typed)).toBe(typed);
    expect(asFailure(new Error("offline"))).toEqual({ kind: "network", status: 0, code: "network" });
  });

  test("only indeterminate quote outcomes enter recovery", () => {
    expect(quoteOutcomeIsAmbiguous(failure("network", "timeout"))).toBe(true);
    expect(quoteOutcomeIsAmbiguous(failure("invalid_response", "invalid_response"))).toBe(true);
    expect(quoteOutcomeIsAmbiguous(failure("rate_limited", "busy_try_later"))).toBe(false);
    for (const code of ["rate_unavailable", "busy_try_later", "wallet_unavailable", "unknown_rail", "invalid_amount"]) {
      expect(quoteOutcomeIsAmbiguous(failure("server", code))).toBe(false);
    }
    expect(ambiguousQuoteMessage(failure("network", "timeout"))).toContain("may have created an order");
  });

  test("definitive quote and service failures give bounded next actions", () => {
    expect(quoteFailureMessage(failure("server", "rate_unavailable"))).toContain("No payment address was created");
    expect(quoteFailureMessage(failure("server", "invalid_amount"))).toContain("outside");
    expect(serviceFailureMessage(failure("network", "timeout"))).toContain("Nothing was automatically retried");
    expect(balanceFailureMessage(failure("network", "network"), "finalizing")).toContain("Payment confirmed");
    expect(balanceFailureMessage(failure("network", "network"), "closed")).toContain("order is closed");
  });

  test("status copy distinguishes recovery, amount relation, and elapsed time", () => {
    expect(formatTimeLeft(1)).toBe("1m");
    expect(formatTimeLeft(61 * 60_000)).toBe("1h 1m");
    expect(recoveryStatusDetail({ state: "waiting" }, true)).toContain("If you did not pay");
    expect(recoveryStatusDetail({ state: "closed" }, null)).toContain("not a receipt");
    expect(statusDetail({ state: "confirming", received: "0.5", expected: "1", unit: "XMR" })).toContain("less than the quoted amount");
    expect(statusDetail({ state: "closed" })).toContain("no longer open");
  });
});
