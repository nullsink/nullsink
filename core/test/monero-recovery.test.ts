import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { openOrderStore } from "../src/ledger/orders";
import { settle } from "../src/ledger/settle";
import { openDb } from "../src/ledger/db";
import { makeMonero } from "../src/rails/monero";
import { drainCreditOutbox } from "./support/drain";

const timing = { ttlMs: 14_400_000, graceMs: 1_800_000, backstopMs: 86_400_000 };
const cfg = { asset: "monero", scale: 1e12, backstopMs: timing.backstopMs, unfundedReapMs: timing.ttlMs + timing.graceMs };
const options = { rpcUrl: "http://wallet.invalid", accountIndex: 0, confirmations: 10, timeoutMs: 1000 };
const order = (index: number, created_at: number) => ({
  rail: "monero", order_index: index, address: `address-${index}`, hash: `h${index}`,
  expected_atomic: 1000, credit_micros: 1_000_000, received_atomic: 0, created_at, rate_usd: 100,
});
const transfer = (minor: number, confirmations = 10) => ({
  txid: String(minor).padStart(64, "0"), amount: 1000, confirmations,
  subaddr_index: { major: 0, minor }, locked: false, double_spend_seen: false,
});
function mockRpc(reply: (method: string) => unknown): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const { method } = JSON.parse(String(init.body));
    return Response.json({ jsonrpc: "2.0", id: "0", result: reply(method) });
  }) as unknown as typeof fetch;
}

test("empty resync, restart, partial scan and recovery preserve unseen deposits and credit once", async () => {
  const dir = mkdtempSync("/tmp/nullsink-xmr-");
  const path = `${dir}/pending.db`;
  const balances = openDb(":memory:");
  let store = openOrderStore(path, timing);
  const now = Date.now();
  let height = 90;
  let report: unknown = {};
  const tipPath = `${dir}/tip`;
  writeFileSync(tipPath, JSON.stringify({ height: 100, observedAt: now, cleanupThrough: now - 1 }));
  const wallet = makeMonero({ ...options, tipPath, fetchImpl: mockRpc(method => method === "get_height" ? { height } : report) });
  async function poll() {
    const watch = store.openOrders().map(o => o.order_index);
    const { transfers, cleanupThrough } = await wallet.scan(watch);
    return settle(transfers, store, now, cfg, cleanupThrough);
  }
  try {
    for (const i of [1, 2, 3]) store.tryAddOrder(order(i, now - timing.backstopMs - 60_000), 10);
    expect(await poll()).toBe(0);
    expect(store.openCount()).toBe(3);
    store.db.close();
    store = openOrderStore(path, timing);
    report = { in: [transfer(1)] };
    expect(await poll()).toBe(1);
    expect(store.openCount()).toBe(2);
    height = 100;
    report = { in: [transfer(2, 1)] };
    expect(await poll()).toBe(0);
    expect(store.openOrders().map(o => o.order_index)).toEqual([2]);
    report = { in: [transfer(2)] };
    expect(await poll()).toBe(1);
    expect(await poll()).toBe(0);
    expect(store.openCount()).toBe(0);
    expect(drainCreditOutbox(store, balances, now).delivered).toBe(2);
    expect(balances.getBalance("h1")).toBe(1_000_000);
    expect(balances.getBalance("h2")).toBe(1_000_000);
    expect(balances.getBalance("h3")).toBeNull();
  } finally {
    store.db.close();
    balances.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a fresh checkpoint and a wallet caught up around the scoped read permit cleanup", async () => {
  const dir = mkdtempSync("/tmp/nullsink-coverage-");
  const tipPath = `${dir}/tip`;
  const now = Date.now();
  const tip = { observedAt: now - 60_000, cleanupThrough: now - 660_000, height: 100 };
  let heights: unknown[] = [];
  let calls: string[] = [];
  const wallet = makeMonero({ ...options, tipPath, fetchImpl: mockRpc(method => {
    calls.push(method);
    if (method === "get_height") return { height: heights.shift() };
    return {};
  }) });
  try {
    await wallet.scan([]);
    expect(calls).toEqual([]);
    expect((await wallet.scan([1])).cleanupThrough).toBeNull();
    for (const value of ["{", "null", ...[
      { ...tip, cleanupThrough: null }, { ...tip, observedAt: now - 21 * 60_000, cleanupThrough: now - 31 * 60_000 }, { ...tip, observedAt: now + 60_000 },
      { ...tip, height: "100" }, { ...tip, height: 0 }, { ...tip, height: 0.1 },
    ].map(v => JSON.stringify(v))]) {
      writeFileSync(tipPath, value);
      expect((await wallet.scan([1])).cleanupThrough).toBeNull();
    }
    writeFileSync(tipPath, JSON.stringify(tip));
    for (const pair of [[99, 100], [100, 99], [150, 100], [100, null], ["100", 100]]) {
      heights = pair;
      expect((await wallet.scan([1])).cleanupThrough).toBeNull();
    }
    calls = [];
    heights = [100, 101];
    const proof = await wallet.scan([1, 2]);
    expect(calls).toEqual(["get_height", "get_transfers", "get_height"]);
    expect(proof.cleanupThrough).toBe(tip.cleanupThrough);
    const orders = openOrderStore(":memory:", timing);
    const cutoff = tip.cleanupThrough - cfg.unfundedReapMs;
    orders.tryAddOrder(order(1, cutoff + 1), 10);
    orders.tryAddOrder(order(2, cutoff - 1), 10);
    settle([], orders, now, cfg, proof.cleanupThrough);
    expect(orders.openOrders().map(o => o.order_index)).toEqual([1]);
    orders.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a partial wallet HTTP response cannot authorize cleanup even at a fresh height", async () => {
  const dir = mkdtempSync("/tmp/nullsink-partial-");
  const tipPath = `${dir}/tip`;
  const now = Date.now();
  writeFileSync(tipPath, JSON.stringify({ height: 100, observedAt: now, cleanupThrough: now - 1 }));
  try {
    for (const [status, result] of [[206, { in: [] }], [200, { out: [] }]] as const) {
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        const height = JSON.parse(String(init.body)).method === "get_height";
        return Response.json({ jsonrpc: "2.0", id: "0", result: height ? { height: 100 } : result },
          { status: height ? 200 : status });
      }) as unknown as typeof fetch;
      await expect(makeMonero({ ...options, tipPath, fetchImpl }).scan([1])).rejects.toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("late Monero first sighting gets one bounded confirmation window even after the backstop", () => {
  const store = openOrderStore(":memory:", timing);
  const now = Date.now();
  store.tryAddOrder(order(1, now - timing.backstopMs - 1), 10);
  store.markSeen(1, "monero", now);
  store.markSeen(1, "monero", now + 1);
  const locked = { orderIndex: 1, idempotencyKey: "tx:1", amount: 1000, confirmations: 10, final: false };
  const later = now + timing.graceMs + 1;
  expect(settle([locked], store, later, cfg, later)).toBe(0);
  store.reapExpired("monero", now + timing.backstopMs, 1, 1);
  expect(store.openCount()).toBe(1);
  store.reapExpired("monero", now + timing.backstopMs + 1, 1, 1);
  expect(store.openCount()).toBe(0);
  store.db.close();
});
