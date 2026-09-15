import { afterEach, expect, test } from "bun:test";
import { makeLightningPayments } from "../src/lightning-payments";
import { openOrderStore, type NewPendingOrder } from "../src/ledger/orders";
import { openDb } from "../src/ledger/db";
import { LndError, type InvoiceObservation, type InvoiceWatch, type LightningChannel, type makeLnd } from "../src/rails/lnd";

const NOW = 1_800_000_000_000;
const databases: { close(): void }[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function channel(overrides: Partial<LightningChannel> = {}): LightningChannel {
  return { channelPoint: `${"ab".repeat(32)}:0`, active: true, remoteBalanceSat: 1_000_000,
    remoteReserveSat: 0, maxPendingMsat: 1_000_000_000, minHtlcMsat: 0,
    maxAcceptedHtlcs: 483, pendingIncomingSat: [], ...overrides };
}

function order(index: number, overrides: Partial<NewPendingOrder> = {}): NewPendingOrder {
  return { rail: "lightning", order_index: index, address: `ln-invoice-${index}`, hash: `key-${index}`,
    expected_atomic: 1_000_000, credit_micros: 1_000_000, received_atomic: 0, created_at: NOW,
    rate_usd: 100_000, payment_ref: index.toString(16).padStart(64, "0"), expires_at: NOW + 900_000,
    ...overrides };
}

function settled(index: number, amount = 1_000_000): InvoiceObservation {
  return { state: "settled", incoming: { orderIndex: index, idempotencyKey: `lightning:${index.toString(16).padStart(64, "0")}`,
    amount, confirmations: 0, final: true } };
}

function fixture(input: { enabled?: boolean; maxOpenOrders?: number; onEnqueued?: (count: number) => void;
  onAlert?: (message: string) => void; onSyncRecovered?: (ms: number) => void } = {}) {
  const orders = openOrderStore(":memory:");
  databases.push(orders.db);
  let time = NOW;
  let elapsed = 0;
  const created: number[] = [];
  const observed = new Map<number, InvoiceObservation | Error>();
  const watches: InvoiceWatch[] = [];
  const receiver: ReturnType<typeof makeLnd> = {
    async getInfo() { return { ready: true }; },
    async createInvoice(sats) {
      created.push(sats);
      return { orderIndex: 100 + created.length, expectedMsat: sats * 1000,
        paymentRef: (100 + created.length).toString(16).padStart(64, "0"),
        invoice: `ln-invoice-${100 + created.length}`, expiresAt: time + 2_700_000 };
    },
    async lookupInvoice(watch) {
      watches.push(watch);
      const value = observed.get(watch.orderIndex) ?? { state: "pending", detected: false };
      if (value instanceof Error) throw value;
      return value;
    },
    async listChannels() { return [channel()]; },
  };
  const config = { receiver, orders, enabled: input.enabled ?? true, maxOpenOrders: input.maxOpenOrders ?? 1000,
    now: () => time, monotonicNow: () => elapsed, onEnqueued: input.onEnqueued, onAlert: input.onAlert,
    onSyncRecovered: input.onSyncRecovered };
  return { orders, receiver, observed, watches, created, config, worker: makeLightningPayments(config),
    add(index: number, overrides: Partial<NewPendingOrder> = {}) {
      expect(orders.tryAddOrder(order(index, overrides), config.maxOpenOrders)).toBe(true);
    },
    advance(ms: number) { time += ms; elapsed += ms; },
    advanceWall(ms: number) { time += ms; },
  };
}

test("startup reconciles before cached admission; customer checks perform no node calls", async () => {
  const f = fixture();
  f.add(1);
  expect(f.worker.available()).toBe(false);
  expect(f.worker.reserve(1_000_000)).toBeUndefined();
  await f.worker.poll();
  expect(f.watches).toEqual([{ orderIndex: 1, paymentRef: "0".repeat(63) + "1", expectedMsat: 1_000_000 }]);
  f.receiver.getInfo = async () => { throw new Error("must use the cache"); };
  f.receiver.listChannels = async () => { throw new Error("must use the cache"); };
  expect(f.worker.available()).toBe(true);
  expect(f.worker.status()).toEqual({ issue: null });
});

test("manual admission pause and the default still reconcile paid invoices", async () => {
  const f = fixture({ enabled: false });
  f.add(1);
  f.observed.set(1, settled(1));
  await f.worker.poll();
  expect(f.orders.openCount()).toBe(0);
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: "paused" });
  expect(f.worker.reserve(1000)).toBeUndefined();
  const { enabled: _, ...config } = f.config;
  const defaultWorker = makeLightningPayments(config);
  await defaultWorker.poll();
  expect(defaultWorker.available()).toBe(false);
});

test("expired OPEN and ACCEPTED invoices survive indefinitely, and detected is durable without fake amounts", async () => {
  const f = fixture();
  f.add(1, { created_at: 1, expires_at: 900_001 });
  f.add(2, { created_at: 1, expires_at: 900_001 });
  f.observed.set(2, { state: "pending", detected: true });
  await f.worker.poll();
  f.advance(90 * 86_400_000);
  await makeLightningPayments(f.config).poll();
  expect(f.orders.openOrders("lightning").map((value) => [value.order_index, value.seen_at, value.received_atomic]))
    .toEqual([[1, null, 0], [2, NOW, 0]]);
  expect(f.orders.unackedCreditCount()).toBe(0);
});

test("only authoritative canceled invoices are removed; unrelated rails keep their mappings", async () => {
  const f = fixture();
  f.add(1, { expires_at: NOW + 900_000 });
  f.add(2, { rail: "bitcoin", payment_ref: null, expires_at: null });
  f.observed.set(1, { state: "canceled" });
  await f.worker.poll();
  expect(f.orders.openOrders().map((value) => value.rail)).toEqual(["bitcoin"]);
  expect(f.orders.listRevenue()).toEqual([]);
  expect(f.orders.unackedCreditCount()).toBe(0);
});

test("settled overpayment creates one exact credit obligation; replay and ambiguous acknowledgement do not double credit", async () => {
  const wakes: number[] = [];
  const f = fixture({ onEnqueued: (count) => wakes.push(count) });
  f.add(1);
  f.observed.set(1, settled(1, 1_100_123));
  await f.worker.poll();
  expect(f.orders.openCount()).toBe(0);
  expect(wakes).toEqual([1]);
  expect(f.orders.listRevenue()).toEqual([{ at: NOW, asset: "lightning", asset_atomic: 1_100_123,
    scale: 100_000_000_000, usd_micros: 1_100_123, gross_micros: 1_100_123 }]);
  const credit = f.orders.listUnackedCredits()[0]!;
  expect(credit.hash).toBe("key-1");
  const ledger = openDb(":memory:");
  databases.push(ledger.db);
  expect(ledger.creditOnce(credit.hash, credit.micros, credit.idempotency_key, NOW)).toBe(true);
  // The receiver committed but its ACK was lost. Restart and redelivery retain the same durable key.
  await makeLightningPayments(f.config).poll();
  expect(ledger.creditOnce(credit.hash, credit.micros, credit.idempotency_key, NOW)).toBe(false);
  expect(ledger.getBalance(credit.hash)).toBe(1_100_123);
  f.orders.ackCredit(credit.idempotency_key, NOW);
  expect(f.orders.listUnackedCredits()).toEqual([]);
  expect(f.orders.db.query("SELECT hash, micros FROM credit_outbox").get()).toEqual({ hash: "", micros: 0 });
  expect(f.orders.listRevenue()).toHaveLength(1);
});

test("a transport error retains its mapping while another valid invoice settles, then recovers after a full pass", async () => {
  const f = fixture();
  f.add(1); f.add(2);
  await f.worker.poll();
  f.observed.set(1, new LndError("unavailable"));
  f.observed.set(2, settled(2));
  await f.worker.poll();
  expect(f.orders.openOrders().map((value) => value.order_index)).toEqual([1]);
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: "unavailable" });
  f.observed.delete(1);
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
});

test("lookup uncertainty closes admission before another stalled lookup finishes", async () => {
  const f = fixture();
  f.add(1); f.add(2);
  await f.worker.poll();
  const entered = deferred<void>();
  const slow = deferred<InvoiceObservation>();
  f.receiver.lookupInvoice = async (watch) => {
    if (watch.orderIndex === 1) throw new LndError("unavailable");
    entered.resolve();
    return slow.promise;
  };
  const poll = f.worker.poll();
  await entered.promise;
  expect(f.worker.available()).toBe(false);
  expect(f.worker.reserve(1000)).toBeUndefined();
  slow.resolve({ state: "pending", detected: false });
  await poll;
});

test.each(["missing_invoice", "wrong_node"] as const)("%s requires repair and process restart before admission, while repaired reads can settle", async (code) => {
  const f = fixture();
  f.add(1);
  f.observed.set(1, new LndError(code));
  await f.worker.poll();
  f.observed.set(1, settled(1));
  await f.worker.poll();
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: code });
  const restarted = makeLightningPayments(f.config);
  expect(restarted.available()).toBe(false);
  await restarted.poll();
  expect(restarted.available()).toBe(true);
});

test("getInfo identity failure aborts before any invoice read", async () => {
  const f = fixture();
  f.add(1);
  f.observed.set(1, settled(1));
  f.receiver.getInfo = async () => { throw new LndError("wrong_node"); };
  await f.worker.poll();
  expect(f.watches).toEqual([]);
  expect(f.orders.openCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: "wrong_node" });
});

test("transport failure retains orders, closes admission, alerts and recovers once", async () => {
  const code = "unavailable";
  const messages: string[] = [];
  const wakes: number[] = [];
  const f = fixture({ onAlert: (message) => messages.push(message), onEnqueued: (count) => wakes.push(count) });
  f.add(1);
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
  f.watches.length = 0;
  let channelReads = 0;
  f.receiver.listChannels = async () => { channelReads++; return [channel()]; };
  f.observed.set(1, settled(1));
  f.receiver.getInfo = async () => {
    throw new LndError("unavailable");
  };
  const retained = f.orders.openOrders("lightning");
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: code });
  expect(f.worker.available()).toBe(false);
  expect(f.worker.reserve(1000)).toBeUndefined();
  f.advance(59_999);
  await f.worker.poll();
  expect(messages).toEqual([]);
  f.advance(1);
  await f.worker.poll();
  expect(messages).toEqual([`LIGHTNING UNAVAILABLE: ${code}; inspect receiver and admission evidence`]);
  expect(f.orders.openOrders("lightning")).toEqual(retained);
  expect(f.orders.unackedCreditCount()).toBe(0);
  expect(f.watches).toEqual([]);
  expect(channelReads).toBe(0);

  f.receiver.getInfo = async () => ({ ready: true });
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: null });
  expect(f.worker.available()).toBe(true);
  expect(f.orders.openCount()).toBe(0);
  expect(f.orders.unackedCreditCount()).toBe(1);
  await f.worker.poll();
  expect(f.watches).toHaveLength(1);
  expect(f.orders.listRevenue()).toHaveLength(1);
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(wakes).toEqual([1]);
  expect(messages).toHaveLength(1);
});

test("a wrong-node observation invalidates every terminal result in its batch", async () => {
  const f = fixture();
  f.add(1); f.add(2); f.add(3);
  f.observed.set(1, settled(1));
  f.observed.set(2, { state: "canceled" });
  f.observed.set(3, new LndError("wrong_node"));
  await f.worker.poll();
  expect(f.orders.openCount()).toBe(3);
  expect(f.orders.unackedCreditCount()).toBe(0);
});

test("polls are single-flight and 50 outstanding invoices use at most five concurrent lookups", async () => {
  const f = fixture();
  for (let i = 1; i <= 50; i++) f.add(i);
  let active = 0;
  let peak = 0;
  let calls = 0;
  const gate = deferred<void>();
  f.receiver.lookupInvoice = async () => {
    calls++; active++; peak = Math.max(peak, active);
    await gate.promise;
    active--;
    return { state: "pending", detected: false };
  };
  const first = f.worker.poll();
  expect(f.worker.poll()).toBe(first);
  await Promise.resolve();
  expect(calls).toBe(5);
  gate.resolve();
  await first;
  expect(calls).toBe(50);
  expect(peak).toBe(5);
});

test.each([
  ["underpayment", 999_999], ["zero", 0], ["negative", -1], ["fractional", 1_000_000.5],
  ["unsafe", Number.MAX_SAFE_INTEGER + 1], ["infinite", Infinity], ["NaN", NaN],
] as const)("%s settled amount preserves that order while another valid settlement proceeds", async (_, amount) => {
  const f = fixture();
  f.add(1); f.add(2);
  f.observed.set(1, settled(1, amount));
  f.observed.set(2, settled(2));
  await f.worker.poll();
  expect(f.orders.openOrders().map((value) => value.order_index)).toEqual([1]);
  expect(f.orders.listUnackedCredits().map((value) => value.hash)).toEqual(["key-2"]);
  expect(f.worker.status()).toEqual({ issue: "invalid_response" });
});

test.each([
  { credit_micros: Number.MAX_SAFE_INTEGER },
  { rate_usd: Number.MAX_VALUE },
])("unsafe derived credit or gross cannot retire an invoice", async (overrides) => {
  const f = fixture();
  f.add(1, overrides);
  f.observed.set(1, settled(1, 2_000_000));
  await f.worker.poll();
  expect(f.orders.openCount()).toBe(1);
  expect(f.orders.unackedCreditCount()).toBe(0);
  expect(f.orders.listRevenue()).toEqual([]);
  expect(f.worker.available()).toBe(false);
});

test.each([
  "UPDATE pending_orders SET payment_ref = NULL",
  "UPDATE pending_orders SET expected_atomic = 1001",
  "UPDATE pending_orders SET expires_at = NULL",
  "UPDATE pending_orders SET order_index = 0",
])("malformed stored watch is never sent to the receiver: %s", async (sql) => {
  const f = fixture();
  f.add(1);
  f.orders.db.run(sql);
  await f.worker.poll();
  expect(f.watches).toEqual([]);
  expect(f.orders.openCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: "invalid_response" });
});

test("settlement invalidates old headroom synchronously before retiring its reservation", async () => {
  const f = fixture();
  f.add(1);
  f.receiver.listChannels = async () => [channel({ remoteBalanceSat: 2000, maxPendingMsat: 2_000_000 })];
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
  f.observed.set(1, settled(1));
  const original = f.orders.commitSettlement;
  f.orders.commitSettlement = (...args) => {
    expect(f.worker.reserve(1000)).toBeUndefined();
    const changed = original(...args);
    expect(f.worker.reserve(1_001_000)).toBeUndefined();
    return changed;
  };
  const entered = deferred<void>();
  const updated = deferred<LightningChannel[]>();
  f.receiver.listChannels = async () => { entered.resolve(); return updated.promise; };
  const poll = f.worker.poll();
  await entered.promise;
  expect(f.orders.openCount()).toBe(0);
  expect(f.worker.available()).toBe(false);
  updated.resolve([channel({ remoteBalanceSat: 1000, maxPendingMsat: 1_000_000 })]);
  await poll;
  expect(f.worker.reserve(1_001_000)).toBeUndefined();
  expect(f.worker.reserve(1_000_000)).toBeTypeOf("object");
});

test("stale and backward-clock snapshots fail closed and refresh on a successful pass", async () => {
  const f = fixture();
  await f.worker.poll();
  f.advance(14_999);
  expect(f.worker.available()).toBe(true);
  f.advance(1);
  expect(f.worker.status()).toEqual({ issue: "stale" });
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
  f.advance(-1);
  expect(f.worker.available()).toBe(false);
});

test("slow channel reads cannot publish a snapshot whose evidence has already expired", async () => {
  const f = fixture();
  f.receiver.listChannels = async () => { f.advance(15_000); return [channel()]; };
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
});

test("remaining capacity includes stored faces and concurrent creates; release requires another full pass", async () => {
  const f = fixture();
  f.add(1);
  f.receiver.listChannels = async () => [channel({ remoteBalanceSat: 3000, maxPendingMsat: 3_000_000 })];
  await f.worker.poll();
  const first = f.worker.reserve(1_000_000)!;
  const second = f.worker.reserve(1_000_000)!;
  expect(first).toBeTypeOf("object");
  expect(second).toBeTypeOf("object");
  expect(f.worker.reserve(1000)).toBeUndefined();
  first.release(); first.release(); // Release is idempotent, and a failed create cannot silently reuse pre-error evidence.
  expect(f.worker.available()).toBe(false);
  second.release();
  await f.worker.poll();
  expect(f.worker.reserve(2_000_000)).toBeTypeOf("object");
});

test.each([0, -1000, 1, 1001, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("unsafe or non-whole-sat reservation %s is refused", async (value) => {
  const f = fixture();
  await f.worker.poll();
  expect(f.worker.reserve(value)).toBeUndefined();
});

test("Lightning and global order caps include in-flight creates and preserve a slot for address rails", async () => {
  const f = fixture({ maxOpenOrders: 4 });
  f.add(1); f.add(2);
  await f.worker.poll();
  expect(f.worker.reserve(1000)).toBeTypeOf("object");
  expect(f.worker.reserve(1000)).toBeUndefined();
  const g = fixture({ maxOpenOrders: 4 });
  g.add(1);
  g.add(2, { rail: "bitcoin", payment_ref: null, expires_at: null });
  g.add(3, { rail: "monero", payment_ref: null, expires_at: null });
  await g.worker.poll();
  expect(g.worker.reserve(1000)).toBeTypeOf("object");
  expect(g.worker.reserve(1000)).toBeUndefined();
  const h = fixture({ maxOpenOrders: 1 });
  await h.worker.poll();
  expect(h.worker.reserve(1000)).toBeUndefined();
});

test("50 retained Lightning invoices stop Lightning admission while leaving the global cap unused", async () => {
  const f = fixture();
  for (let i = 1; i <= 50; i++) f.add(i);
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: "busy" });
  expect(f.worker.reserve(1000)).toBeUndefined();
  expect(f.orders.openCount()).toBe(50);
});

test("an order inserted during channel refresh cannot inherit readiness without reconciliation", async () => {
  const f = fixture();
  const entered = deferred<void>();
  const channels = deferred<LightningChannel[]>();
  f.receiver.listChannels = async () => { entered.resolve(); return channels.promise; };
  const poll = f.worker.poll();
  await entered.promise;
  f.add(1);
  channels.resolve([channel()]);
  await poll;
  expect(f.worker.available()).toBe(false);
  expect(f.watches).toEqual([]);
  await f.worker.poll();
  expect(f.watches).toHaveLength(1);
  expect(f.worker.available()).toBe(true);
});

test("a create overlapping a channel read cannot republish that older result after release", async () => {
  const f = fixture();
  await f.worker.poll();
  const entered = deferred<void>();
  const channels = deferred<LightningChannel[]>();
  f.receiver.listChannels = async () => { entered.resolve(); return channels.promise; };
  const poll = f.worker.poll();
  await entered.promise;
  const release = f.worker.reserve(1_000_000)!;
  expect(release).toBeTypeOf("object");
  f.add(1);
  release.release();
  channels.resolve([channel()]);
  await poll;
  expect(f.worker.available()).toBe(false);
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
});

test("a reservation already in flight when a poll starts prevents reopening until its order is reconciled", async () => {
  const f = fixture();
  await f.worker.poll();
  const release = f.worker.reserve(1_000_000)!;
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
  f.add(1);
  release.release();
  await f.worker.poll();
  expect(f.watches).toHaveLength(1);
  expect(f.worker.available()).toBe(true);
});

test.each([
  ["remote reserve", { remoteBalanceSat: 1000, remoteReserveSat: 100, maxPendingMsat: 2_000_000 }, 900_000],
  ["in-flight cap with truncation", { remoteBalanceSat: 1000, maxPendingMsat: 500_000, pendingIncomingSat: [200] }, 299_000],
  ["no double subtraction", { remoteBalanceSat: 1000, remoteReserveSat: 100, maxPendingMsat: 2_000_000, pendingIncomingSat: [100] }, 900_000],
] as const)("capacity respects %s", async (_, changes, usableMsat) => {
  const f = fixture();
  f.receiver.listChannels = async () => [channel({ ...changes, pendingIncomingSat: "pendingIncomingSat" in changes ? [...changes.pendingIncomingSat] : [] })];
  await f.worker.poll();
  expect(f.worker.reserve(usableMsat + 1000)).toBeUndefined();
  expect(f.worker.reserve(usableMsat)).toBeTypeOf("object");
});

test.each([
  ["inactive", { active: false }],
  ["reserve exceeds balance", { remoteBalanceSat: 100, remoteReserveSat: 101 }],
  ["in-flight amount exhausted", { maxPendingMsat: 1000, pendingIncomingSat: [1] }],
  ["HTLC slots exhausted", { maxAcceptedHtlcs: 1, pendingIncomingSat: [0] }],
  ["below minimum HTLC", { remoteBalanceSat: 1, minHtlcMsat: 1001 }],
] as const)("%s channel contributes no available headroom", async (_, changes) => {
  const f = fixture();
  f.receiver.listChannels = async () => [channel({ ...changes, pendingIncomingSat: "pendingIncomingSat" in changes ? [...changes.pendingIncomingSat] : [] })];
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: "low_capacity" });
  expect(f.worker.reserve(1000)).toBeUndefined();
});

test("channel sums use exact bounded arithmetic and duplicate channel records cannot inflate admission", async () => {
  const f = fixture();
  f.receiver.listChannels = async () => [channel(), channel()];
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: "invalid_response" });
  const large = channel({ remoteBalanceSat: Number.MAX_SAFE_INTEGER, maxPendingMsat: Number.MAX_SAFE_INTEGER });
  f.receiver.listChannels = async () => [large, channel({ channelPoint: `${"cd".repeat(32)}:1` })];
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: "invalid_response" });
  f.receiver.listChannels = async () => [channel({ remoteBalanceSat: Number.MAX_SAFE_INTEGER + 1 })];
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
});

test("admission refuses invoices below every usable channel's minimum HTLC", async () => {
  const f = fixture();
  f.receiver.listChannels = async () => [channel({ minHtlcMsat: 10_000 }),
    channel({ channelPoint: `${"cd".repeat(32)}:1`, active: false, minHtlcMsat: 1000 })];
  await f.worker.poll();
  expect(f.worker.reserve(1000)).toBeUndefined();
  expect(f.worker.reserve(9000)).toBeUndefined();
  expect(f.worker.reserve(10_000)).toBeTypeOf("object");
});

test("a large channel above the invoice minimum cannot inflate a small eligible channel's capacity", async () => {
  const f = fixture();
  f.receiver.listChannels = async () => [channel({ minHtlcMsat: 10_000 }),
    channel({ channelPoint: `${"cd".repeat(32)}:1`, remoteBalanceSat: 1, minHtlcMsat: 1000 })];
  await f.worker.poll();
  expect(f.worker.reserve(5000)).toBeUndefined();
  expect(f.worker.reserve(1000)).toBeTypeOf("object");
});

test("capacity read failure after crediting retains the obligation and blocks creation until refresh", async () => {
  const f = fixture();
  f.add(1);
  f.observed.set(1, settled(1));
  f.receiver.listChannels = async () => { throw new LndError("unavailable"); };
  await f.worker.poll();
  expect(f.orders.openCount()).toBe(0);
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.available()).toBe(false);
  f.receiver.listChannels = async () => [channel()];
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
});


test("manual admission pause does not hide receiver failures from operator diagnostics", async () => {
  const f = fixture({ enabled: false });
  f.receiver.getInfo = async () => { throw new LndError("unavailable"); };
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
  expect(f.worker.status()).toEqual({ issue: "unavailable" });
  f.receiver.getInfo = async () => ({ ready: true });
  await f.worker.poll();
  expect(f.worker.status()).toEqual({ issue: "paused" });
});

test("capacity alerts require a persistent fault and repeat inside the monitor lookback", async () => {
  const messages: string[] = [];
  const f = fixture({ onAlert: (message) => messages.push(message) });
  f.receiver.listChannels = async () => [];
  await f.worker.poll();
  f.advance(59_999);
  await f.worker.poll();
  expect(messages).toEqual([]);
  f.advance(1);
  await f.worker.poll();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("LIGHTNING UNAVAILABLE: low_capacity;");
  for (let minute = 0; minute < 20; minute++) {
    f.advance(60_000);
    await f.worker.poll();
  }
  expect(messages).toHaveLength(21);
  await f.worker.poll();
  expect(messages).toHaveLength(21);
  f.receiver.listChannels = async () => [channel()];
  f.advance(60_000);
  await f.worker.poll();
  expect(messages).toHaveLength(21);
  expect(f.worker.available()).toBe(true);
});

test("intentional pause is quiet but persistent receiver failures still alert", async () => {
  const messages: string[] = [];
  const f = fixture({ enabled: false, onAlert: (message) => messages.push(message) });
  await f.worker.poll();
  f.advance(120_000);
  await f.worker.poll();
  expect(messages).toEqual([]);
  f.receiver.getInfo = async () => { throw new LndError("unavailable"); };
  await f.worker.poll();
  f.advance(60_000);
  await f.worker.poll();
  expect(messages).toEqual(["LIGHTNING UNAVAILABLE: unavailable; inspect receiver and admission evidence"]);
});

test("changing failure reasons cannot indefinitely postpone an outage alert", async () => {
  const messages: string[] = [];
  const f = fixture({ onAlert: (message) => messages.push(message) });
  f.receiver.getInfo = async () => ({ ready: false });
  await f.worker.poll();
  f.advance(30_000);
  f.receiver.getInfo = async () => { throw new LndError("unavailable"); };
  await f.worker.poll();
  f.advance(30_000);
  f.receiver.getInfo = async () => ({ ready: false });
  await f.worker.poll();
  expect(messages).toEqual(["LIGHTNING UNAVAILABLE: not_synced; inspect receiver and admission evidence"]);
});

test("missing history alerts without a grace period and exposes no payment association", async () => {
  const messages: string[] = [];
  const f = fixture({ enabled: false, onAlert: (message) => messages.push(message) });
  f.add(1);
  f.observed.set(1, new LndError("missing_invoice"));
  await f.worker.poll();
  expect(messages).toEqual(["LIGHTNING UNAVAILABLE: missing_invoice; inspect receiver and admission evidence"]);
  expect(f.orders.openCount()).toBe(1);
  expect(messages.join()).not.toContain("key-1");
  expect(messages.join()).not.toContain("ln-invoice-1");
});

test.each([15, 45])("%i-minute invoice alerts wait until 15 minutes past expiry, survive pause and retain ACCEPTED", async (expiryMinutes) => {
  const messages: string[] = [];
  const f = fixture({ enabled: false, onAlert: (message) => messages.push(message) });
  f.add(1, { expires_at: NOW + expiryMinutes * 60_000 });
  f.observed.set(1, { state: "pending", detected: true });
  f.advance(30 * 60_000 - 1);
  await f.worker.poll();
  expect(messages).toEqual([]);
  f.advance((expiryMinutes - 15) * 60_000);
  await f.worker.poll();
  expect(messages).toEqual([]);
  f.advance(1);
  await f.worker.poll();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("LIGHTNING UNRESOLVED:");
  expect(f.orders.openCount()).toBe(1);
  f.advance(60_000);
  await f.worker.poll();
  expect(messages).toHaveLength(2);
  f.observed.set(1, { state: "canceled" });
  f.advance(60_000);
  await f.worker.poll();
  expect(messages).toHaveLength(2);
  expect(f.orders.openCount()).toBe(0);
  expect(f.orders.unackedCreditCount()).toBe(0);
});

test("brief false sync still reconciles settlement and permits exactly one reserved invoice", async () => {
  const f = fixture();
  f.add(1);
  await f.worker.poll();
  f.advance(5_000);
  f.receiver.getInfo = async () => ({ ready: false });
  f.observed.set(1, settled(1));
  await f.worker.poll();
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: null });
  const ticket = f.worker.reserve(2_001_000)!;
  expect(await ticket.create()).toMatchObject({ paymentKind: "lightning_invoice", orderIndex: 101 });
  ticket.release();
  expect(f.created).toEqual([2001]);
  await f.worker.poll();
  expect(f.orders.unackedCreditCount()).toBe(1);
});

test("startup false sync can settle retained invoices but cannot grant creation", async () => {
  const f = fixture();
  f.add(1);
  f.observed.set(1, settled(1));
  f.receiver.getInfo = async () => ({ ready: false });
  await f.worker.poll();
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: "not_synced" });
  expect(f.worker.reserve(1000)).toBeUndefined();
  expect(f.created).toEqual([]);
});

test("false passes refresh capacity but never renew the exact sync-freshness boundary", async () => {
  const f = fixture();
  await f.worker.poll();
  f.receiver.getInfo = async () => ({ ready: false });
  for (let n = 0; n < 2; n++) {
    f.advance(5_000);
    await f.worker.poll();
    expect(f.worker.available()).toBe(true);
  }
  f.advance(4_999);
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
  f.advance(1);
  expect(f.worker.status()).toEqual({ issue: "not_synced" });
  expect(f.worker.reserve(1000)).toBeUndefined();
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
  f.receiver.getInfo = async () => ({ ready: true });
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
});

test("a slow true getInfo response is dated from request start, not completion", async () => {
  const f = fixture();
  f.receiver.getInfo = async () => { f.advance(15_000); return { ready: true }; };
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
  expect(f.worker.reserve(1000)).toBeUndefined();
});

test("wall-clock rollback does not extend admission freshness", async () => {
  const f = fixture();
  await f.worker.poll();
  f.advanceWall(-86_400_000);
  f.advance(15_000);
  expect(f.worker.available()).toBe(false);
});

test("an older true poll cannot republish evidence after a newer create preflight failure", async () => {
  const f = fixture();
  await f.worker.poll();
  const ticket = f.worker.reserve(1000)!;
  const oldInfo = deferred<{ ready: boolean }>();
  let calls = 0;
  f.receiver.getInfo = async () => {
    if (++calls === 1) return oldInfo.promise;
    throw new LndError("unavailable");
  };
  const oldPoll = f.worker.poll();
  await expect(ticket.create()).rejects.toMatchObject({ code: "unavailable" });
  ticket.release();
  oldInfo.resolve({ ready: true });
  await oldPoll;
  expect(f.worker.available()).toBe(false);
  f.receiver.getInfo = async () => ({ ready: false });
  await f.worker.poll();
  expect(f.worker.available()).toBe(false);
  expect(f.created).toEqual([]);
});

test("an old capacity pass cannot publish after a newer receiver failure", async () => {
  const f = fixture();
  await f.worker.poll();
  const entered = deferred<void>();
  const channels = deferred<LightningChannel[]>();
  f.receiver.listChannels = async () => { entered.resolve(); return channels.promise; };
  const poll = f.worker.poll();
  await entered.promise;
  const ticket = f.worker.reserve(1000)!;
  f.receiver.getInfo = async () => { throw new LndError("unavailable"); };
  await expect(ticket.create()).rejects.toMatchObject({ code: "unavailable" });
  ticket.release();
  channels.resolve([channel()]);
  await poll;
  expect(f.worker.status()).toEqual({ issue: "unavailable" });
});

test.each(["unavailable", "invalid_response", "wrong_node", "missing_invoice"] as const)(
  "%s revokes another reserved creation whose preflight is still in flight", async (code) => {
    const f = fixture();
    await f.worker.poll();
    const first = f.worker.reserve(1000)!;
    const second = f.worker.reserve(1000)!;
    const oldInfo = deferred<{ ready: boolean }>();
    let calls = 0;
    f.receiver.getInfo = async () => {
      if (++calls === 1) return oldInfo.promise;
      throw new LndError(code);
    };
    const pending = second.create();
    await expect(first.create()).rejects.toMatchObject({ code });
    oldInfo.resolve({ ready: true });
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    first.release(); second.release();
    expect(f.created).toEqual([]);
    expect(f.worker.available()).toBe(false);
  },
);

test("healthy completion and poll overlap do not revoke another held ticket", async () => {
  const f = fixture();
  await f.worker.poll();
  const first = f.worker.reserve(1000)!;
  const second = f.worker.reserve(1000)!;
  const invoice = await first.create();
  f.add(invoice.orderIndex, { expected_atomic: 1000 });
  first.release();
  await f.worker.poll(); // Cannot republish capacity while the second reservation remains.
  expect(f.worker.available()).toBe(false);
  await expect(second.create()).resolves.toMatchObject({ orderIndex: 102 });
  second.release();
  expect(f.created).toEqual([1, 1]);
});

test("missing history cannot hide a concurrent identity failure or let its batch settle", async () => {
  const f = fixture();
  f.add(1); f.add(2);
  await f.worker.poll();
  const ticket = f.worker.reserve(1000)!;
  const entered = deferred<void>();
  const finish = deferred<void>();
  f.receiver.lookupInvoice = async (watch) => {
    entered.resolve();
    await finish.promise;
    if (watch.orderIndex === 1) throw new LndError("missing_invoice");
    return settled(2);
  };
  const poll = f.worker.poll();
  await entered.promise;
  f.receiver.getInfo = async () => { throw new LndError("wrong_node"); };
  await expect(ticket.create()).rejects.toMatchObject({ code: "wrong_node" });
  ticket.release();
  finish.resolve();
  await poll;
  expect(f.worker.status()).toEqual({ issue: "wrong_node" });
  expect(f.orders.openCount()).toBe(2);
  expect(f.orders.unackedCreditCount()).toBe(0);
  expect(f.created).toEqual([]);
  // A later pass verified against the expected node may still reconcile retained obligations.
  f.receiver.getInfo = async () => ({ ready: true });
  await f.worker.poll();
  expect(f.orders.unackedCreditCount()).toBe(1);
  expect(f.worker.status()).toEqual({ issue: "wrong_node" });
});

test("successful terminal settlement does not revoke another held ticket", async () => {
  const f = fixture();
  f.add(1);
  await f.worker.poll();
  const ticket = f.worker.reserve(1000)!;
  f.observed.set(1, settled(1));
  await f.worker.poll();
  expect(f.orders.unackedCreditCount()).toBe(1);
  await expect(ticket.create()).resolves.toMatchObject({ orderIndex: 101 });
  ticket.release();
});

test("lease expiration during preflight forbids POST even when that read returns true", async () => {
  const f = fixture();
  await f.worker.poll();
  const ticket = f.worker.reserve(1000)!;
  f.receiver.getInfo = async () => { f.advance(15_000); return { ready: true }; };
  await expect(ticket.create()).rejects.toMatchObject({ code: "not_synced" });
  ticket.release();
  expect(f.created).toEqual([]);
  expect(f.worker.available()).toBe(false);
});

test("create is one-shot, release is idempotent, and active creation keeps its reservation", async () => {
  const f = fixture({ maxOpenOrders: 2 });
  await f.worker.poll();
  const ticket = f.worker.reserve(1000)!;
  const info = deferred<{ ready: boolean }>();
  f.receiver.getInfo = async () => info.promise;
  const pending = ticket.create();
  await expect(ticket.create()).rejects.toThrow("already used or released");
  expect(() => ticket.release()).toThrow("still in flight");
  expect(f.worker.reserve(1000)).toBeUndefined();
  info.resolve({ ready: true });
  await pending;
  ticket.release(); ticket.release();
  await expect(ticket.create()).rejects.toThrow("already used or released");
  expect(f.created).toEqual([1]);
});

test("a released unused ticket cannot create", async () => {
  const f = fixture();
  await f.worker.poll();
  const ticket = f.worker.reserve(1000)!;
  ticket.release();
  await expect(ticket.create()).rejects.toThrow("already used or released");
  expect(f.created).toEqual([]);
});

test("a receiver failure after POST does not discard another valid creation result", async () => {
  const f = fixture();
  await f.worker.poll();
  const first = f.worker.reserve(1000)!;
  const second = f.worker.reserve(1000)!;
  const entered = deferred<void>();
  const post = deferred<Awaited<ReturnType<typeof f.receiver.createInvoice>>>();
  const original = f.receiver.createInvoice;
  f.receiver.createInvoice = async (sats) => {
    const result = await original(sats);
    entered.resolve();
    await post.promise;
    return result;
  };
  const firstCreate = first.create();
  await entered.promise;
  f.receiver.getInfo = async () => { throw new LndError("wrong_node"); };
  await expect(second.create()).rejects.toMatchObject({ code: "wrong_node" });
  post.resolve({ orderIndex: 101, expectedMsat: 1000, paymentRef: "a".repeat(64), invoice: "unused", expiresAt: NOW });
  await expect(firstCreate).resolves.toMatchObject({ orderIndex: 101 });
  first.release(); second.release();
  expect(f.created).toEqual([1]);
  expect(f.worker.status()).toEqual({ issue: "wrong_node" });
});

test("a quote mismatch or ambiguous POST fails the receiver without replaying creation", async () => {
  for (const mismatch of [false, true]) {
    const f = fixture();
    await f.worker.poll();
    const ticket = f.worker.reserve(1000)!;
    const original = f.receiver.createInvoice;
    f.receiver.createInvoice = async (sats) => {
      const invoice = await original(sats);
      if (!mismatch) throw new Error("POST response lost");
      return { ...invoice, expectedMsat: 2000 };
    };
    await expect(ticket.create()).rejects.toMatchObject({ code: mismatch ? "invalid_response" : "unavailable" });
    ticket.release();
    expect(f.worker.available()).toBe(false);
    expect(f.created).toEqual([1]);
  }
});

test("sync faults alert from first observation and recovery produces one sampled summary", async () => {
  const messages: string[] = [];
  const recovered: number[] = [];
  const f = fixture({ onAlert: (message) => messages.push(message), onSyncRecovered: (ms) => recovered.push(ms) });
  await f.worker.poll();
  f.advance(5_000);
  f.receiver.getInfo = async () => ({ ready: false });
  await f.worker.poll();
  expect(f.worker.available()).toBe(true);
  expect(messages).toEqual([]);
  f.advance(59_999);
  await f.worker.poll();
  expect(messages).toEqual([]);
  f.advance(1);
  await f.worker.poll();
  expect(messages).toEqual(["LIGHTNING UNAVAILABLE: not_synced; inspect receiver and admission evidence"]);
  f.receiver.getInfo = async () => ({ ready: true });
  await f.worker.poll();
  await f.worker.poll();
  expect(recovered).toEqual([60_000]);
});
