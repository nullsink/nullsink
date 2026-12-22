import { describe, expect, test } from "bun:test";
import type { ApiFailure } from "../src/lib/fund/contracts";
import { createRetryPolicy } from "../src/lib/fund/retry";

const failure = (retryAfterSec?: number): ApiFailure => ({
  kind: "rate_limited", status: 429, code: "rate_limited", retryAfterSec,
});
const reject = (error: unknown) => async () => { throw error; };

describe("funding retry policy", () => {
  test("a server cooldown blocks all I/O and reports its remaining time", async () => {
    let now = 1_000;
    let calls = 0;
    const policy = createRetryPolicy({ now: () => now, random: () => 0.5 });
    await expect(policy.run(async () => { calls++; throw failure(5); })).rejects.toEqual(failure(5));
    now += 1_500;
    expect(policy.remainingMs()).toBe(3_500);
    expect(policy.delayMs(1_000)).toBe(3_500);
    await expect(policy.run(async () => { calls++; return "early"; })).rejects.toEqual(failure(4));
    expect(calls).toBe(1);
    now += 3_500;
    await expect(policy.run(async () => { calls++; return "ready"; })).resolves.toBe("ready");
    expect(calls).toBe(2);
    expect(policy.remainingMs()).toBe(0);
  });

  test("success resets consecutive failure backoff, and run never automatically retries", async () => {
    let calls = 0;
    const policy = createRetryPolicy({ now: () => 1_000, random: () => 0.5 });
    const request = async () => { calls++; throw failure(); };
    expect(policy.delayMs(2_000)).toBe(2_000);
    await expect(policy.run(request)).rejects.toEqual(failure());
    expect(policy.delayMs(2_000)).toBe(2_000);
    await expect(policy.run(request)).rejects.toEqual(failure());
    expect(policy.delayMs(2_000)).toBe(4_000);
    expect(calls).toBe(2);
    await policy.run(async () => "ok");
    expect(policy.delayMs(2_000)).toBe(2_000);
    await expect(policy.run(request)).rejects.toEqual(failure());
    expect(policy.delayMs(2_000)).toBe(2_000);
    expect(calls).toBe(3);
  });

  test("late successes reset backoff without shortening an active server cooldown", async () => {
    let now = 1_000;
    let finish!: () => void;
    const policy = createRetryPolicy({ now: () => now, random: () => 0.5 });
    const pending = policy.run(() => new Promise<void>((resolve) => { finish = resolve; }));
    await expect(policy.run(reject(failure(20)))).rejects.toEqual(failure(20));
    now += 5_000;
    finish();
    await pending;
    expect(policy.remainingMs()).toBe(15_000);
    await expect(policy.run(async () => "early")).rejects.toEqual(failure(15));
    now += 15_000;
    expect(policy.delayMs(2_000)).toBe(2_000);
  });

  test("late failures can extend a cooldown but shorter hints cannot replace it", async () => {
    let now = 1_000;
    let failShort!: (reason: unknown) => void;
    let failLong!: (reason: unknown) => void;
    const policy = createRetryPolicy({ now: () => now, random: () => 0.5 });
    const short = policy.run(() => new Promise<never>((_, reject) => { failShort = reject; }));
    const long = policy.run(() => new Promise<never>((_, reject) => { failLong = reject; }));
    await expect(policy.run(reject(failure(20)))).rejects.toEqual(failure(20));
    now += 5_000;
    failShort({ kind: "server", status: 503, code: "payments_error", retryAfterSec: 1 });
    await expect(short).rejects.toMatchObject({ code: "payments_error" });
    expect(policy.remainingMs()).toBe(15_000);
    await expect(policy.run(async () => "early")).rejects.toEqual(failure(15));
    failLong(failure(30));
    await expect(long).rejects.toEqual(failure(30));
    expect(policy.remainingMs()).toBe(30_000);
  });

  test.each([NaN, Infinity, -1, 0, 0.5, Number.MAX_VALUE])("malformed retry hint %s becomes an unexpected failure with finite delays", async (hint) => {
    const policy = createRetryPolicy({ now: () => 1_000, random: () => 0.5 });
    await expect(policy.run(reject(failure(hint)))).rejects.toEqual({ kind: "unexpected", status: 0, code: "unexpected" });
    expect(policy.remainingMs()).toBe(0);
    expect(policy.delayMs(2_000)).toBe(2_000);
  });

  test("a huge valid hint cannot overflow the timer or bypass its cooldown", async () => {
    let now = 1_000;
    const policy = createRetryPolicy({ now: () => now, random: () => 0.5 });
    await expect(policy.run(reject(failure(Number.MAX_SAFE_INTEGER)))).rejects.toEqual(failure(Number.MAX_SAFE_INTEGER));
    expect(Number.isSafeInteger(policy.remainingMs())).toBe(true);
    expect(policy.delayMs(2_000)).toBe(2_147_483_647);
    now += policy.delayMs(2_000);
    let calls = 0;
    await expect(policy.run(async () => { calls++; })).rejects.toMatchObject({ kind: "rate_limited" });
    expect(calls).toBe(0);
    expect(policy.delayMs(2_000)).toBe(2_147_483_647);
  });

  test.each([0, 0.5, 1])("repeated failures use bounded jitter (sample %s)", async (sample) => {
    const policy = createRetryPolicy({ now: () => 1_000, random: () => sample });
    await expect(policy.run(reject(failure()))).rejects.toEqual(failure());
    expect(policy.delayMs(1_000)).toBe(1_000);
    await expect(policy.run(reject(failure()))).rejects.toEqual(failure());
    expect(policy.delayMs(1_000)).toBeGreaterThanOrEqual(1_800);
    expect(policy.delayMs(1_000)).toBeLessThanOrEqual(2_200);
    for (let index = 0; index < 40; index++) await expect(policy.run(reject(failure()))).rejects.toEqual(failure());
    expect(policy.delayMs(1_000)).toBeGreaterThanOrEqual(54_000);
    expect(policy.delayMs(1_000)).toBeLessThanOrEqual(60_000);
    expect(policy.delayMs(90_000)).toBe(90_000);
    expect(policy.delayMs(Number.MAX_VALUE)).toBe(2_147_483_647);
  });

  test("unknown exceptions are normalized and the default jitter is usable", async () => {
    const policy = createRetryPolicy();
    await expect(policy.run(reject(new Error("private detail")))).rejects.toEqual({ kind: "unexpected", status: 0, code: "unexpected" });
    await expect(policy.run(reject(new Error("private detail")))).rejects.toEqual({ kind: "unexpected", status: 0, code: "unexpected" });
    expect(policy.delayMs(1_000)).toBeGreaterThanOrEqual(1_800);
    expect(policy.delayMs(1_000)).toBeLessThanOrEqual(2_200);
  });
});
