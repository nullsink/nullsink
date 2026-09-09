import { expect, test } from "bun:test";
import { makeCreditDrain, drainCreditOutboxOverSocket } from "../src/credit-sender";
import { openOrderStore } from "../src/ledger/orders";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test("credit wakeups coalesce and pick up rows committed during the active drain", async () => {
  const orders = openOrderStore(":memory:");
  const ack = deferred<{ ok: true; outcome: "applied" }>();
  let sends = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  orders.enqueueCredit("first", "a".repeat(64), 1_000_000, 1);
  const wake = makeCreditDrain(() => drainCreditOutboxOverSocket(orders, async () => {
    sends++;
    maxConcurrent = Math.max(maxConcurrent, ++concurrent);
    const result = sends === 1 ? await ack.promise : { ok: true as const, outcome: "applied" as const };
    concurrent--;
    return result;
  }, 2));
  try {
    const first = wake();
    await Promise.resolve();
    orders.enqueueCredit("second", "b".repeat(64), 2_000_000, 2);
    expect(wake()).toBe(first);
    expect(wake()).toBe(first);
    expect(orders.unackedCreditCount()).toBe(2);
    ack.resolve({ ok: true, outcome: "applied" });
    await first;
    expect(sends).toBe(2);
    expect(maxConcurrent).toBe(1);
    expect(orders.unackedCreditCount()).toBe(0);
  } finally { orders.db.close(); }
});

test("ambiguous delivery retains the obligation and waits for the next wakeup", async () => {
  const orders = openOrderStore(":memory:");
  const reply = deferred<{ ok: false; reason: string }>();
  let calls = 0;
  orders.enqueueCredit("lost-ack", "a".repeat(64), 1_000_000, 1);
  const wake = makeCreditDrain(() => drainCreditOutboxOverSocket(orders, async () => {
    if (++calls === 1) return reply.promise;
    return { ok: true, outcome: "already_applied" };
  }, 2));
  try {
    const running = wake();
    await Promise.resolve();
    wake();
    reply.resolve({ ok: false, reason: "lost_ack" });
    await running;
    expect(calls).toBe(1);
    expect(orders.unackedCreditCount()).toBe(1);
    await wake();
    expect(calls).toBe(2);
    expect(orders.unackedCreditCount()).toBe(0);
  } finally { orders.db.close(); }
});

test("a drain failure releases the sender guard for a later retry", async () => {
  let calls = 0;
  const wake = makeCreditDrain(async () => {
    if (++calls === 1) throw new Error("storage unavailable");
    return {};
  });
  await expect(wake()).rejects.toThrow("storage unavailable");
  await wake();
  expect(calls).toBe(2);
});
