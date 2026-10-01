import { afterEach, expect, test } from "bun:test";
import { createPaymentsHandler, type PaymentsHandlerDeps } from "../src/payments-handler";
import { openOrderStore, type OrdersStore } from "../src/ledger/orders";
import { MSATS_PER_BTC, MSATS_PER_SAT, SATS_PER_BTC } from "../src/rails/units";
import { LndError } from "../src/rails/lnd";
import type { LightningPayRail, PaymentInstructions, RailView } from "../src/rails/types";

const HASH = "a".repeat(64);
const PAYMENT_REF = "b".repeat(64);
const INVOICE = `lnbcrt${"1".repeat(300)}`;
const EXPIRES_AT = 1_800_000_123_000;
const RATE = 60_001;
const stores: OrdersStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.db.close(); });

const post = (path: string, body: unknown) => new Request(`https://payments.invalid${path}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const buy = () => post("/buy", { hash: HASH, credit_usd: 2, rail: "lightning" });
const status = (body: unknown = { hash: HASH, payment_ref: PAYMENT_REF }) => post("/order-status", body);

const invoiceInstructions = (): PaymentInstructions => ({
  paymentKind: "lightning_invoice", address: INVOICE, orderIndex: 42, paymentRef: PAYMENT_REF, expiresAt: EXPIRES_AT,
});

function fixture(over: Partial<PaymentsHandlerDeps> = {}, railOver: Partial<LightningPayRail> = {},
  create: (expected: number) => Promise<PaymentInstructions> = async () => invoiceInstructions()) {
  const orders = openOrderStore(":memory:");
  stores.push(orders);
  const created: number[] = [];
  let releases = 0;
  const rail: RailView = {
    name: "lightning", paymentKind: "lightning_invoice", scale: MSATS_PER_BTC,
    unit: "BTC", confirmations: 0, rateUsd: async () => RATE,
    paymentUri: (invoice) => `lightning:${invoice}`,
    ...railOver,
  };
  const deps: PaymentsHandlerDeps = {
    orders, rails: new Map([["lightning", rail]]), defaultRail: "lightning",
    margin: 1.15, buyMinUsd: 2, buyMaxUsd: 100, orderTtlMs: 60_000,
    maxOpenOrders: 1_000, maxBuyBodyBytes: 4_096,
    lightningAdmission: { available: () => true, reserve: (expected) => ({
      create: async () => { created.push(expected); return create(expected); },
      release: () => { releases++; },
    }) },
    ...over,
  };
  return { orders, rail, deps, created, releases: () => releases, handler: createPaymentsHandler(deps) };
}

test("Lightning quote creates whole sats, stores exact receiver expiry/ref before exposing the invoice", async () => {
  const f = fixture();
  let inserted = false;
  const expected = Math.ceil(2 * 1.15 / RATE * SATS_PER_BTC) * MSATS_PER_SAT;
  const handler = createPaymentsHandler({
    ...f.deps,
    orders: { ...f.orders, tryAddOrder: (order, cap) => {
      expect(order).toMatchObject({ expected_atomic: expected, payment_ref: PAYMENT_REF, expires_at: EXPIRES_AT });
      inserted = f.orders.tryAddOrder(order, cap);
      return inserted;
    } },
  });
  const res = await handler(buy());
  expect(res.status).toBe(200);
  expect(inserted).toBe(true);
  expect(f.created).toEqual([expected]);
  expect(f.orders.openOrderByHashPaymentRef(HASH, PAYMENT_REF)?.address).toBe(INVOICE);
  expect(await res.json()).toMatchObject({
    rail: "lightning", payment_kind: "lightning_invoice", payment_ref: PAYMENT_REF,
    pay_to: INVOICE, pay_uri: `lightning:${INVOICE}`, amount: (expected / MSATS_PER_BTC).toFixed(11),
    unit: "BTC", confirmations_required: 0, expires_at: EXPIRES_AT,
  });
  expect(f.releases()).toBe(1);
});

test("Lightning creation fails closed when admission is missing or paused; /rails reports unavailable without receiver I/O", async () => {
  for (const lightningAdmission of [undefined, { available: () => false, reserve: () => { throw new Error("must not reserve"); } }]) {
    const f = fixture({ lightningAdmission }, { rateUsd: async () => { throw new Error("must not quote"); } });
    const rails = await f.handler(new Request("https://payments.invalid/rails"));
    expect(await rails.json()).toMatchObject({ rails: [{ name: "lightning", payment_kind: "lightning_invoice", available: false }] });
    const res = await f.handler(buy());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "rail_unavailable" });
    expect(f.created).toEqual([]);
    expect(f.orders.openCount()).toBe(0);
  }
});

test("admission is reserved after the rate await, so a capacity change cannot mint an unreserved invoice", async () => {
  let ready = true;
  const f = fixture({ lightningAdmission: { available: () => ready, reserve: () => ready ? { create: async () => invoiceInstructions(), release: () => {} } : undefined } }, {
    rateUsd: async () => { ready = false; return RATE; },
  });
  const res = await f.handler(buy());
  expect(res.status).toBe(503);
  expect(f.created).toEqual([]);
  expect(f.orders.openCount()).toBe(0);
});

test("a reservation using the last slot is held through creation and released after durable insertion", async () => {
  let reserved = false;
  let calls = 0;
  let finish!: () => void;
  let markReserved!: () => void;
  const onReservation = new Promise<void>((resolve) => { markReserved = resolve; });
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const f = fixture({ lightningAdmission: {
    available: () => !reserved,
    reserve: () => {
      if (reserved) return undefined;
      reserved = true;
      markReserved();
      return {
        create: async () => {
          calls++;
          await pending;
          expect(reserved).toBe(true);
          return invoiceInstructions();
        },
        release: () => { expect(f.orders.openCount()).toBe(1); reserved = false; },
      };
    },
  } });
  const first = f.handler(buy());
  await onReservation;
  const second = await f.handler(buy());
  expect(second.status).toBe(503);
  finish();
  expect((await first).status).toBe(200);
  expect(calls).toBe(1);
  expect(reserved).toBe(false);
});

test.each(["lightning", "bitcoin"])("a pending %s create occupies the global slot for every rail", async (firstRail) => {
  let finish!: () => void;
  let markCreating!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const creating = new Promise<void>((resolve) => { markCreating = resolve; });
  let creates = 0;
  const f = fixture({ maxOpenOrders: 2 }, {}, async () => {
    creates++;
    markCreating();
    await pending;
    return invoiceInstructions();
  });
  // Lightning's durable cap leaves one slot for address rails; consume that slot first.
  f.orders.tryAddOrder({ rail: "bitcoin", order_index: 9, address: "bc1qexisting", hash: HASH,
    expected_atomic: 10_000, credit_micros: 2_000_000, received_atomic: 0,
    created_at: Date.now(), rate_usd: RATE }, 2);
  f.deps.rails.set("bitcoin", {
    name: "bitcoin", paymentKind: "address", scale: SATS_PER_BTC, unit: "BTC", confirmations: 3,
    rateUsd: async () => RATE, paymentUri: (address) => `bitcoin:${address}`,
    createPayment: async () => {
      creates++;
      markCreating();
      await pending;
      return { paymentKind: "address", address: "bc1qexample", orderIndex: 1 };
    },
  });
  const first = f.handler(post("/buy", { hash: HASH, credit_usd: 2, rail: firstRail }));
  await creating;
  const secondRail = firstRail === "lightning" ? "bitcoin" : "lightning";
  const second = await f.handler(post("/buy", { hash: HASH, credit_usd: 2, rail: secondRail }));
  expect(second.status).toBe(503);
  expect(await second.json()).toEqual({ error: "busy_try_later" });
  expect(creates).toBe(1);
  finish();
  expect((await first).status).toBe(200);
  expect(f.orders.openCount()).toBe(2);
  expect(f.releases()).toBe(firstRail === "lightning" ? 1 : 0);
});

test("a valid invoice is durably retained when admission closes after its request was dispatched", async () => {
  let ready = true;
  let released = false;
  let finish!: () => void;
  let markDispatched!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const dispatched = new Promise<void>((resolve) => { markDispatched = resolve; });
  const f = fixture({ lightningAdmission: {
    available: () => ready,
    reserve: () => ({
      create: async () => {
        markDispatched();
        await pending;
        expect(released).toBe(false);
        return invoiceInstructions();
      },
      release: () => { expect(f.orders.openCount()).toBe(1); released = true; },
    }),
  } });
  const first = f.handler(buy());
  await dispatched;
  ready = false;
  expect((await f.handler(buy())).status).toBe(503);
  finish();
  expect((await first).status).toBe(200);
  expect(f.orders.openOrderByHashPaymentRef(HASH, PAYMENT_REF)?.address).toBe(INVOICE);
  expect(released).toBe(true);
});

test("receiver failure and instruction-kind mismatch release admission without exposing or storing instructions", async () => {
  for (const createPayment of [
    async (): Promise<PaymentInstructions> => { throw new Error("receiver unavailable"); },
    async (): Promise<PaymentInstructions> => { throw new LndError("not_synced"); },
    async (): Promise<PaymentInstructions> => { throw new LndError("unavailable"); },
    async (): Promise<PaymentInstructions> => ({ paymentKind: "address", address: "wrong", orderIndex: 42 }),
  ]) {
    const f = fixture({}, {}, createPayment);
    const res = await f.handler(buy());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "wallet_unavailable" });
    expect(f.releases()).toBe(1);
    expect(f.created).toHaveLength(1); // An uncertain create must never be replayed automatically.
    expect(f.orders.openCount()).toBe(0);
  }
});

test("an invoice whose insert loses the slot race never reaches the caller and releases the reservation", async () => {
  const f = fixture();
  const handler = createPaymentsHandler({ ...f.deps, orders: { ...f.orders, tryAddOrder: () => false } });
  const res = await handler(buy());
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ error: "busy_try_later" });
  expect(f.created).toHaveLength(1);
  expect(f.orders.openCount()).toBe(0);
  expect(f.releases()).toBe(1);
});

test("failed durable insertion still releases admission and cannot return an invoice", async () => {
  const f = fixture();
  const handler = createPaymentsHandler({ ...f.deps, orders: { ...f.orders, tryAddOrder: () => { throw new Error("disk unavailable"); } } });
  await expect(handler(buy())).rejects.toThrow("disk unavailable");
  expect(f.orders.openCount()).toBe(0);
  expect(f.releases()).toBe(1);
});

for (const rate of [Number.MIN_VALUE, Number.MAX_VALUE, 0, -1, NaN, Infinity]) {
  test(`unsafe Lightning quote at rate ${rate} creates no invoice`, async () => {
    const f = fixture({}, { rateUsd: async () => rate });
    const res = await f.handler(buy());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "rate_unavailable" });
    expect(f.created).toEqual([]);
    expect(f.releases()).toBe(0);
  });
}

test("Lightning recovery is scoped to both key hash and payment ref, preserving actual expiry after restart", async () => {
  const f = fixture();
  // Losing the HTTP reply does not lose the committed order. Rebuild the handler with a different TTL.
  expect((await f.handler(buy())).status).toBe(200);
  const restarted = createPaymentsHandler({ ...f.deps, orderTtlMs: 1, rails: new Map(), lightningAdmission: undefined });
  const res = await restarted(status());
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ state: "waiting", rail: "lightning", payment_kind: "lightning_invoice", payment_ref: PAYMENT_REF, expires_at: EXPIRES_AT, unit: "BTC", required: 0 });
  for (const body of [{ hash: "c".repeat(64), payment_ref: PAYMENT_REF }, { hash: HASH, payment_ref: "d".repeat(64) }]) {
    expect(await (await restarted(status(body))).json()).toEqual({ state: "closed" });
  }
  expect(await (await restarted(status({ hash: HASH }))).json()).toMatchObject({ payment_kind: "lightning_invoice", payment_ref: PAYMENT_REF });
  f.orders.removeOrder(42, "lightning");
  expect(await (await restarted(status())).json()).toEqual({ state: "closed" });
});

test("accepted Lightning stays detected after its display expiry and restart, without false confirmation finality", async () => {
  const f = fixture({ orderStatus: () => ({ received_atomic: 0, confirmations: 0 }) });
  expect((await f.handler(buy())).status).toBe(200);
  f.orders.markSeen(42, "lightning", EXPIRES_AT - 1);
  f.orders.db.run("UPDATE pending_orders SET expires_at = 1 WHERE rail = 'lightning'");
  const res = await f.handler(status());
  expect(await res.json()).toMatchObject({ state: "detected", confirmations: 0, required: 0, expires_at: 1 });
  expect(f.orders.openCount()).toBe(1);
});

test("invoice status rejects conflicting/malformed selectors and retains the legacy address bound", async () => {
  const f = fixture();
  for (const payment_ref of ["", "a".repeat(63), "A".repeat(64), 42, null, INVOICE]) {
    const res = await f.handler(status({ hash: HASH, payment_ref }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_payment_ref" });
  }
  const conflict = await f.handler(status({ hash: HASH, payment_ref: PAYMENT_REF, address: "bc1qexample" }));
  expect(conflict.status).toBe(400);
  expect(await conflict.json()).toEqual({ error: "conflicting_selectors" });
  const longAddress = await f.handler(status({ hash: HASH, address: INVOICE }));
  expect(longAddress.status).toBe(400);
  expect(await longAddress.json()).toEqual({ error: "invalid_address" });
});

test("status cannot borrow the default rail's denomination or confirmation policy", async () => {
  const f = fixture();
  for (const rail of ["bitcoin", "unknown", "__proto__"]) {
    f.orders.tryAddOrder({ rail, order_index: 9, address: "bc1qexample", hash: HASH, expected_atomic: 10_000,
      credit_micros: 2_000_000, received_atomic: 0, created_at: Date.now(), rate_usd: RATE }, 1_000);
    const res = await f.handler(status({ hash: HASH, address: "bc1qexample" }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "payment_status_unavailable" });
    f.orders.removeOrder(9, rail);
  }
});
