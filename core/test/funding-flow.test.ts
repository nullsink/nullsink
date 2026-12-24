// End-to-end funding contract over the real HTTP endpoint implementations and real in-memory ledgers.
// The rail itself is deterministic and local, but /rails, /buy, /order-status, settlement, the durable
// credit outbox, and /balance are production code. This is the smallest repeatable proof of the complete
// browser-facing money path without sending a blockchain transaction.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createHandler, type HandlerDeps, type RailView } from "./support/handler-combined";
import { byteBoundHold } from "../src/hold";
import { openDb } from "../src/ledger/db";
import { hashToken } from "../src/ledger/hash";
import { localMeteringLedger } from "../src/ledger/port";
import { makeOrderStatus } from "../src/ledger/orderstatus";
import { openOrderStore } from "../src/ledger/orders";
import { settle } from "../src/ledger/settle";
import { SATS_PER_BTC } from "../src/rails/units";
import type { Incoming } from "../src/rails/types";
import { mintToken } from "../cli/mint";
import { drainCreditOutbox } from "./support/drain";

const ORIGIN = "https://nullsink.local";
const RATE_USD = 50_000;
const MARGIN = 1.15;
const CREDIT_USD = 10;
const ORDER_TTL_MS = 4 * 60 * 60 * 1000;

function fixture(orders = openOrderStore(":memory:"), ttlMs = ORDER_TTL_MS) {
  const balances = openDb(":memory:");
  const progress = makeOrderStatus();
  let nextIndex = 40;
  const bitcoin: RailView = {
    name: "bitcoin",
    scale: SATS_PER_BTC,
    unit: "BTC",
    confirmations: 3,
    paymentKind: "address",
    createPayment: async () => {
      const orderIndex = nextIndex++;
      return { paymentKind: "address", address: `bc1qfundingflow${orderIndex}`, orderIndex };
    },
    rateUsd: async () => RATE_USD,
    paymentUri: (address, amount) => `bitcoin:${address}?amount=${amount}`,
  };
  const deps: HandlerDeps = {
    anthropic: {
      apiKey: "unused-in-funding-flow",
      baseUrl: "https://upstream.invalid",
      version: "2023-06-01",
      estimateHold: byteBoundHold,
    },
    upstreamTimeoutMs: 1_000,
    maxMessagesBodyBytes: 32 * 1024 * 1024,
    balances: localMeteringLedger(balances),
    upstreamFetch: (async () => {
      throw new Error("funding flow must not call an inference provider");
    }) as unknown as typeof fetch,
    orders,
    rails: new Map([[bitcoin.name, bitcoin]]),
    defaultRail: bitcoin.name,
    margin: MARGIN,
    buyMinUsd: 2,
    buyMaxUsd: 2_000,
    orderTtlMs: ttlMs,
    maxOpenOrders: 1_000,
    maxBuyBodyBytes: 4 * 1024,
    orderStatus: progress.get,
  };
  return { handler: createHandler(deps), balances, orders, progress };
}

const get = (path: string, headers?: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, { headers });

const post = (path: string, body: unknown) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function quote(
  f: ReturnType<typeof fixture>,
  token: string,
): Promise<{ hash: string; address: string; orderIndex: number }> {
  const hash = hashToken(token);
  const response = await f.handler(post("/buy", { hash, credit_usd: CREDIT_USD, rail: "bitcoin" }));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json() as {
    pay_to: string;
    pay_uri: string;
    amount: string;
    unit: string;
    rate_usd: number;
    confirmations_required: number;
    expires_at: number;
  };
  const order = f.orders.openOrderByHashAddress(hash, body.pay_to);
  expect(order).not.toBeNull();
  expect(body).toMatchObject({
    unit: "BTC",
    rate_usd: RATE_USD,
    confirmations_required: 3,
  });
  expect(body.amount).toBe((order!.expected_atomic / SATS_PER_BTC).toFixed(8));
  expect(body.pay_uri).toBe(`bitcoin:${body.pay_to}?amount=${body.amount}`);
  expect(body.expires_at).toBe(order!.created_at + ORDER_TTL_MS);
  return { hash, address: body.pay_to, orderIndex: order!.order_index };
}

async function status(f: ReturnType<typeof fixture>, hash: string, address: string) {
  const response = await f.handler(post("/order-status", { hash, address }));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json() as Promise<Record<string, unknown>>;
}

test("balance and funding rejections are not stored", async () => {
  const { handler } = fixture();
  for (const [request, status] of [
    [get("/balance"), 401],
    [get("/balance", { authorization: "Bearer first", "x-api-key": "other" }), 400],
    [post("/buy", {}), 400],
    [post("/order-status", {}), 400],
    [post("/buy", "x".repeat(4096)), 413],
    [post("/order-status", "x".repeat(4096)), 413],
  ] as const) {
    const response = await handler(request);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});

function poll(
  f: ReturnType<typeof fixture>,
  inbound: Incoming,
  now: number,
): number {
  const enqueued = settle([inbound], f.orders, now, {
    scale: SATS_PER_BTC,
    asset: "bitcoin",
    rail: "bitcoin",
    backstopMs: 24 * 60 * 60 * 1000,
    unfundedReapMs: 4.5 * 60 * 60 * 1000,
  });
  f.progress.update(
    [inbound],
    f.orders.openOrders("bitcoin").map((order) => order.order_index),
    "bitcoin",
  );
  return enqueued;
}

test("a shorter TTL and backstop after restart cannot shorten an issued address quote", async () => {
  const dir = mkdtempSync("/tmp/nullsink-quote-");
  const path = `${dir}/pending.db`;
  const hour = 3_600_000;
  const initial = { ttlMs: ORDER_TTL_MS, graceMs: hour / 2, backstopMs: 24 * hour };
  const shorter = { ttlMs: hour, graceMs: hour / 4, backstopMs: 2 * hour };
  const first = fixture(openOrderStore(path, initial));
  try {
    const { hash, address, orderIndex } = await quote(first, mintToken());
    const order = first.orders.openOrders()[0]!;
    first.orders.db.close();
    const f = fixture(openOrderStore(path, shorter), shorter.ttlMs);
    try {
      const deadline = order.created_at + initial.ttlMs;
      expect((await status(f, hash, address)).expires_at).toBe(deadline);
      const unscoped = await f.handler(post("/order-status", { hash }));
      expect(await unscoped.json()).toMatchObject({ expires_at: deadline });
      const cfg = { scale: SATS_PER_BTC, asset: "bitcoin", rail: "bitcoin",
        backstopMs: shorter.backstopMs, unfundedReapMs: shorter.ttlMs + shorter.graceMs };
      const now = order.created_at + 3 * hour;
      settle([], f.orders, now, cfg, now);
      expect(f.orders.openCount()).toBe(1);
      const payment = { orderIndex, idempotencyKey: "bitcoin:tx:40", amount: order.expected_atomic, confirmations: 3, final: true };
      expect(settle([payment], f.orders, now + 1, cfg)).toBe(1);
      expect(settle([payment], f.orders, now + 2, cfg)).toBe(0);
      expect(drainCreditOutbox(f.orders, f.balances, now + 3).delivered).toBe(1);
      expect(f.balances.getBalance(hash)).toBe(CREDIT_USD * 1_000_000);
    } finally {
      f.orders.db.close();
      f.balances.db.close();
    }
  } finally {
    first.balances.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real funding endpoints progress from capability to quote to zero-confirmation payment to durable balance", async () => {
  const f = fixture();
  const rails = await f.handler(get("/rails"));
  expect(rails.status).toBe(200);
  expect(rails.headers.get("cache-control")).toBe("no-store");
  expect(await rails.json()).toEqual({
    default: "bitcoin",
    purchase: { min_usd: 2, max_usd: 2_000, markup_multiplier: MARGIN },
    rails: [{ name: "bitcoin", unit: "BTC", confirmations: 3, payment_kind: "address", available: true }],
  });

  const token = mintToken();
  const q = await quote(f, token);
  const order = f.orders.openOrderByHashAddress(q.hash, q.address)!;
  expect(await status(f, q.hash, q.address)).toMatchObject({ state: "waiting" });

  const unconfirmed: Incoming = {
    orderIndex: q.orderIndex,
    idempotencyKey: `bitcoin:confirming:${q.orderIndex}`,
    amount: order.expected_atomic,
    confirmations: 0,
    final: false,
  };
  expect(poll(f, unconfirmed, order.created_at + 1_000)).toBe(0);
  expect(await status(f, q.hash, q.address)).toMatchObject({
    state: "confirming",
    confirmations: 0,
    required: 3,
    received: (order.expected_atomic / SATS_PER_BTC).toFixed(8),
    expected: (order.expected_atomic / SATS_PER_BTC).toFixed(8),
    unit: "BTC",
  });
  expect(f.orders.listUnackedCredits()).toEqual([]);
  expect((await f.handler(get("/balance", { "x-api-key": token }))).status).toBe(401);

  const confirming = { ...unconfirmed, confirmations: 1 };
  expect(poll(f, confirming, order.created_at + 2_000)).toBe(0);
  expect(await status(f, q.hash, q.address)).toMatchObject({ state: "confirming", confirmations: 1 });

  // A rail may have reached the displayed confirmation threshold while an additional finality gate still
  // holds. The UI must lock payment controls and read balance, but no credit exists yet.
  const finalizing = { ...confirming, confirmations: 3 };
  expect(poll(f, finalizing, order.created_at + 3_000)).toBe(0);
  expect(await status(f, q.hash, q.address)).toMatchObject({ state: "finalizing", confirmations: 3 });
  expect((await f.handler(get("/balance", { "x-api-key": token }))).status).toBe(401);

  // Settlement closes the privacy-sensitive order before the asynchronous outbox crosses into balances.
  // This deliberate interval is why a browser must not treat closed + unknown balance as a terminal loss.
  const final = { ...finalizing, final: true };
  expect(poll(f, final, order.created_at + 4_000)).toBe(1);
  expect(await status(f, q.hash, q.address)).toEqual({ state: "closed" });
  expect(f.orders.listUnackedCredits()).toHaveLength(1);
  expect((await f.handler(get("/balance", { "x-api-key": token }))).status).toBe(401);

  drainCreditOutbox(f.orders, f.balances, order.created_at + 5_000);
  const balance = await f.handler(get("/balance", { "x-api-key": token }));
  expect(balance.status).toBe(200);
  expect(balance.headers.get("cache-control")).toBe("no-store");
  expect(await balance.json()).toEqual({ balance_usd: CREDIT_USD });
  expect(f.orders.listUnackedCredits()).toEqual([]);
  expect(
    f.orders.db.query<{ hash: string; micros: number }, []>(
      "SELECT hash, micros FROM credit_outbox",
    ).get(),
  ).toEqual({ hash: "", micros: 0 });
});

test("partial and overpayments are credited proportionally through the same public balance read", async () => {
  for (const [label, ratio] of [["partial", 0.5], ["over", 1.5]] as const) {
    const f = fixture();
    const token = mintToken();
    const q = await quote(f, token);
    const order = f.orders.openOrderByHashAddress(q.hash, q.address)!;
    const amount = Math.round(order.expected_atomic * ratio);
    const inbound: Incoming = {
      orderIndex: q.orderIndex,
      idempotencyKey: `bitcoin:${label}:${q.orderIndex}`,
      amount,
      confirmations: 3,
      final: true,
    };
    expect(poll(f, inbound, order.created_at + 1_000)).toBe(1);
    drainCreditOutbox(f.orders, f.balances, order.created_at + 2_000);

    const response = await f.handler(get("/balance", { "x-api-key": token }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      balance_usd: Math.round(order.credit_micros * (amount / order.expected_atomic)) / 1_000_000,
    });
    expect(await status(f, q.hash, q.address)).toEqual({ state: "closed" });
  }
});
