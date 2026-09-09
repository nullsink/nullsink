import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrderStore, type NewPendingOrder } from "../src/ledger/orders";
import { openDb } from "../src/ledger/db";
import { settle, settlePayments } from "../src/ledger/settle";
import type { Incoming } from "../src/rails/types";
import { SATS_PER_BTC, MSATS_PER_SAT } from "../src/rails/units";
import { drainCreditOutbox } from "./support/drain";

const NOW = 10_000_000;
const REF = "a".repeat(64);
const CFG = { rail: "lightning", asset: "lightning", scale: SATS_PER_BTC * MSATS_PER_SAT };
const order = (patch: Partial<NewPendingOrder> = {}): NewPendingOrder => ({
  rail: "lightning", order_index: 1, address: "lnbcrt1invoice", hash: "key-hash", payment_ref: REF,
  expires_at: 901_000, created_at: 1_000, expected_atomic: 1_000_000, credit_micros: 2_000_000,
  received_atomic: 0, rate_usd: 100_000, ...patch,
});
const incoming = (patch: Partial<Incoming> = {}): Incoming => ({
  orderIndex: 1, idempotencyKey: `lightning:${REF}`, amount: 1_000_000, confirmations: 0, final: true, ...patch,
});

test("Lightning settlement never age-reaps; a late authoritative receipt still books exact millisatoshis", () => {
  const store = openOrderStore(":memory:");
  store.tryAddOrder(order(), 100);
  store.markSeen(1, "lightning", 500_000); // An ACCEPTED payment may outlast the invoice deadline.
  expect(settlePayments([], store, NOW, CFG)).toBe(0);
  expect(store.openCount()).toBe(1);
  expect(() => settle([], store, NOW, { ...CFG, backstopMs: 1 })).toThrow("invoice-specific cleanup");
  expect(store.openCount()).toBe(1);

  expect(settlePayments([incoming({ amount: 1_100_001 })], store, NOW, CFG)).toBe(1);
  expect(store.openCount()).toBe(0);
  expect(store.listUnackedCredits()).toEqual([
    { idempotency_key: `lightning:${REF}`, hash: "key-hash", micros: 2_200_002 },
  ]);
  expect(store.listRevenue()).toEqual([
    { at: NOW, asset: "lightning", asset_atomic: 1_100_001, scale: 100_000_000_000, usd_micros: 2_200_002, gross_micros: 1_100_001 },
  ]);
  store.db.close();
});

test("a crash after settlement and lost delivery acknowledgement retain one durable Lightning credit", () => {
  const directory = mkdtempSync(join(tmpdir(), "nullsink-lightning-settle-"));
  const path = join(directory, "pending.db");
  const balances = openDb(":memory:");
  let store = openOrderStore(path);
  try {
    store.tryAddOrder(order(), 100);
    expect(settlePayments([incoming()], store, NOW, CFG)).toBe(1);
    store.db.close();
    store = openOrderStore(path);
    expect(store.openCount()).toBe(0);
    const obligation = store.listUnackedCredits()[0]!;
    expect(obligation.hash).toBe("key-hash");
    expect(settlePayments([incoming()], store, NOW + 1, CFG)).toBe(0);

    // The ledger commits; its acknowledgement is lost before the payments store sees it.
    expect(balances.creditOnce(obligation.hash, obligation.micros, obligation.idempotency_key, NOW + 2)).toBe(true);
    expect(store.listUnackedCredits()).toHaveLength(1);
    drainCreditOutbox(store, balances, NOW + 3);
    expect(balances.getBalance("key-hash")).toBe(2_000_000);
    expect(store.listUnackedCredits()).toEqual([]);
    expect(store.db.query("SELECT hash, micros FROM credit_outbox").all()).toEqual([{ hash: "", micros: 0 }]);
    expect(store.listRevenue()).toHaveLength(1);
  } finally {
    store.db.close();
    balances.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed settlement transaction rolls back obligation, sale and invoice retirement together", () => {
  const store = openOrderStore(":memory:");
  store.tryAddOrder(order(), 100);
  store.db.run("CREATE TRIGGER fail_sale BEFORE INSERT ON revenue BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
  expect(() => settlePayments([incoming()], store, NOW, CFG)).toThrow("test write failure");
  expect(store.openCount()).toBe(1);
  expect(store.listUnackedCredits()).toEqual([]);
  expect(store.listRevenue()).toEqual([]);
  store.db.run("DROP TRIGGER fail_sale");
  expect(settlePayments([incoming()], store, NOW + 1, CFG)).toBe(1);
  store.db.close();
});

test.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "an invalid received amount preserves the invoice and creates no obligation: %j", (amount) => {
    const store = openOrderStore(":memory:");
    store.tryAddOrder(order(), 100);
    expect(() => settlePayments([incoming({ amount })], store, NOW, CFG)).toThrow("invalid settlement amount");
    expect(store.openCount()).toBe(1);
    expect(store.listUnackedCredits()).toEqual([]);
    expect(store.listRevenue()).toEqual([]);
    store.db.close();
  },
);

test.each([
  { expected_atomic: 0 }, { expected_atomic: -1 }, { expected_atomic: 1.5 },
  { expected_atomic: Number.MAX_SAFE_INTEGER + 1 }, { credit_micros: -1 },
  { credit_micros: Number.MAX_SAFE_INTEGER + 1 }, { rate_usd: -1 },
  { expected_atomic: 1, credit_micros: Number.MAX_SAFE_INTEGER }, // Derived credit overflows.
  { rate_usd: Number.MAX_VALUE }, // Derived gross overflows.
])("invalid stored/derived money preserves the invoice: %j", (patch) => {
  const store = openOrderStore(":memory:");
  store.tryAddOrder(order(patch), 100);
  expect(() => settlePayments([incoming()], store, NOW, CFG)).toThrow("invalid settlement amount");
  expect(store.openCount()).toBe(1);
  expect(store.listUnackedCredits()).toEqual([]);
  expect(store.listRevenue()).toEqual([]);
  store.db.close();
});

test("an unsafe aggregate is rejected before a valid sibling can be booked or an old order reaped", () => {
  const store = openOrderStore(":memory:");
  store.tryAddOrder(order({ rail: "bitcoin", payment_ref: null, expires_at: null }), 100);
  store.tryAddOrder(order({ rail: "bitcoin", order_index: 2, payment_ref: null, expires_at: null }), 100);
  const batch = [
    incoming({ idempotencyKey: "bitcoin:first" }),
    incoming({ orderIndex: 2, idempotencyKey: "bitcoin:overflow", amount: Number.MAX_SAFE_INTEGER }),
    incoming({ orderIndex: 2, idempotencyKey: "bitcoin:overflow", amount: 1 }),
  ];
  expect(() => settle(batch, store, NOW, { rail: "bitcoin", asset: "bitcoin", scale: SATS_PER_BTC, backstopMs: 1 }))
    .toThrow("invalid settlement amount");
  expect(store.openCount()).toBe(2);
  expect(store.listUnackedCredits()).toEqual([]);
  expect(store.listRevenue()).toEqual([]);
  store.db.close();
});

test("the shared settlement operation remains synchronous", () => {
  const store = openOrderStore(":memory:");
  expect(settlePayments([], store, NOW, CFG)).toBe(0);
  store.db.close();
});
