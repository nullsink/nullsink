// Rail selection (src/rails/index.ts). selectRails parses the PAY_RAILS comma list into the active rails in
// order (the first is the /buy default); selectRail keeps the legacy single-name path. Importing the barrel
// is side-effect-free (binds no port, starts no timer), so these need no wallet/node.
import { test, expect } from "bun:test";
import { selectRails, selectRail, RAILS } from "../src/rails";
import { RAIL_NAMES } from "../src/rails/catalog";
import { moneroRail } from "../src/rails/monero";
import { bitcoinRail } from "../src/rails/bitcoin";

test("selectRails parses a comma list in order; the first key is the default", () => {
  const m = selectRails("monero,bitcoin");
  expect([...m.keys()]).toEqual(["monero", "bitcoin"]);
  expect(m.get("monero")!.name).toBe("monero");
  expect(m.get("bitcoin")!.name).toBe("bitcoin");
});

test("selectRails trims whitespace and ignores empty entries", () => {
  expect([...selectRails(" bitcoin , monero , ").keys()]).toEqual(["bitcoin", "monero"]);
});

test("selectRails throws on an unknown rail and on an empty list", () => {
  expect(() => selectRails("monero,dogecoin")).toThrow(/dogecoin/);
  expect(() => selectRails("")).toThrow(/empty/);
  expect(() => selectRails("  ,  ")).toThrow(/empty/);
});

test("selectRail still resolves a single rail (legacy PAY_RAIL path)", () => {
  expect(selectRail("monero").name).toBe("monero");
  expect(() => selectRail("nope")).toThrow(/nope/);
});

test("each rail emits its coin's payment-URI scheme + amount param (what the buyer's wallet/QR encodes)", () => {
  // The handler builds the QR/pay link from rail.paymentUri(address, amount). A wrong scheme or amount param
  // sends the buyer's coin to the wrong place; every handler test injects a synthesized rail, so the REAL
  // singletons' URIs are pinned only here. amount is the pre-formatted string the handler passes.
  expect(moneroRail.paymentUri("4xyzADDR", "1.5")).toBe("monero:4xyzADDR?tx_amount=1.5");
  expect(bitcoinRail.paymentUri("bc1qADDR", "0.001")).toBe("bitcoin:bc1qADDR?amount=0.001");
  expect([moneroRail.unit, bitcoinRail.unit]).toEqual(["XMR", "BTC"]); // coin-correct display unit too
});

test("the catalog covers built-in rails and the explicitly configured Lightning receiver", () => {
  expect([...Object.keys(RAILS), "lightning"].sort()).toEqual([...RAIL_NAMES].sort());
  expect(() => selectRails("monero,lightning")).toThrow("receiver is not configured");
});


test("Lightning uses the configured receiver and rejects fractional-sat quotes", async () => {
  const { makeLightningRail } = await import("../src/rails/lightning");
  let calls = 0;
  const receiver = {
    async getInfo() { return { ready: true }; },
    async listChannels() { return []; },
    async lookupInvoice() { return { state: "pending" as const, detected: false }; },
    async createInvoice(sats: number) {
      calls++;
      expect(sats).toBe(2001);
      return { orderIndex: 1, expectedMsat: 2_001_000, paymentRef: "a".repeat(64),
        invoice: "lnbc1testinvoice", expiresAt: 1_800_000_000_000 };
    },
  };
  const lightning = makeLightningRail(receiver);
  expect(selectRails("bitcoin,lightning", lightning).get("lightning")).toBe(lightning);
  await expect(lightning.createPayment(2_001_000)).resolves.toEqual({
    paymentKind: "lightning_invoice", address: "lnbc1testinvoice", orderIndex: 1,
    paymentRef: "a".repeat(64), expiresAt: 1_800_000_000_000,
  });
  expect(lightning.paymentUri("lnbc1testinvoice", "0.00002001")).toBe("lightning:lnbc1testinvoice");
  for (const invalid of [0, -1, 1001, NaN, Number.MAX_SAFE_INTEGER + 1])
    await expect(lightning.createPayment(invalid)).rejects.toThrow("invalid Lightning quote");
  expect(calls).toBe(1);
});
