// LND's private REST boundary. No environment reads, order store, customer identifiers or spend methods.
// The payments worker must verify getInfo() before using a batch of observations; this client holds no
// readiness cache. Creation verifies identity itself before asking the receiver to mint an invoice.
import type { Incoming } from "./types";
import { MSATS_PER_SAT } from "./units";

export const LIGHTNING_INVOICE_SECONDS = 45 * 60;
const MAX_INVOICE_LENGTH = 8_192;
const MAX_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

export class LndError extends Error {
  constructor(readonly code: "unavailable" | "not_synced" | "invalid_response" | "wrong_node" | "missing_invoice") {
    super(`LND ${code}`); // Never include node response bodies, invoices, credentials or customer data.
  }
}

export type LndOptions = {
  url: string;
  macaroonHex: string;
  tlsCertificate: string;
  identityPubkey: string;
  network: "mainnet" | "testnet" | "signet" | "regtest";
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type InvoiceWatch = { orderIndex: number; paymentRef: string; expectedMsat: number };
export type LightningInvoice = InvoiceWatch & { invoice: string; expiresAt: number };
export type InvoiceObservation =
  | { state: "pending"; detected: boolean }
  | { state: "canceled" }
  | { state: "settled"; incoming: Incoming };

// Persisted channel snapshot, not a promise of routable capacity. Admission policy belongs to payments.
export type LightningChannel = {
  channelPoint: string;
  active: boolean;
  remoteBalanceSat: number;
  remoteReserveSat: number;
  maxPendingMsat: number;
  minHtlcMsat: number;
  maxAcceptedHtlcs: number;
  pendingIncomingSat: number[]; // LND truncates each HTLC from msat to sats in this response.
};

function invalid(): never { throw new LndError("invalid_response"); }

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function integer(value: unknown, positive = false): number {
  if (typeof value !== "string" || value.length > 16 || !/^(0|[1-9]\d*)$/.test(value)) return invalid();
  const n = BigInt(value);
  if (n > MAX_INTEGER || (positive && n === 0n)) return invalid();
  return Number(n);
}

function safe(value: number, positive = false): number {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) return invalid();
  return value;
}

function paymentHash(value: unknown): string {
  if (typeof value !== "string" || value.length !== 44) return invalid();
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== value) return invalid();
  return bytes.toString("hex");
}

function invoiceText(value: unknown): string {
  // LND is the trusted signer. Bind creation to its authoritative lookup; do not implement BOLT11 crypto.
  if (typeof value !== "string" || value.length > MAX_INVOICE_LENGTH || !/^ln[a-z0-9]{20,}$/.test(value)) return invalid();
  return value;
}

function validateWatch(watch: InvoiceWatch): void {
  safe(watch.orderIndex, true);
  safe(watch.expectedMsat, true);
  if (!/^[0-9a-f]{64}$/.test(watch.paymentRef)) invalid();
}

function parseInvoice(value: unknown, watch: InvoiceWatch) {
  const v = object(value);
  if (paymentHash(v.r_hash) !== watch.paymentRef || integer(v.add_index, true) !== watch.orderIndex ||
    integer(v.value_msat, true) !== watch.expectedMsat) return invalid();
  // Proto3 absent booleans/strings have these defaults; unknown types and unsupported modes fail closed.
  if ((v.is_amp !== undefined && v.is_amp !== false) ||
    (v.is_keysend !== undefined && v.is_keysend !== false) ||
    (v.fallback_addr !== undefined && v.fallback_addr !== "")) return invalid();
  if (typeof v.state !== "string" || !["OPEN", "ACCEPTED", "SETTLED", "CANCELED"].includes(v.state)) return invalid();
  const expiry = integer(v.expiry, true);
  if (expiry > LIGHTNING_INVOICE_SECONDS) return invalid();
  const expiresAt = safe((integer(v.creation_date, true) + expiry) * 1000, true);
  const receivedMsat = integer(v.amt_paid_msat);
  if (v.state === "SETTLED" && receivedMsat < watch.expectedMsat) return invalid();
  return { state: v.state as "OPEN" | "ACCEPTED" | "SETTLED" | "CANCELED",
    invoice: invoiceText(v.payment_request), expiresAt, receivedMsat, expiry };
}

export function makeLnd(options: LndOptions) {
  let base: URL;
  try { base = new URL(options.url); } catch { return invalid(); }
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash || base.pathname !== "/" ||
    !/^(?:[0-9a-f]{2})+$/i.test(options.macaroonHex) || !options.tlsCertificate.trim() ||
    !/^0[23][0-9a-f]{64}$/.test(options.identityPubkey) ||
    !["mainnet", "testnet", "signet", "regtest"].includes(options.network)) return invalid();
  const timeoutMs = options.timeoutMs ?? 5_000;
  safe(timeoutMs, true);
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request(path: string, body?: unknown): Promise<unknown> {
    try {
      const response = await fetchImpl(new URL(path, base), {
        method: body === undefined ? "GET" : "POST",
        headers: { "Grpc-Metadata-macaroon": options.macaroonHex, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        tls: { ca: options.tlsCertificate, rejectUnauthorized: true },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new LndError(response.status === 404 && path.startsWith("/v1/invoice/")
        ? "missing_invoice" : "unavailable");
      try { return await response.json(); } catch (error) {
        if (error instanceof SyntaxError) throw new LndError("invalid_response");
        throw error; // A failed/aborted body read is transport uncertainty, not malformed node evidence.
      }
    } catch (error) {
      if (error instanceof LndError) throw error;
      throw new LndError("unavailable");
    }
  }

  async function getInfo(): Promise<{ ready: boolean }> {
    const info = object(await request("/v1/getinfo"));
    const chains = info.chains;
    if (info.identity_pubkey !== options.identityPubkey || !Array.isArray(chains) || chains.length !== 1 ||
      object(chains[0]).chain !== "bitcoin" || object(chains[0]).network !== options.network) throw new LndError("wrong_node");
    if (typeof info.synced_to_chain !== "boolean") return invalid();
    return { ready: info.synced_to_chain };
  }

  async function lookup(watch: InvoiceWatch) {
    validateWatch(watch);
    // LookupInvoice's REST r_hash path is hexadecimal (its bytes response uses base64).
    return parseInvoice(await request(`/v1/invoice/${watch.paymentRef}`), watch);
  }

  async function createInvoice(amountSats: number): Promise<LightningInvoice> {
    const expectedMsat = safe(safe(amountSats, true) * MSATS_PER_SAT, true);
    if (!(await getInfo()).ready) throw new LndError("not_synced");
    const result = object(await request("/v1/invoices", {
      memo: "nullsink", value: String(amountSats), expiry: String(LIGHTNING_INVOICE_SECONDS), private: true,
    }));
    const watch = { orderIndex: integer(result.add_index, true), paymentRef: paymentHash(result.r_hash), expectedMsat };
    const invoice = invoiceText(result.payment_request);
    const checked = await lookup(watch);
    if (checked.invoice !== invoice || checked.expiry !== LIGHTNING_INVOICE_SECONDS || checked.state !== "OPEN") return invalid();
    return { ...watch, invoice, expiresAt: checked.expiresAt };
  }

  async function lookupInvoice(watch: InvoiceWatch): Promise<InvoiceObservation> {
    const v = await lookup(watch);
    if (v.state === "CANCELED") return { state: "canceled" };
    if (v.state === "SETTLED") return { state: "settled", incoming: {
      orderIndex: watch.orderIndex, idempotencyKey: `lightning:${watch.paymentRef}`,
      amount: v.receivedMsat, confirmations: 0, final: true,
    } };
    return { state: "pending", detected: v.state === "ACCEPTED" };
  }

  async function listChannels(): Promise<LightningChannel[]> {
    const result = object(await request("/v1/channels?active_only=true"));
    if (!Array.isArray(result.channels)) return invalid();
    return result.channels.map((entry) => {
      const c = object(entry);
      const constraints = object(c.remote_constraints);
      if (typeof c.channel_point !== "string" || !/^[0-9a-f]{64}:\d+$/.test(c.channel_point) ||
        typeof c.active !== "boolean" || !Array.isArray(c.pending_htlcs)) return invalid();
      const pendingIncomingSat: number[] = [];
      for (const value of c.pending_htlcs) {
        const htlc = object(value);
        if (typeof htlc.incoming !== "boolean") return invalid();
        const amount = integer(htlc.amount);
        if (htlc.incoming) pendingIncomingSat.push(amount);
      }
      return {
        channelPoint: c.channel_point, active: c.active,
        remoteBalanceSat: integer(c.remote_balance), remoteReserveSat: integer(constraints.chan_reserve_sat),
        maxPendingMsat: integer(constraints.max_pending_amt_msat), minHtlcMsat: integer(constraints.min_htlc_msat),
        maxAcceptedHtlcs: safe(constraints.max_accepted_htlcs as number), pendingIncomingSat,
      };
    });
  }

  return { getInfo, createInvoice, lookupInvoice, listChannels };
}
