// pending_orders store invariants around the composite (rail, order_index) key: two rails allocate their
// integer indexes independently, so the same index must coexist across rails while every mutation stays
// scoped to its own rail — and the open-order cap spans ALL rails (a global DoS bound, not per-rail).
import { test, expect, afterEach } from "bun:test";
import { unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import { MAX_LIGHTNING_OPEN_ORDERS, openOrderStore, type NewPendingOrder } from "../src/ledger/orders";

const PENDING = "/tmp/nullsink-orders-pending.db";
const rm = (p: string) => {
  for (const s of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(p + s);
    } catch {
      /* not present */
    }
  }
};
afterEach(() => {
  rm(PENDING);
});

test("removeOrder returns false when no row matches (rail, order_index)", () => {
  const store = openOrderStore(":memory:");
  store.tryAddOrder({ rail: "monero", order_index: 1, address: "a1", hash: "h", expected_atomic: 1, credit_micros: 1, received_atomic: 0, created_at: 1, rate_usd: 0 }, Number.MAX_SAFE_INTEGER);
  expect(store.removeOrder(2, "monero")).toBe(false); // nonexistent index → nothing deleted
  expect(store.removeOrder(1, "bitcoin")).toBe(false); // right index, wrong rail → composite-PK miss
  expect(store.removeOrder(1, "monero")).toBe(true); // the real row
  store.db.close();
});

test("composite key isolates rails: same index coexists, and removeOrder/openOrders/reapExpired only touch their own rail", () => {
  rm(PENDING);
  const store = openOrderStore(PENDING);
  const mk = (rail: string, idx: number, createdAt: number) => ({ rail, order_index: idx, address: `${rail}${idx}`, hash: `h${rail}${idx}`, expected_atomic: 1, credit_micros: 1, received_atomic: 0, created_at: createdAt, rate_usd: 0 });
  expect(store.tryAddOrder(mk("monero", 5, 1000), Number.MAX_SAFE_INTEGER)).toBe(true);
  expect(store.tryAddOrder(mk("bitcoin", 5, 1000), Number.MAX_SAFE_INTEGER)).toBe(true); // same index, no PK collision
  expect(store.openOrders().length).toBe(2);
  expect(store.openOrders("monero").map((o) => o.address)).toEqual(["monero5"]); // rail-scoped read
  expect(store.openOrders("bitcoin").map((o) => o.address)).toEqual(["bitcoin5"]);

  // THE critical path: removeOrder defaults to monero (what settle calls today) and must NOT touch bitcoin-5:
  expect(store.removeOrder(5)).toBe(true);
  expect(store.openOrders("monero").length).toBe(0);
  expect(store.openOrders("bitcoin").length).toBe(1); // bitcoin-5 survived the monero delete

  // a rail-scoped purge reaps only its own rail:
  store.reapExpired("monero", 3000, 1000); // nothing monero remains; bitcoin-5 (created 1000 < 2000) must stay
  expect(store.openOrders("bitcoin").length).toBe(1);
  store.reapExpired("bitcoin", 3000, 1000);
  expect(store.openOrders("bitcoin").length).toBe(0); // now reaped
  store.db.close();
});

test("MAX_OPEN_ORDERS is a GLOBAL cap across rails: interleaved monero+bitcoin claims never overshoot", () => {
  rm(PENDING);
  const store = openOrderStore(PENDING);
  const mk = (rail: string, idx: number) => ({ rail, order_index: idx, address: `${rail}${idx}`, hash: `h${rail}${idx}`, expected_atomic: 1, credit_micros: 1, received_atomic: 0, created_at: 1, rate_usd: 0 });
  const cap = 3;
  expect(store.tryAddOrder(mk("monero", 0), cap)).toBe(true);
  expect(store.tryAddOrder(mk("bitcoin", 0), cap)).toBe(true); // same index, other rail → no PK clash
  expect(store.tryAddOrder(mk("monero", 1), cap)).toBe(true);
  expect(store.tryAddOrder(mk("bitcoin", 1), cap)).toBe(false); // count is 3, not < 3 → rejected (cap spans rails)
  expect(store.tryAddOrder(mk("monero", 2), cap)).toBe(false);
  expect(store.openCount()).toBe(3); // never overshot
  store.db.close();
});

const invoiceOrder = (index = 1): NewPendingOrder => ({
  rail: "lightning", order_index: index, address: "lnbcrt1invoice", hash: "key-hash",
  expected_atomic: 1_000_000, credit_micros: 2_000_000, received_atomic: 0, created_at: 10_000,
  rate_usd: 100_000, payment_ref: index.toString(16).padStart(64, "0"), expires_at: 910_000,
});

test("without saved cleanup settings, age limits still respect a known quote", () => {
  const store = openOrderStore(":memory:");
  const quote = { ...invoiceOrder(), rail: "bitcoin", payment_ref: null };
  store.tryAddOrder(quote, 10);
  store.reapExpired("bitcoin", quote.expires_at!, 2000, 1000);
  expect(store.openCount()).toBe(1);
  store.reapExpired("bitcoin", quote.expires_at! + 1, 2000, 1000);
  expect(store.openCount()).toBe(0);
  store.db.close();
});

test("address cleanup uses the original grace and backstop, once, across timing changes", () => {
  rm(PENDING);
  const initial = { ttlMs: 4000, graceMs: 500, backstopMs: 9000 };
  const seed = openOrderStore(PENDING);
  const base = { ...invoiceOrder(), rail: "monero", payment_ref: null, expires_at: null };
  seed.tryAddOrder(base, 10); // pre-upgrade, no deadline
  seed.tryAddOrder(invoiceOrder(), 10);
  seed.db.close();

  const first = openOrderStore(PENDING, initial);
  expect(first.openOrders("monero")[0]!.expires_at).toBeNull();
  first.backfillAddressDeadlines();
  expect(first.openOrders("monero")[0]!.expires_at).toBe(14_000);
  first.tryAddOrder({ ...base, order_index: 2, expires_at: 14_000 }, 10);
  first.markSeen(2, "monero", 11_000);
  first.db.close();

  const shorter = openOrderStore(PENDING, { ttlMs: 1000, graceMs: 100, backstopMs: 2000 });
  shorter.backfillAddressDeadlines();
  shorter.reapExpired("monero", 14_500, 2000, 1100); // exact grace boundary
  expect(shorter.openOrders("monero").map(o => o.expires_at)).toEqual([14_000, 14_000]);
  shorter.db.close();

  const longer = openOrderStore(PENDING, { ttlMs: 10_000, graceMs: 2000, backstopMs: 30_000 });
  longer.backfillAddressDeadlines();
  longer.reapExpired("monero", 14_501, 30_000, 12_000);
  expect(longer.openOrders("monero").map(o => o.order_index)).toEqual([2]);
  longer.reapExpired("monero", 19_000, 30_000, 12_000);
  expect(longer.openOrders("monero")).toHaveLength(1);
  longer.reapExpired("monero", 19_001, 30_000, 12_000);
  longer.reapExpired("lightning", 1_000_000, 1, 1);
  expect(longer.openOrders()).toEqual([expect.objectContaining(invoiceOrder())]);
  longer.db.close();
});

test("existing pending database migrates additively and preserves Lightning metadata across reopen", () => {
  rm(PENDING);
  const old = new Database(PENDING);
  old.run(`CREATE TABLE pending_orders (
    rail TEXT NOT NULL DEFAULT 'monero', order_index INTEGER NOT NULL, address TEXT NOT NULL,
    hash TEXT NOT NULL, expected_atomic INTEGER NOT NULL, credit_micros INTEGER NOT NULL,
    received_atomic INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
    rate_usd REAL NOT NULL DEFAULT 0, seen_at INTEGER, PRIMARY KEY (rail, order_index))`);
  old.run("INSERT INTO pending_orders VALUES ('bitcoin', 1, 'bc1legacy', 'legacy-key', 1000, 2000000, 0, 10000, 100000, 20000)");
  old.close();

  const first = openOrderStore(PENDING);
  expect(first.openOrders("bitcoin")).toEqual([expect.objectContaining({
    address: "bc1legacy", hash: "legacy-key", seen_at: 20_000, payment_ref: null, expires_at: null,
  })]);
  expect(first.tryAddOrder(invoiceOrder(), 100)).toBe(true);
  first.db.close();

  const reopened = openOrderStore(PENDING);
  expect(reopened.openOrders("bitcoin")[0]!.payment_ref).toBeNull();
  expect(reopened.openOrders("lightning")).toEqual([expect.objectContaining(invoiceOrder())]);
  expect(reopened.openOrderByHashPaymentRef("key-hash", invoiceOrder().payment_ref!)).not.toBeNull();
  reopened.db.close();
});

test.each([
  { payment_ref: undefined }, { payment_ref: null }, { payment_ref: "z".repeat(64) },
  { payment_ref: "a".repeat(63) }, { expires_at: undefined }, { expires_at: null },
  { expires_at: 0 }, { expires_at: -1 }, { expires_at: 1.5 }, { expires_at: Number.MAX_SAFE_INTEGER + 1 },
])("Lightning metadata is required before insertion: %j", (patch) => {
  const store = openOrderStore(":memory:");
  expect(() => store.tryAddOrder({ ...invoiceOrder(), ...patch }, 100)).toThrow("invalid Lightning order metadata");
  expect(store.openCount()).toBe(0);
  store.db.close();
});

test("payment-ref lookup is scoped to the exact key and Lightning; invoice hashes cannot alias within a rail", () => {
  const store = openOrderStore(":memory:");
  const invoice = invoiceOrder();
  store.tryAddOrder(invoice, 100);
  store.tryAddOrder({ ...invoice, rail: "bitcoin", hash: "other-key", address: "bc1address" }, 100);
  expect(store.openOrderByHashPaymentRef("key-hash", invoice.payment_ref!)?.rail).toBe("lightning");
  expect(store.openOrderByHashPaymentRef("other-key", invoice.payment_ref!)).toBeNull();
  expect(store.openOrderByHashPaymentRef("key-hash", "f".repeat(64))).toBeNull();
  expect(() => store.tryAddOrder({ ...invoice, order_index: 2, hash: "another-key" }, 100)).toThrow();
  expect(store.openCount()).toBe(2);
  store.db.close();
});

test("Lightning's atomic ceiling holds across connections and leaves space for address rails", () => {
  rm(PENDING);
  const a = openOrderStore(PENDING);
  const b = openOrderStore(PENDING);
  for (let index = 1; index <= MAX_LIGHTNING_OPEN_ORDERS; index++)
    expect((index % 2 ? a : b).tryAddOrder(invoiceOrder(index), 100)).toBe(true);
  expect(a.tryAddOrder(invoiceOrder(51), 100)).toBe(false);
  expect(b.tryAddOrder(invoiceOrder(52), 100)).toBe(false);
  expect(b.tryAddOrder({ ...invoiceOrder(), rail: "bitcoin", payment_ref: null, expires_at: null }, 100)).toBe(true);
  expect(a.openCount()).toBe(51);
  a.db.close();
  b.db.close();
});

test("a small global ceiling reserves one address slot and still caps the total", () => {
  const store = openOrderStore(":memory:");
  expect(store.tryAddOrder(invoiceOrder(), 1)).toBe(false);
  expect(store.tryAddOrder(invoiceOrder(), 2)).toBe(true);
  expect(store.tryAddOrder(invoiceOrder(2), 2)).toBe(false);
  expect(store.tryAddOrder({ ...invoiceOrder(), rail: "bitcoin", payment_ref: null, expires_at: null }, 2)).toBe(true);
  expect(store.tryAddOrder(invoiceOrder(2), 2)).toBe(false);
  expect(store.openCount()).toBe(2);
  store.db.close();
});
