import { expect, test } from "bun:test";
import { LndError, makeLnd, type LndOptions } from "../src/rails/lnd";

const KEY = `02${"ab".repeat(32)}`;
const HASH = "12".repeat(32);
const HASH64 = Buffer.from(HASH, "hex").toString("base64");
// Transport fixture; signed BOLT11 interoperability is covered by the real-node receiver harness.
const INVOICE = `lnbcrt20010n1${"q".repeat(140)}`;
const WATCH = { orderIndex: 7, paymentRef: HASH, expectedMsat: 2_001_000 };
const LOOKUP = `/v1/invoice/${HASH}`;
const CFG: LndOptions = {
  url: "https://receiver.test:8080", macaroonHex: "aabbcc", tlsCertificate: "test-pinned-ca",
  identityPubkey: KEY, network: "regtest", timeoutMs: 500,
};
const INFO = { identity_pubkey: KEY, chains: [{ chain: "bitcoin", network: "regtest" }], synced_to_chain: true };
const ADDED = { r_hash: HASH64, add_index: "7", payment_request: INVOICE };
const RECORD = {
  ...ADDED, value: "2001", value_msat: "2001000", amt_paid_msat: "0", state: "OPEN",
  creation_date: "1788868800", expiry: "2700", is_amp: false, is_keysend: false, fallback_addr: "",
};
const CHANNEL = {
  channel_point: `${"34".repeat(32)}:0`, active: true, remote_balance: "50000",
  remote_constraints: {
    chan_reserve_sat: "1000", max_pending_amt_msat: "40000000", min_htlc_msat: "1", max_accepted_htlcs: 30,
  },
  pending_htlcs: [
    { incoming: true, amount: "101" }, { incoming: false, amount: "300" }, { incoming: true, amount: "0" },
  ],
};

type Call = { url: URL; init: RequestInit & { tls?: { ca?: unknown; rejectUnauthorized?: boolean } } };
function rig(responses: Record<string, unknown> = {}, options: Partial<LndOptions> = {}) {
  const defaults: Record<string, unknown> = {
    "/v1/getinfo": INFO, "/v1/invoices": ADDED, [LOOKUP]: RECORD,
    "/v1/channels?active_only=true": { channels: [CHANNEL] },
  };
  const calls: Call[] = [];
  const fetchImpl = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url, init: init ?? {} });
    const path = url.pathname + url.search;
    const value = Object.hasOwn(responses, path) ? responses[path] : defaults[path];
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  }) as typeof fetch;
  return { calls, client: makeLnd({ ...CFG, ...options, fetchImpl }) };
}

test("LND transport pins TLS, sends the credential privately, forbids redirects and bounds requests", async () => {
  const { client, calls } = rig();
  await client.getInfo();
  await client.lookupInvoice(WATCH);
  await client.listChannels();
  for (const { url, init } of calls) {
    expect(url.origin).toBe("https://receiver.test:8080");
    expect(url.toString()).not.toContain(CFG.macaroonHex);
    expect(new Headers(init.headers).get("Grpc-Metadata-macaroon")).toBe(CFG.macaroonHex);
    expect(init.tls).toEqual({ ca: CFG.tlsCertificate, rejectUnauthorized: true });
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  }
  expect(calls[1]!.url.pathname).toBe(LOOKUP); // Lookup uses hex; wire response uses base64.
});

test.each([
  { url: "http://receiver.test:8080" }, { url: "https://user:pass@receiver.test" },
  { url: "https://receiver.test/rpc" }, { url: "https://receiver.test/?credential=secret" },
  { tlsCertificate: " " }, { macaroonHex: "zz" }, { macaroonHex: "abc" }, { timeoutMs: 0 },
])("unsafe LND transport configuration is rejected: %j", (options) => {
  expect(() => rig({}, options)).toThrow(LndError);
});

test("sync readiness is explicit and a lagging node cannot mint an invoice", async () => {
  expect(await rig().client.getInfo()).toEqual({ ready: true });
  const { client, calls } = rig({ "/v1/getinfo": { ...INFO, synced_to_chain: false } });
  expect(await client.getInfo()).toEqual({ ready: false });
  await expect(client.createInvoice(2001)).rejects.toMatchObject({ code: "not_synced", message: "LND not_synced" });
  expect(calls.every(({ url }) => url.pathname === "/v1/getinfo")).toBe(true);
});

test.each([
  new Error("private connection details"),
  new Response("private receiver details", { status: 503 }),
])("failed readiness requests cannot mint an invoice and remain unavailable: %j", async (failure) => {
  const { client, calls } = rig({ "/v1/getinfo": failure });
  await expect(client.createInvoice(2001)).rejects.toMatchObject({ code: "unavailable", message: "LND unavailable" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url.pathname).toBe("/v1/getinfo");
});

test.each([
  { identity_pubkey: `03${"ab".repeat(32)}` },
  { chains: [{ chain: "bitcoin", network: "mainnet" }] },
  { chains: [{ chain: "litecoin", network: "regtest" }] },
  { chains: [] }, { chains: [...INFO.chains, ...INFO.chains] },
])("wrong node/network prevents creation before a payment request is minted: %j", async (patch) => {
  const { client, calls } = rig({ "/v1/getinfo": { ...INFO, ...patch } });
  await expect(client.createInvoice(2001)).rejects.toMatchObject({ code: "wrong_node" });
  expect(calls).toHaveLength(1);
});

test.each([undefined, "true", 1])("malformed sync state cannot advertise readiness: %j", async (synced_to_chain) => {
  await expect(rig({ "/v1/getinfo": { ...INFO, synced_to_chain } }).client.getInfo())
    .rejects.toMatchObject({ code: "invalid_response" });
});

test("creation binds a whole-sat quote to authoritative lookup and requests private route hints", async () => {
  const { client, calls } = rig();
  expect(await client.createInvoice(2001)).toEqual({
    ...WATCH, invoice: INVOICE, expiresAt: (1_788_868_800 + 2700) * 1000,
  });
  expect(calls.map(({ url, init }) => `${init.method} ${url.pathname}`))
    .toEqual(["GET /v1/getinfo", "POST /v1/invoices", `GET ${LOOKUP}`]);
  expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ memo: "nullsink", value: "2001", expiry: "2700", private: true });
});

test.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER, 9_007_199_254_741])(
  "an invalid/unsafe quote cannot create a payable invoice: %j sats", async (amount) => {
    const { client, calls } = rig();
    await expect(client.createInvoice(amount)).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(0);
  },
);

test.each([
  { payment_request: `${INVOICE}p` }, { expiry: "900" }, { expiry: "2699" }, { expiry: "2701" },
  { state: "ACCEPTED" }, { state: "CANCELED" }, { state: "SETTLED", amt_paid_msat: "2001000" },
])("creation rejects an inconsistent or already-used invoice: %j", async (patch) => {
  await expect(rig({ [LOOKUP]: { ...RECORD, ...patch } }).client.createInvoice(2001))
    .rejects.toMatchObject({ code: "invalid_response" });
});

test.each([
  ["OPEN", "0", { state: "pending", detected: false }],
  ["ACCEPTED", "2001000", { state: "pending", detected: true }],
  ["CANCELED", "0", { state: "canceled" }],
] as const)("%s never emits credit, including when the display deadline has passed", async (state, amount, expected) => {
  const { client } = rig({ [LOOKUP]: { ...RECORD, state, amt_paid_msat: amount, creation_date: "1" } });
  expect(await client.lookupInvoice(WATCH)).toEqual(expected);
});

test.each([2_001_000, 2_001_001, Number.MAX_SAFE_INTEGER])(
  "settlement preserves exact received millisatoshis and one receipt identity: %j", async (amount) => {
    const { client } = rig({ [LOOKUP]: { ...RECORD, state: "SETTLED", amt_paid_msat: String(amount),
      htlcs: [{ amt_msat: "1000000" }, { amt_msat: String(amount - 1_000_000) }] } });
    const expected = { state: "settled", incoming: {
      orderIndex: 7, idempotencyKey: `lightning:${HASH}`, amount, confirmations: 0, final: true,
    } } as const;
    expect(await client.lookupInvoice(WATCH)).toEqual(expected);
    expect(await client.lookupInvoice(WATCH)).toEqual(expected); // Retries keep the ledger dedupe identity.
  },
);

test.each(["2000999", "9007199254740992", "-1", "2e6", "2001000.0", 2_001_000, undefined])(
  "underpaid or imprecise settlement cannot become credit: %j", async (amt_paid_msat) => {
    await expect(rig({ [LOOKUP]: { ...RECORD, state: "SETTLED", amt_paid_msat } }).client.lookupInvoice(WATCH))
      .rejects.toMatchObject({ code: "invalid_response" });
  },
);

test("a legacy 15-minute invoice can still settle after its original expiry", async () => {
  const { client } = rig({ [LOOKUP]: { ...RECORD, expiry: "900", creation_date: "1",
    state: "SETTLED", amt_paid_msat: "2001000" } });
  expect(await client.lookupInvoice(WATCH)).toEqual({ state: "settled", incoming: {
    orderIndex: 7, idempotencyKey: `lightning:${HASH}`, amount: 2_001_000, confirmations: 0, final: true,
  } });
});

test.each([
  ["different hash", { r_hash: Buffer.alloc(32, 99).toString("base64") }],
  ["hex where base64 is required", { r_hash: HASH }], ["different add index", { add_index: "8" }],
  ["different amount", { value_msat: "2001001" }], ["AMP", { is_amp: true }],
  ["keysend", { is_keysend: true }], ["on-chain fallback", { fallback_addr: "bcrt1qexample" }],
  ["unknown state", { state: "UNKNOWN" }], ["numeric state", { state: 2 }], ["array state", { state: ["CANCELED"] }],
  ["zero expiry", { expiry: "0" }], ["excessive expiry", { expiry: "2701" }],
  ["unsafe timestamp", { creation_date: "9007199254740991" }],
  ["empty invoice", { payment_request: "" }], ["oversized invoice", { payment_request: "ln" + "q".repeat(8192) }],
] as const)("an invalid canceled observation cannot authorize order deletion: %s", async (_label, patch) => {
  await expect(rig({ [LOOKUP]: { ...RECORD, state: "CANCELED", ...patch } }).client.lookupInvoice(WATCH))
    .rejects.toMatchObject({ code: "invalid_response" });
});

test("ordinary proto3 optional fields may be absent without enabling unsupported modes", async () => {
  const record: Record<string, unknown> = { ...RECORD };
  for (const key of ["is_amp", "is_keysend", "fallback_addr"]) delete record[key];
  expect(await rig({ [LOOKUP]: record }).client.lookupInvoice(WATCH)).toEqual({ state: "pending", detected: false });
});

test("an interrupted response body remains transport uncertainty, not malformed invoice evidence", async () => {
  const body = new ReadableStream({ start(controller) { controller.error(new DOMException("private node details", "AbortError")); } });
  await expect(rig({ [LOOKUP]: new Response(body) }).client.lookupInvoice(WATCH))
    .rejects.toMatchObject({ code: "unavailable", message: "LND unavailable" });
});

test.each([
  [404, "missing_invoice"], [401, "unavailable"], [503, "unavailable"], [302, "unavailable"],
] as const)("lookup HTTP %i stays uncertainty rather than unpaid/canceled", async (status, code) => {
  const { client } = rig({ [LOOKUP]: new Response("secret invoice and credentials", { status }) });
  await expect(client.lookupInvoice(WATCH)).rejects.toMatchObject({ code, message: `LND ${code}` });
});

test("transport and malformed JSON errors are sanitized and a later lookup can recover", async () => {
  const responses: Record<string, unknown> = { [LOOKUP]: new Error("private wallet data") };
  const { client } = rig(responses);
  await expect(client.lookupInvoice(WATCH)).rejects.toMatchObject({ code: "unavailable", message: "LND unavailable" });
  responses[LOOKUP] = new Response("not json: private wallet data");
  await expect(client.lookupInvoice(WATCH)).rejects.toMatchObject({ code: "invalid_response", message: "LND invalid_response" });
  responses[LOOKUP] = RECORD;
  expect(await client.lookupInvoice(WATCH)).toEqual({ state: "pending", detected: false });
});

test("channel response preserves remote constraints and in-flight facts without a routability promise", async () => {
  const { client } = rig({ "/v1/channels?active_only=true": { channels: [CHANNEL, { ...CHANNEL,
    channel_point: `${"56".repeat(32)}:1`, active: false, pending_htlcs: [] }] } });
  const channels = await client.listChannels();
  expect(channels).toEqual([
    { channelPoint: CHANNEL.channel_point, active: true, remoteBalanceSat: 50_000, remoteReserveSat: 1000,
      maxPendingMsat: 40_000_000, minHtlcMsat: 1, maxAcceptedHtlcs: 30, pendingIncomingSat: [101, 0] },
    { channelPoint: `${"56".repeat(32)}:1`, active: false, remoteBalanceSat: 50_000, remoteReserveSat: 1000,
      maxPendingMsat: 40_000_000, minHtlcMsat: 1, maxAcceptedHtlcs: 30, pendingIncomingSat: [] },
  ]);
  expect(await rig({ "/v1/channels?active_only=true": { channels: [] } }).client.listChannels()).toEqual([]);
});

test.each([
  { remote_constraints: undefined }, { remote_balance: "9007199254740992" },
  { remote_constraints: { ...CHANNEL.remote_constraints, chan_reserve_sat: "-1" } },
  { remote_constraints: { ...CHANNEL.remote_constraints, max_pending_amt_msat: "9007199254740992" } },
  { remote_constraints: { ...CHANNEL.remote_constraints, max_accepted_htlcs: "30" } },
  { remote_constraints: { ...CHANNEL.remote_constraints, max_accepted_htlcs: 1.5 } },
  { active: "true" }, { pending_htlcs: [{ incoming: true, amount: "9007199254740992" }] },
])("missing or lossy channel evidence cannot become capacity: %j", async (patch) => {
  await expect(rig({ "/v1/channels?active_only=true": { channels: [{ ...CHANNEL, ...patch }] } }).client.listChannels())
    .rejects.toMatchObject({ code: "invalid_response" });
});
