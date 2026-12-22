// Property + example tests for the wallet-rpc client (src/rails/monero.ts). makeMonero takes an injected
// fetch, so we feed canned JSON-RPC responses. Two money-safety properties: outputs whose amount exceeds
// JS safe-integer precision reject the batch (never mis-credited from a lossy parse), and the rail OWNS finality
// — it computes `final` (confs ≥ threshold AND not locked), supplies the opaque idempotencyKey, and drops
// double-spend-flagged outputs entirely (they can never credit, so they must never surface).
import { test, expect } from "bun:test";
import fc from "fast-check";
import { makeMonero, MoneroError } from "../src/rails/monero";

const CONF = 10;
const CFG = { rpcUrl: "http://rpc.test/json_rpc", accountIndex: 0, confirmations: CONF, timeoutMs: 1000 };
const rpcOk = (result: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "0", result }), { status: 200 })) as unknown as typeof fetch;
const rpcErr = (error: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "0", error }), { status: 200 })) as unknown as typeof fetch;
const httpErr = (status: number): typeof fetch =>
  (async () => new Response("nope", { status })) as unknown as typeof fetch;

// An unsafe amount invalidates the whole batch, including any otherwise creditable rows.
const rawArb = fc.record({
  txid: fc.uint8Array({ minLength: 32, maxLength: 32 }).map(bytes => Buffer.from(bytes).toString("hex")),
  confirmations: fc.nat({ max: 100 }),
  minor: fc.nat({ max: 50 }),
  locked: fc.boolean(),
  ds: fc.boolean(),
  kind: fc.oneof(
    fc.record({ safe: fc.constant(true), amount: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }) }),
    fc.record({ safe: fc.constant(false), amount: fc.double({ min: 9_007_199_254_740_992, max: 1e25, noNaN: true, noDefaultInfinity: true }) }),
  ),
});

test("incomingTransfers rejects unsafe batches, drops double spends and computes finality", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(rawArb, { maxLength: 12 }), async (rows) => {
      const inList = rows.map((r) => ({
        txid: r.txid,
        amount: r.kind.amount,
        confirmations: r.confirmations,
        subaddr_index: { major: 0, minor: r.minor },
        locked: r.locked,
        double_spend_seen: r.ds,
      }));
      const { incomingTransfers } = makeMonero({ ...CFG, fetchImpl: rpcOk({ in: inList }) });
      if (rows.some(r => !r.kind.safe)) {
        await expect(incomingTransfers()).rejects.toThrow(MoneroError);
        return;
      }
      const want = rows
        .filter((r) => !r.ds)
        .map((r) => ({
          orderIndex: r.minor,
          idempotencyKey: `${r.txid}:${r.minor}`,
          amount: r.kind.amount,
          confirmations: r.confirmations,
          final: r.confirmations >= CONF && !r.locked,
        }));
      expect(await incomingTransfers()).toEqual(want);
    }),
    { numRuns: 400 },
  );
});

test("incomingTransfers scopes get_transfers to given order indices, omitting the filter otherwise", async () => {
  const seen: any[] = [];
  const capture = (async (_url: string, init: any) => {
    seen.push(JSON.parse(init.body).params);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: "0", result: { in: [] } }), { status: 200 });
  }) as unknown as typeof fetch;
  const { incomingTransfers } = makeMonero({ ...CFG, fetchImpl: capture });

  await incomingTransfers([3, 7]);
  await incomingTransfers();
  await incomingTransfers([]); // the poller must never do this — [] would mean "all", a full scan

  expect(seen[0]).toEqual({ in: true, account_index: 0, subaddr_indices: [3, 7] });
  expect(seen[1]).toEqual({ in: true, account_index: 0 });
  expect(seen[2]).toEqual({ in: true, account_index: 0 });
});

test("incomingTransfers accepts an omitted empty list, rejects malformed results", async () => {
  expect(await makeMonero({ ...CFG, fetchImpl: rpcOk({}) }).incomingTransfers()).toEqual([]);
  for (const result of [null, [], { in: "nope" }, { in: null }, { transfers: [] }, { out: [] }, { out: [1] }])
    await expect(makeMonero({ ...CFG, fetchImpl: rpcOk(result) }).incomingTransfers()).rejects.toThrow(MoneroError);
});

test("createAddress maps a valid response", async () => {
  await fc.assert(
    fc.asyncProperty(fc.string(), fc.nat({ max: 1000 }), async (address, idx) => {
      const { createAddress } = makeMonero({ ...CFG, fetchImpl: rpcOk({ address, address_index: idx }) });
      expect(await createAddress("lbl")).toEqual({ address, orderIndex: idx });
    }),
  );
});

test("createAddress throws MoneroError on an unexpected response shape", async () => {
  const bad = [{}, { address: "8" }, { address_index: 1 }, { address: 5, address_index: 1 }, { address: "8", address_index: "x" }, null];
  for (const result of bad) {
    const { createAddress } = makeMonero({ ...CFG, fetchImpl: rpcOk(result) });
    await expect(createAddress()).rejects.toBeInstanceOf(MoneroError);
  }
});

test("rpc surfaces HTTP and JSON-RPC errors as MoneroError", async () => {
  await expect(makeMonero({ ...CFG, fetchImpl: httpErr(500) }).createAddress()).rejects.toThrow("wallet-rpc HTTP 500");
  await expect(makeMonero({ ...CFG, fetchImpl: rpcErr({ code: -1, message: "boom" }) }).incomingTransfers()).rejects.toThrow("boom");
});
