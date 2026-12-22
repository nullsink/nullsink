import { test, expect } from "bun:test";
import { makeMonero, MoneroError } from "../src/rails/monero";

test("a malformed row cannot become order zero, partially settle a batch or authorize cleanup", async () => {
  const good = { txid: "d".repeat(64), amount: 5, confirmations: 10, subaddr_index: { major: 0, minor: 1 },
    locked: false, double_spend_seen: false };
  for (const bad of [null, {}, { ...good, subaddr_index: { minor: 1 } }, { ...good, subaddr_index: { major: 0, minor: 2 } },
    { ...good, amount: 0 }, { ...good, amount: -1 }, { ...good, txid: "" }, { ...good, locked: 0 }, { ...good, double_spend_seen: "false" },
    { ...good, confirmations: 1 }, { ...good, locked: true }, { ...good, double_spend_seen: true },
    { ...good, confirmations: "10" }]) {
    const fetchImpl = (async () => Response.json({ jsonrpc: "2.0", id: "0", result: { in: [good, bad] } })) as unknown as typeof fetch;
    const wallet = makeMonero({ rpcUrl: "http://wallet.invalid", accountIndex: 0, confirmations: 10, timeoutMs: 1000, fetchImpl });
    await expect(wallet.incomingTransfers([1])).rejects.toThrow(MoneroError);
  }
});
