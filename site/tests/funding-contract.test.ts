import { afterEach, describe, expect, test } from "bun:test";
import { isValidTokenFormat } from "../../core/src/token-format";
import { asFailure, getBalance, getOrderStatus, getRails, requestFundingJson, requestQuote, type ApiFailure, type OrderSelector, type OrderStatus } from "../src/lib/fund/contracts";
import {
  ambiguousQuoteMessage,
  balanceFailureMessage,
  formatTimeLeft,
  paymentAmountDisplay,
  quoteFailureMessage,
  quoteOutcomeIsAmbiguous,
  recoveryStatusDetail,
  recoveryStatusFailureMessage,
  serviceFailureMessage,
  statusDetail,
  statusFailureMessage,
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
  test("discovery exposes numeric and HTTP-date Retry-After for its refresh scheduler", async () => {
    for (const header of ["20", new Date(Date.now() + 30_000).toUTCString()]) {
      globalThis.fetch = (() => Promise.resolve(json({ error: "rate_limited" }, {
        status: 429, headers: { "retry-after": header },
      }))) as typeof fetch;
      const failed = await getRails().catch((failure: ApiFailure) => failure);
      expect(failed).toMatchObject({ kind: "rate_limited", status: 429 });
      const seconds = (failed as ApiFailure).retryAfterSec!;
      expect(seconds).toBeGreaterThanOrEqual(header === "20" ? 20 : 29);
      expect(seconds).toBeLessThanOrEqual(header === "20" ? 20 : 30);
    }
  });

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
        { name: "monero", unit: "XMR", confirmations: 10, payment_kind: "address" },
        { name: "bitcoin", unit: "BTC", confirmations: 3, payment_kind: "address" },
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

describe("Lightning funding contracts", () => {
  const hash = "e".repeat(64);
  const ref = "f".repeat(64);
  const invoice = `lnbcrt20010n1${"q".repeat(372)}`;
  const quote = {
    payment_kind: "lightning_invoice",
    payment_ref: ref,
    pay_to: invoice,
    pay_uri: `lightning:${invoice}`,
    amount: "0.00002001000",
    unit: "BTC",
    rate_usd: 100_000,
    confirmations_required: 0,
    expires_at: 1_800_000_000_000,
  };
  const pending = {
    state: "waiting",
    rail: "lightning",
    payment_kind: "lightning_invoice",
    payment_ref: ref,
    confirmations: 0,
    required: 0,
    received: "0.00000000000",
    expected: quote.amount,
    unit: "BTC",
    expires_at: quote.expires_at,
  };
  const rails = {
    default: "monero",
    purchase: { min_usd: 2, max_usd: 100, markup_multiplier: 1.1 },
    rails: [
      { name: "monero", unit: "XMR", confirmations: 10 },
      { name: "bitcoin", unit: "BTC", confirmations: 3, payment_kind: "address", available: true },
      { name: "lightning", unit: "BTC", confirmations: 0, payment_kind: "lightning_invoice", available: false },
    ],
  };
  const respond = (body: unknown) => {
    globalThis.fetch = (() => Promise.resolve(json(body))) as typeof fetch;
  };

  test("known legacy on-chain kinds normalize alongside explicit unavailable Lightning", async () => {
    respond(rails);
    expect((await getRails()).rails).toEqual([
      { ...rails.rails[0], payment_kind: "address" }, rails.rails[1], rails.rails[2],
    ]);
    for (const patch of [
      { payment_kind: undefined }, { payment_kind: "address" }, { payment_kind: null },
      { available: undefined }, { available: "false" }, { confirmations: 1 },
      { unit: "XMR" }, { name: "unknown" }, { name: "constructor" },
    ]) {
      respond({ ...rails, rails: [rails.rails[0], { ...rails.rails[2], ...patch }] });
      await expect(getRails()).rejects.toMatchObject({ kind: "invalid_response" });
    }
    respond({ ...rails, rails: [{ ...rails.rails[0], payment_kind: "lightning_invoice" }] });
    await expect(getRails()).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("invoice quote keeps exact wallet instructions and payment hash", async () => {
    respond(quote);
    expect(await requestQuote(hash, 2, "lightning")).toEqual(quote);
    // LND uses tbs for signet, distinct from testnet's tb prefix.
    for (const network of ["bc", "tb", "tbs", "bcrt"]) {
      const payTo = `ln${network}20010n1${"q".repeat(372)}`;
      respond({ ...quote, pay_to: payTo, pay_uri: `lightning:${payTo}` });
      expect((await requestQuote(hash, 2, "lightning")).pay_to).toBe(payTo);
    }
    const prefix = "lnbcrt20010n1";
    const longestInvoice = prefix + "q".repeat(8_192 - prefix.length);
    respond({ ...quote, pay_to: longestInvoice, pay_uri: `lightning:${longestInvoice}` });
    expect((await requestQuote(hash, 2, "lightning")).pay_to).toHaveLength(8_192);
    respond({ ...quote, pay_to: longestInvoice + "q", pay_uri: `lightning:${longestInvoice}q` });
    await expect(requestQuote(hash, 2, "lightning")).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("malformed invoice boundaries and wallet substitutions fail closed", async () => {
    for (const patch of [
      { payment_kind: undefined }, { payment_kind: "address" },
      { payment_ref: undefined }, { payment_ref: "f".repeat(63) }, { payment_ref: ref + "f" },
      { payment_ref: ref.toUpperCase() }, { payment_ref: ref + "\n" },
      { pay_uri: `lightning:${invoice}?amount=0.1` }, { pay_uri: `lightning:${invoice}#fragment` },
      { pay_uri: `lightning:${invoice}q` }, { pay_uri: `https://example.com/${invoice}` },
      { pay_uri: `LIGHTNING:${invoice}` }, { pay_uri: `lightning:${invoice.toUpperCase()}` },
      { confirmations_required: 1 }, { expires_at: 0 }, { expires_at: 1.5 },
      { expires_at: Number.MAX_SAFE_INTEGER + 1 }, { amount: "0" }, { unit: "XMR" },
    ]) {
      respond({ ...quote, ...patch });
      await expect(requestQuote(hash, 2, "lightning")).rejects.toMatchObject({ kind: "invalid_response" });
    }
    for (const bad of [
      "", "lnbc1" + "q".repeat(372), "lno1" + "q".repeat(372),
      invoice.toUpperCase(), invoice + "\n", invoice + " ", invoice + "?amount=1", invoice + "i",
      "lnbcrt0n1" + "q".repeat(372), "lnbcrt20010n1qq", "lnunknown20010n1" + "q".repeat(372),
    ]) {
      respond({ ...quote, pay_to: bad, pay_uri: `lightning:${bad}` });
      await expect(requestQuote(hash, 2, "lightning")).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  test("on-chain quotes retain legacy compatibility and reject wrong kinds", async () => {
    const addressQuote = {
      pay_to: "bc1q-test-address", pay_uri: "bitcoin:bc1q-test-address?amount=0.00002001",
      amount: "0.00002001", unit: "BTC", rate_usd: 100_000,
      confirmations_required: 3, expires_at: quote.expires_at,
    };
    respond(addressQuote);
    expect((await requestQuote(hash, 2, "bitcoin")).payment_kind).toBe("address");
    for (const patch of [
      { payment_kind: "lightning_invoice" }, { payment_kind: "unknown" }, { payment_ref: ref },
      { pay_to: "x".repeat(129), pay_uri: `bitcoin:${"x".repeat(129)}?amount=0.00002001` },
    ]) {
      respond({ ...addressQuote, ...patch });
      await expect(requestQuote(hash, 2, "bitcoin")).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  test("Lightning status uses only hash and exact payment reference in its POST body", async () => {
    let captured: RequestInit | undefined;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      captured = init;
      return Promise.resolve(json({ ...pending, state: "detected" }));
    }) as typeof fetch;
    expect(await getOrderStatus(hash, { payment_ref: ref })).toMatchObject({
      state: "detected", payment_kind: "lightning_invoice", received: "0.00000000000",
    });
    expect(JSON.parse(String(captured?.body))).toEqual({ hash, payment_ref: ref });
    expect(String(captured?.body)).not.toContain(invoice);
    expect(captured?.cache).toBe("no-store");
  });

  test("conflicting or malformed selectors are rejected before making a request", async () => {
    let requests = 0;
    globalThis.fetch = (() => { requests++; return Promise.resolve(json(pending)); }) as typeof fetch;
    for (const selector of [
      { payment_ref: ref, address: "bc1q-test-address" }, { payment_ref: "x" },
      { payment_ref: ref + "\n" }, { address: "x".repeat(129) },
    ]) {
      await expect(getOrderStatus(hash, selector as OrderSelector)).rejects.toMatchObject({ kind: "invalid_response" });
    }
    expect(requests).toBe(0);
  });

  test("invoice statuses reject identity, kind, and false confirmation mismatches", async () => {
    for (const patch of [
      { rail: undefined }, { rail: "bitcoin" }, { payment_kind: undefined }, { payment_kind: "address" },
      { payment_ref: undefined }, { payment_ref: "a".repeat(64) },
      { required: 1 }, { confirmations: 1 }, { received: quote.amount },
      { expected: undefined }, { expires_at: undefined }, { expires_at: 0 }, { unit: "XMR" },
      { state: "confirming" }, { state: "finalizing", received: quote.amount },
    ]) {
      respond({ ...pending, ...patch });
      await expect(getOrderStatus(hash, { payment_ref: ref })).rejects.toMatchObject({ kind: "invalid_response" });
    }
    respond(pending);
    await expect(getOrderStatus(hash, "bc1q-test-address")).rejects.toMatchObject({ kind: "invalid_response" });
    respond({ state: "waiting", unit: "BTC" });
    await expect(getOrderStatus(hash, { payment_ref: ref })).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("legacy recovery is replaceable only when the response identifies an on-chain rail", async () => {
    const oldStatus = { state: "waiting", unit: "BTC", expires_at: 1 };
    respond(oldStatus);
    const unknown = await getOrderStatus(hash);
    expect(unknown.payment_kind).toBeUndefined();
    expect(canRequestReplacement({ paymentKind: unknown.payment_kind, expired: true,
      paymentSeen: false, statusReadFailed: false, status: unknown.state })).toBe(false);
    respond({ ...oldStatus, rail: "bitcoin" });
    const known = await getOrderStatus(hash);
    expect(known.payment_kind).toBe("address");
    expect(canRequestReplacement({ paymentKind: known.payment_kind, expired: true,
      paymentSeen: false, statusReadFailed: false, status: known.state })).toBe(true);
    respond({ ...oldStatus, rail: "lightning" });
    await expect(getOrderStatus(hash)).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("expired invoices never authorize replacement and closed status stays opaque", async () => {
    respond({ ...pending, expires_at: 1 });
    const expired = await getOrderStatus(hash);
    expect(canRequestReplacement({ paymentKind: expired.payment_kind, expired: true,
      paymentSeen: false, statusReadFailed: false, status: expired.state })).toBe(false);
    respond({ state: "closed" });
    expect(await getOrderStatus(hash, { payment_ref: ref })).toEqual({ state: "closed" });
    expect(paymentBalanceOutcome({ confirmationObserved: false, state: "closed", balance: null })).toBe("keep-checking");
    expect(paymentBalanceOutcome({ confirmationObserved: false, state: "closed", balance: 10 })).toBe("closed-with-balance");
    respond({ state: "closed", payment_ref: ref });
    await expect(getOrderStatus(hash, { payment_ref: ref })).rejects.toMatchObject({ kind: "invalid_response" });
  });

  test("Lightning progress and recovery copy avoid confirmations and replacement advice", () => {
    for (const state of ["waiting", "detected"] as const) {
      const status = { ...pending, state } as OrderStatus;
      expect(statusDetail(status)).not.toMatch(/confirmations?|blocks?/i);
      // Waiting detail survives the expiry timer; it must not invite payment after instructions expire.
      expect(statusDetail(status)).not.toContain("Pay this");
      expect(statusDetail(status)).toMatch(/do not resend/i);
      expect(recoveryStatusDetail(status, true)).not.toMatch(/confirmations?|blocks?|action below/i);
    }
    expect(statusDetail({ ...pending, state: "detected" } as OrderStatus)).toContain("in progress");
    expect(recoveryStatusDetail({ ...pending, state: "waiting" } as OrderStatus, true)).toContain("do not send another payment");
    expect(recoveryStatusDetail({ state: "waiting" }, true)).not.toContain("action below");
    expect(recoveryStatusDetail({ state: "closed", payment_kind: "lightning_invoice" }, null)).toContain("not a receipt");
    expect(statusDetail({ state: "closed", payment_kind: "lightning_invoice" })).toContain("no longer open");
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
    expect(canRequestReplacement({ paymentKind: "address", expired: true, paymentSeen: false, statusReadFailed: false, status: "waiting" })).toBe(true);
    for (const status of [undefined, "detected", "confirming", "finalizing", "closed"] as const) {
      expect(canRequestReplacement({ paymentKind: "address", expired: true, paymentSeen: false, statusReadFailed: false, status })).toBe(false);
    }
    expect(canRequestReplacement({ paymentKind: "address", expired: false, paymentSeen: false, statusReadFailed: false, status: "waiting" })).toBe(false);
    expect(canRequestReplacement({ paymentKind: "address", expired: true, paymentSeen: true, statusReadFailed: false, status: "waiting" })).toBe(false);
    expect(canRequestReplacement({ paymentKind: "address", expired: true, paymentSeen: false, statusReadFailed: true, status: "waiting" })).toBe(false);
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
  test("Lightning displays exact satoshis while on-chain amounts retain their units", () => {
    expect(paymentAmountDisplay("0.00002846000", "BTC", "lightning_invoice")).toEqual({ amount: "2846", unit: "sats" });
    expect(paymentAmountDisplay("0.00000000001", "BTC", "lightning_invoice")).toEqual({ amount: "0.001", unit: "sats" });
    expect(paymentAmountDisplay("1.00000001000", "BTC", "lightning_invoice")).toEqual({ amount: "100000001", unit: "sats" });
    expect(paymentAmountDisplay("0.00002846", "BTC", "address")).toEqual({ amount: "0.00002846", unit: "BTC" });
    expect(paymentAmountDisplay("0.125000000000", "XMR", "address")).toEqual({ amount: "0.125000000000", unit: "XMR" });
  });

  const failure = (kind: ApiFailure["kind"], code: string, retryAfterSec?: number): ApiFailure => ({
    kind,
    code,
    status: kind === "rate_limited" ? 429 : kind === "server" ? 503 : 0,
    retryAfterSec,
  });

  test("recognized failures retain their service and retry information", () => {
    for (const typed of [
      failure("rate_limited", "busy_try_later", 12),
      failure("network", "timeout"),
      failure("invalid_response", "invalid_response"),
      failure("server", "future_service_code", 60),
      failure("unexpected", "unexpected"),
    ]) expect(asFailure(typed)).toBe(typed);
  });

  test("malformed failures cannot make an uncertain quote look safe to repeat", () => {
    for (const error of [
      null,
      new Error("private diagnostic text"),
      "private diagnostic text",
      { kind: "server", code: "wallet_unavailable" },
      { kind: "server", status: "503", code: "wallet_unavailable" },
      { kind: "server", status: 503, code: { error: "wallet_unavailable" } },
      { kind: "server", status: 503, code: "" },
      { kind: "unrecognized", status: 503, code: "wallet_unavailable" },
      { kind: "rate_limited", status: 500, code: "busy_try_later" },
      { kind: "server", status: 200, code: "wallet_unavailable" },
      { kind: "network", status: 503, code: "network" },
      { kind: "network", status: 0, code: "wallet_unavailable" },
      { kind: "invalid_response", status: 0, code: "wallet_unavailable" },
      { ...failure("server", "wallet_unavailable"), retryAfterSec: "60" },
      { ...failure("server", "wallet_unavailable"), retryAfterSec: NaN },
      { ...failure("server", "wallet_unavailable"), retryAfterSec: -1 },
      { ...failure("server", "wallet_unavailable"), retryAfterSec: 0.5 },
    ]) {
      const normalized = asFailure(error);
      expect(normalized).toEqual({ kind: "unexpected", status: 0, code: "unexpected" });
      expect(quoteOutcomeIsAmbiguous(normalized)).toBe(true);
      expect(serviceFailureMessage(normalized)).not.toContain("private diagnostic text");
    }
  });

  test("only indeterminate quote outcomes enter recovery", () => {
    expect(quoteOutcomeIsAmbiguous(failure("network", "timeout"))).toBe(true);
    expect(quoteOutcomeIsAmbiguous(failure("invalid_response", "invalid_response"))).toBe(true);
    expect(quoteOutcomeIsAmbiguous(failure("unexpected", "unexpected"))).toBe(true);
    expect(quoteOutcomeIsAmbiguous(failure("unexpected", "wallet_unavailable"))).toBe(true);
    expect(quoteOutcomeIsAmbiguous(failure("rate_limited", "busy_try_later"))).toBe(false);
    for (const code of ["rate_unavailable", "busy_try_later", "wallet_unavailable", "unknown_rail", "invalid_amount", "rail_unavailable"]) {
      expect(quoteOutcomeIsAmbiguous(failure("server", code))).toBe(false);
    }
    expect(ambiguousQuoteMessage(failure("network", "timeout"))).toContain("may have created an order");
  });

  test("unknown service codes and non-JSON failures keep quote recovery conservative", async () => {
    for (const body of [{ error: "future_service_code" }, { error: "toString" }, null]) {
      globalThis.fetch = (() => Promise.resolve(body === null
        ? new Response("upstream unavailable", { status: 502 })
        : json(body, { status: 502 }))) as typeof fetch;
      const error = asFailure(await requestQuote("b".repeat(64), 10, "monero").catch((caught: unknown) => caught));
      expect(error).toMatchObject({ kind: "server", status: 502, code: body?.error ?? "unknown" });
      expect(quoteOutcomeIsAmbiguous(error)).toBe(true);
      expect(ambiguousQuoteMessage(error)).toContain("could not confirm the quote request’s outcome");
      expect(quoteFailureMessage(error)).toContain("service is temporarily unavailable");
    }
  });

  test("busy and wallet quote failures describe returned instructions without overclaiming creation", async () => {
    for (const [status, code] of [[502, "wallet_unavailable"], [503, "busy_try_later"]] as const) {
      globalThis.fetch = (() => Promise.resolve(json({ error: code }, { status }))) as typeof fetch;
      const error = asFailure(await requestQuote("b".repeat(64), 10, "monero").catch((caught: unknown) => caught));
      expect(quoteOutcomeIsAmbiguous(error)).toBe(false);
      expect(quoteFailureMessage(error)).toContain("No payment instructions were returned");
      expect(quoteFailureMessage(error)).not.toContain("were created");
    }
  });

  test("unexpected page failures do not blame the connection or claim an observed service timeout", () => {
    const error = asFailure(new Error("local operation failed"));
    expect(serviceFailureMessage(error)).toContain("This page could not complete the request");
    expect(ambiguousQuoteMessage(error)).toContain("could not confirm the quote request’s outcome");
    expect(statusFailureMessage(error)).toContain("This page could not check payment status");
    expect(recoveryStatusFailureMessage(error)).toContain("This page could not check open-payment status");
    expect(balanceFailureMessage(error, "closed")).toContain("This page could not verify the balance");
    expect(serviceFailureMessage(failure("server", "timeout"))).not.toContain("did not respond in time");
  });

  test("definitive quote and service failures give bounded next actions", () => {
    expect(quoteFailureMessage(failure("server", "rate_unavailable"))).toContain("No payment instructions were created");
    expect(quoteFailureMessage(failure("server", "invalid_amount"))).toContain("outside");
    expect(serviceFailureMessage(failure("network", "timeout"))).toContain("Nothing was automatically retried");
    expect(balanceFailureMessage(failure("network", "network"), "finalizing")).toContain("Payment confirmed");
    expect(balanceFailureMessage(failure("network", "network"), "closed")).toContain("order is closed");
  });

  test("status copy distinguishes recovery, amount relation, and elapsed time", () => {
    expect(formatTimeLeft(1)).toBe("1m");
    expect(formatTimeLeft(61 * 60_000)).toBe("1h 1m");
    expect(recoveryStatusDetail({ state: "waiting", payment_kind: "address", rail: "bitcoin" }, true)).toContain("If you did not pay");
    expect(recoveryStatusDetail({ state: "closed" }, null)).toContain("not a receipt");
    expect(recoveryStatusDetail({ state: "closed" }, null)).toContain("checked separately");
    expect(recoveryStatusDetail({ state: "closed" }, null)).not.toContain("is current");
    expect(statusDetail({ state: "confirming", received: "0.5", expected: "1", unit: "XMR" })).toContain("less than the quoted amount");
    expect(statusDetail({ state: "closed" })).toContain("no longer open");
  });
});
