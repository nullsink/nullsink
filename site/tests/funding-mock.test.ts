import { describe, expect, test } from "bun:test";
import { createFundMockEngine, FUND_MOCK_DEMO_KEY } from "../dev/fund-mock.mjs";
import { getBalance, getOrderStatus, getRails, requestQuote } from "../src/lib/fund/contracts";
import { generateToken, hashToken } from "../src/lib/fund/token";

const ORIGIN = "http://127.0.0.1:4321";

function request(path: string, init?: RequestInit): Request {
  return new Request(`${ORIGIN}${path}`, init);
}

async function selectMode(engine: ReturnType<typeof createFundMockEngine>, mode: string): Promise<Response> {
  return engine.fetch(request("/__fund-mock/mode", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ mode }),
  })) as Promise<Response>;
}

async function quote(engine: ReturnType<typeof createFundMockEngine>, hash: string, creditUsd = 10, rail = "monero") {
  const response = await engine.fetch(request("/buy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hash, credit_usd: creditUsd, rail }),
  }));
  return { response: response!, body: await response!.json() };
}

async function status(engine: ReturnType<typeof createFundMockEngine>, hash: string, address: string) {
  const response = await engine.fetch(request("/order-status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hash, address }),
  }));
  return { response: response!, body: await response!.json() };
}

describe("development funding mock", () => {
  test("runs the browser contract through rails, quote, status, and authoritative balance", async () => {
    let clock = 1_700_000_000_000;
    const engine = createFundMockEngine({ now: () => clock });
    const token = generateToken();
    const hash = await hashToken(token);
    const nativeFetch = globalThis.fetch;
    const requests: Array<{ path: string; key: string | null; body: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const outgoing = new Request(new URL(String(input), ORIGIN), init);
      const copy = outgoing.clone();
      requests.push({
        path: new URL(outgoing.url).pathname,
        key: outgoing.headers.get("x-api-key"),
        body: await copy.text(),
      });
      const response = await engine.fetch(outgoing);
      return response ?? Response.json({ error: "not_found" }, { status: 404 });
    }) as typeof fetch;

    try {
      expect(await getRails()).toMatchObject({ default: "monero", purchase: { min_usd: 5, max_usd: 2_000, markup_multiplier: 1.1 } });
      const created = await requestQuote(hash, 10, "bitcoin");
      expect(created.pay_to).toContain("MOCK_ONLY_DO_NOT_PAY_bitcoin");
      expect(await getOrderStatus(hash, created.pay_to)).toMatchObject({ state: "waiting", unit: "BTC" });
      expect(await getBalance(token)).toBeNull();

      clock += 8_500;
      expect(await getOrderStatus(hash, created.pay_to)).toMatchObject({ state: "finalizing" });
      expect(await getBalance(token)).toBeNull();

      clock += 3_000;
      expect(await getOrderStatus(hash, created.pay_to)).toEqual({ state: "closed" });
      expect(await getBalance(token)).toBe(10);
    } finally {
      globalThis.fetch = nativeFetch;
    }

    expect(requests.map(({ path }) => path)).toEqual([
      "/rails", "/buy", "/order-status", "/balance", "/order-status", "/balance", "/order-status", "/balance",
    ]);
    expect(requests.filter(({ key }) => key === token).map(({ path }) => path)).toEqual(["/balance", "/balance", "/balance"]);
    expect(requests.filter(({ path }) => path !== "/balance").every(({ key, body }) => key === null && !body.includes(token))).toBe(true);
  });

  test("serves the live rails shape and a zero-script control panel", async () => {
    const engine = createFundMockEngine();
    const rails = await engine.fetch(request("/rails"));

    expect(rails?.status).toBe(200);
    expect(rails?.headers.get("cache-control")).toBe("no-store");
    expect(rails?.headers.get("x-nullsink-fund-mock")).toBe("1");
    expect(await rails?.json()).toEqual({
      default: "monero",
      purchase: { min_usd: 5, max_usd: 2_000, markup_multiplier: 1.1 },
      rails: [
        { name: "monero", unit: "XMR", confirmations: 10, payment_kind: "address", available: true },
        { name: "bitcoin", unit: "BTC", confirmations: 3, payment_kind: "address", available: true },
        { name: "lightning", unit: "BTC", confirmations: 0, payment_kind: "lightning_invoice", available: true },
      ],
    });
    expect((await engine.fetch(request("/rails/")))?.status).toBe(200);

    const controller = await engine.fetch(request("/__fund-mock/"));
    const html = await controller?.text();
    expect(controller?.status).toBe(200);
    expect(html).toContain("No blockchain, wallet, or money exists here");
    expect(html).toContain(FUND_MOCK_DEMO_KEY);
    expect(html).not.toMatch(/<script\b/i);
  });

  test("walks the real hash/status/raw-key contract through automatic credit", async () => {
    let clock = 1_700_000_000_000;
    const engine = createFundMockEngine({ now: () => clock });
    const token = generateToken();
    const hash = await hashToken(token);

    const created = await quote(engine, hash, 10, "bitcoin");
    expect(created.response.status).toBe(200);
    expect(created.body.pay_to).toMatch(/^MOCK_ONLY_DO_NOT_PAY_bitcoin_/);
    expect(created.body.pay_uri).toMatch(/^bitcoin:MOCK_ONLY_DO_NOT_PAY_bitcoin_/);
    expect(created.body.amount).toMatch(/^\d+\.\d{8}$/);

    let read = await status(engine, hash, created.body.pay_to);
    expect(read.body).toMatchObject({ state: "waiting", received: "0.00000000", unit: "BTC" });

    const unfunded = await engine.fetch(request("/balance", { headers: { "x-api-key": token } }));
    expect(unfunded?.status).toBe(401);

    clock += 5_000;
    read = await status(engine, hash, created.body.pay_to);
    expect(read.body).toMatchObject({ state: "confirming", expected: created.body.amount, unit: "BTC" });

    clock += 7_000;
    read = await status(engine, hash, created.body.pay_to);
    expect(read.body).toEqual({ state: "closed" });
    const funded = await engine.fetch(request("/balance", { headers: { "x-api-key": token } }));
    expect(funded?.status).toBe(200);
    expect(await funded?.json()).toEqual({ balance_usd: 10 });
  });

  test("preserves an opening balance for the public existing-key fixture", async () => {
    const engine = createFundMockEngine();
    const hash = await hashToken(FUND_MOCK_DEMO_KEY);
    const opening = await engine.fetch(request("/balance", { headers: { "x-api-key": FUND_MOCK_DEMO_KEY } }));
    expect(await opening?.json()).toEqual({ balance_usd: 7.5 });

    const created = await quote(engine, hash, 12, "monero");
    await selectMode(engine, "credited");
    const credited = await engine.fetch(request("/balance", { headers: { "x-api-key": FUND_MOCK_DEMO_KEY } }));
    expect(await credited?.json()).toEqual({ balance_usd: 19.5 });
    const read = await status(engine, hash, created.body.pay_to);
    expect(read.body.state).toBe("finalizing");
  });

  test("forces partial, expiry, and failure branches without creating payable real-world data", async () => {
    let clock = 1_700_000_000_000;
    const engine = createFundMockEngine({ now: () => clock });
    const hash = "a".repeat(64);

    await selectMode(engine, "expired");
    const expired = await quote(engine, hash);
    expect(expired.body.expires_at).toBeLessThan(clock);
    expect(expired.body.pay_to).toContain("MOCK_ONLY_DO_NOT_PAY");

    await selectMode(engine, "partial");
    const partial = await status(engine, hash, expired.body.pay_to);
    expect(partial.body.state).toBe("confirming");
    expect(Number(partial.body.received)).toBeGreaterThan(0);
    expect(Number(partial.body.received)).toBeLessThan(Number(partial.body.expected));

    await selectMode(engine, "overpaid");
    const overpaid = await status(engine, hash, expired.body.pay_to);
    expect(overpaid.body.state).toBe("confirming");
    expect(Number(overpaid.body.received)).toBeGreaterThan(Number(overpaid.body.expected));

    await selectMode(engine, "detected");
    const detected = await status(engine, hash, expired.body.pay_to);
    expect(detected.body).toMatchObject({ state: "detected", received: expect.any(String) });

    await selectMode(engine, "malformed_status");
    const malformed = await status(engine, hash, expired.body.pay_to);
    expect(malformed.body).toEqual({ state: "paid-ish" });

    await selectMode(engine, "status_unavailable");
    const unavailable = await status(engine, hash, expired.body.pay_to);
    expect(unavailable.response.status).toBe(503);

    await selectMode(engine, "balance_unavailable");
    const finalizing = await status(engine, hash, expired.body.pay_to);
    expect(finalizing.body.state).toBe("finalizing");
    const unavailableBalance = await engine.fetch(request("/balance", { headers: { "x-api-key": FUND_MOCK_DEMO_KEY } }));
    expect(unavailableBalance?.status).toBe(503);

    await selectMode(engine, "quote_rate_limited");
    const limited = await quote(engine, "b".repeat(64));
    expect(limited.response.status).toBe(429);
    expect(limited.response.headers.get("retry-after")).toBe("2");

    await selectMode(engine, "rails_unavailable");
    const rails = await engine.fetch(request("/rails"));
    expect(rails?.status).toBe(503);
  });

  test("models order closure before credit delivery and preserves recovery after reset", async () => {
    const engine = createFundMockEngine();
    const token = generateToken();
    const hash = await hashToken(token);
    const created = await quote(engine, hash, 25, "bitcoin");

    await selectMode(engine, "closed_pending");
    const closed = await status(engine, hash, created.body.pay_to);
    expect(closed.body).toEqual({ state: "closed" });
    const notDelivered = await engine.fetch(request("/balance", { headers: { "x-api-key": token } }));
    expect(notDelivered?.status).toBe(401);

    await selectMode(engine, "closed");
    const delivered = await engine.fetch(request("/balance", { headers: { "x-api-key": token } }));
    expect(delivered?.status).toBe(200);
    expect(await delivered?.json()).toEqual({ balance_usd: 25 });

    const reset = await engine.fetch(request("/__fund-mock/reset", { method: "POST" }));
    expect(reset?.status).toBe(303);
    const forgotten = await engine.fetch(request("/order-status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hash }),
    }));
    expect(await forgotten?.json()).toEqual({ state: "closed" });
  });

  test("controller state exposes order labels but no bearer key or full hash", async () => {
    const engine = createFundMockEngine();
    const token = generateToken();
    const hash = await hashToken(token);
    await quote(engine, hash);

    const response = await engine.fetch(request("/__fund-mock/state"));
    const serialized = JSON.stringify(await response?.json());
    expect(serialized).toContain("mock-0001");
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(hash);
  });

  test("Lightning admission is visible and can close between rails and quote without creating an invoice", async () => {
    const engine = createFundMockEngine();
    const live = await (await engine.fetch(request("/rails")))!.json();
    expect(live.rails.find((rail: { name: string }) => rail.name === "lightning")).toMatchObject({ available: true });

    await selectMode(engine, "lightning_unavailable");
    const paused = await (await engine.fetch(request("/rails")))!.json();
    expect(paused.rails.find((rail: { name: string }) => rail.name === "lightning")).toMatchObject({
      available: false, payment_kind: "lightning_invoice", confirmations: 0,
    });
    const denied = await quote(engine, "a".repeat(64), 10, "lightning");
    expect(denied.response.status).toBe(503);
    expect(denied.body).toEqual({ error: "rail_unavailable" });
    expect(engine.snapshot().orders).toHaveLength(0);
    expect((await quote(engine, "b".repeat(64), 10, "bitcoin")).response.status).toBe(200);
  });

  test("Lightning uses amount-bound invoice/ref selectors, accepted status, opaque settlement, and authoritative credit", async () => {
    let clock = 1_700_000_000_000;
    const engine = createFundMockEngine({ now: () => clock });
    const token = generateToken();
    const hash = await hashToken(token);
    const nativeFetch = globalThis.fetch;
    const requests: Array<{ path: string; key: string | null; body: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const outgoing = new Request(new URL(String(input), ORIGIN), init);
      requests.push({ path: new URL(outgoing.url).pathname, key: outgoing.headers.get("x-api-key"), body: await outgoing.clone().text() });
      return await engine.fetch(outgoing) ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      const created = await requestQuote(hash, 10, "lightning");
      expect(created).toMatchObject({ rail: "lightning", payment_kind: "lightning_invoice", unit: "BTC", confirmations_required: 0, expires_at: clock + 2_700_000 });
      expect(created.payment_ref).toMatch(/^[a-f0-9]{64}$/);
      expect(created.pay_to).toMatch(/^lnbcrt[1-9]\d*n1[023456789acdefghjklmnpqrstuvwxyz]{20,}$/);
      expect(created.pay_to.length).toBeGreaterThan(128);
      expect(created.pay_to.length).toBeLessThanOrEqual(8_192);
      expect(created.pay_uri).toBe(`lightning:${created.pay_to}`);
      expect(created.amount).toMatch(/^\d+\.\d{8}000$/);
      const encodedNanoBtc = BigInt(created.pay_to.match(/^lnbcrt(\d+)n1/)![1]!);
      expect(encodedNanoBtc * 100n).toBe(BigInt(created.amount.replace(".", "")));
      expect(created.pay_to).not.toContain(token);
      expect(created.pay_to).not.toContain(hash);
      const selector = { payment_ref: created.payment_ref! };
      const expected = { rail: "lightning", payment_kind: "lightning_invoice", payment_ref: created.payment_ref,
        confirmations: 0, required: 0, received: "0.00000000000", expected: created.amount, expires_at: created.expires_at };
      expect(await getOrderStatus(hash, selector)).toMatchObject({ state: "waiting", ...expected });
      clock += 5_000;
      expect(await getOrderStatus(hash, selector)).toMatchObject({ state: "detected", ...expected });
      expect(await getBalance(token)).toBeNull();
      clock += 3_500;
      expect(await getOrderStatus(hash, selector)).toEqual({ state: "closed" });
      expect(await getBalance(token)).toBeNull();
      clock += 3_000;
      expect(await getOrderStatus(hash, selector)).toEqual({ state: "closed" });
      expect(await getBalance(token)).toBe(10);
      expect(requests.filter(({ path }) => path === "/order-status").every(({ body }) =>
        JSON.stringify(JSON.parse(body)) === JSON.stringify({ hash, payment_ref: created.payment_ref }))).toBe(true);
    } finally {
      globalThis.fetch = nativeFetch;
    }
    expect(requests.filter(({ path }) => path !== "/balance").every(({ body, key }) => !body.includes(token) && key === null)).toBe(true);
    expect(requests.filter(({ key }) => key === token).map(({ path }) => path)).toEqual(["/balance", "/balance", "/balance"]);
  });

  test("Lightning expiry retains scoped recovery and rejects invalid/conflicting selectors", async () => {
    const engine = createFundMockEngine({ now: () => 1_700_000_000_000 });
    const hash = "a".repeat(64);
    await selectMode(engine, "expired");
    const { body: created } = await quote(engine, hash, 10, "lightning");
    const read = async (body: unknown) => {
      const response = (await engine.fetch(request("/order-status", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      })))!;
      return { status: response.status, body: await response.json() };
    };
    expect(await read({ hash })).toMatchObject({ status: 200, body: {
      state: "waiting", rail: "lightning", payment_kind: "lightning_invoice", payment_ref: created.payment_ref, expires_at: created.expires_at,
    } });
    await selectMode(engine, "lightning_accepted");
    expect(await read({ hash, payment_ref: created.payment_ref })).toMatchObject({ body: { state: "detected", required: 0, confirmations: 0, expires_at: created.expires_at } });
    expect(await read({ hash: "b".repeat(64), payment_ref: created.payment_ref })).toEqual({ status: 200, body: { state: "closed" } });
    expect(await read({ hash, payment_ref: "b".repeat(64) })).toEqual({ status: 200, body: { state: "closed" } });
    expect(await read({ hash, payment_ref: created.payment_ref, address: "bc1example" })).toEqual({ status: 400, body: { error: "conflicting_selectors" } });
    expect(await read({ hash, address: created.pay_to })).toEqual({ status: 400, body: { error: "invalid_address" } });
    expect(await read({ hash, payment_ref: "not-a-hash" })).toEqual({ status: 400, body: { error: "invalid_payment_ref" } });
    await selectMode(engine, "lightning_settled");
    expect(await read({ hash })).toEqual({ status: 200, body: { state: "closed" } });
    expect(engine.snapshot().orders).toHaveLength(1);
  });

  test("long Lightning fixtures stay bounded without exposing the key in the controller", async () => {
    const engine = createFundMockEngine();
    const token = generateToken();
    const hash = await hashToken(token);
    await selectMode(engine, "lightning_long_invoice");
    const { body: created } = await quote(engine, hash, 10, "lightning");
    expect(created.pay_to.length).toBeGreaterThan(1_800);
    expect(created.pay_to.length).toBeLessThanOrEqual(8_192);
    expect(created.pay_uri).toBe(`lightning:${created.pay_to}`);
    const controller = await (await engine.fetch(request("/__fund-mock/")))!.text();
    expect(controller).not.toContain(token);
    expect(controller).not.toContain(hash);
    expect(controller).not.toContain(created.payment_ref);
    expect(controller).not.toContain(created.pay_to);
  });
});
