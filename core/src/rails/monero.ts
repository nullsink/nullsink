// Minimal monero-wallet-rpc (JSON-RPC 2.0) client — the Monero pay rail's wallet driver, and the
// reference PayRail implementation (rails/types.ts). The wallet on the box is VIEW-ONLY: it derives
// per-order subaddresses and lists incoming deposits but cannot spend (spend key stays cold/offline). No
// spend method is used or exposed here.
//
// Expects a localhost JSON-RPC endpoint; URL via MONERO_WALLET_RPC_URL.
import { readFileSync } from "node:fs";
import { numEnv } from "../env";
import { xmrUsd } from "./rate";
import { ATOMIC_PER_XMR } from "./units";
import { RAIL_META } from "./catalog";
import type { AddressPayRail, AddressScan, NewAddress, Incoming } from "./types";

export class MoneroError extends Error {}

// status-check.timer samples the configured daemon every ten minutes. Only the monitor
// needs access to the daemon endpoint. No wallet or order data enters this file.
const TIP_PATH = "/run/nullsink-monero-tip";
const MAX_TIP_AGE_MS = 20 * 60_000;
function readTip(path: string): { height: number; observedAt: number; cleanupThrough: number } | null {
  try {
    const { height, observedAt, cleanupThrough } = JSON.parse(readFileSync(path, "utf8"));
    if (Number.isSafeInteger(height) && height > 0 && Number.isSafeInteger(observedAt) &&
        Number.isSafeInteger(cleanupThrough) && cleanupThrough > 0 && cleanupThrough < observedAt)
      return { height, observedAt, cleanupThrough };
  } catch { /* absent at boot, or unreadable */ }
  return null;
}

export type MoneroOptions = {
  rpcUrl: string;
  accountIndex: number;
  confirmations: number; // finality depth — an output is `final` (creditable) at >= this many confirmations
  timeoutMs: number;
  tipPath?: string;
  fetchImpl?: typeof fetch; // injectable so tests don't hit a real wallet-rpc
};

// Build a wallet-rpc client bound to one endpoint. Prod uses the singleton below; tests inject a fetch
// returning canned JSON-RPC responses.
export function makeMonero(opts: MoneroOptions) {
  const fetchImpl = opts.fetchImpl ?? fetch;

  async function rpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const res = await fetchImpl(opts.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "0", method, params }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (res.status !== 200) throw new MoneroError(`wallet-rpc HTTP ${res.status}`);
    const json: any = await res.json();
    if (json?.error) {
      throw new MoneroError(`wallet-rpc ${method}: ${json.error.message ?? JSON.stringify(json.error)}`);
    }
    if (json?.jsonrpc !== "2.0" || json.id !== "0" || !json.result ||
        typeof json.result !== "object" || Array.isArray(json.result))
      throw new MoneroError("wallet-rpc: malformed response");
    return json.result;
  }

  // Create a fresh per-order subaddress in the configured account. The subaddress minor index IS the
  // order's integer key (PayRail's orderIndex).
  async function createAddress(label?: string): Promise<NewAddress> {
    const r = await rpc("create_address", { account_index: opts.accountIndex, label });
    if (typeof r?.address !== "string" || typeof r?.address_index !== "number") {
      throw new MoneroError("create_address: unexpected response");
    }
    return { address: r.address, orderIndex: r.address_index };
  }

  // Confirmed incoming transfers in the configured account, normalised to the rail-neutral Incoming shape.
  // get_transfers returns ONE entry PER OUTPUT, so several may share a txid (multiple outputs, or paying
  // two of our subaddresses). We fetch only `in` (confirmed, confs ≥ 1), NOT the pool/unconfirmed set: an
  // on-chain confirmed transfer is monotonic, not flickering like a pool entry. But the wallet's REPORTING
  // is NOT monotonic: a rescan/node resync can transiently return an empty `in` (coerced to [] below),
  // indistinguishable here from "nobody paid yet". Only scan() can authorize cleanup.
  // Pass `orderIndices` (subaddress minor indices) to scope get_transfers to just those subaddresses;
  // without it the account's full lifetime of outputs is returned every call, growing unbounded and
  // eventually tripping the timeout. An empty/omitted list means NO filter — wallet-rpc treats
  // subaddr_indices:[] as "all" — so a caller with nothing to watch must SKIP this call, not pass [].
  //
  // We OWN finality here: each output is marked `final` (confs ≥ our threshold AND not time-locked), and a
  // double-spend-flagged output is DROPPED entirely (it can never credit, so it must neither mark its order
  // "being paid" in settle's seen-set nor animate /order-status progress). The idempotency key is
  // `txid:minor` — NOT per-output — so several outputs of one tx to the SAME subaddress aggregate into one
  // credit, while one tx paying TWO subaddresses stays two distinct keys (the money-loss guard). Amounts
  // beyond JS-safe integer precision (~9000 XMR in one output) invalidate the batch. Skipping a
  // single row could book a partial amount or enable cleanup of its order.
  async function incomingTransfers(orderIndices?: number[]): Promise<Incoming[]> {
    const params: Record<string, unknown> = { in: true, account_index: opts.accountIndex };
    if (orderIndices && orderIndices.length > 0) params.subaddr_indices = orderIndices;
    const r = await rpc("get_transfers", params);
    if ((!Object.hasOwn(r, "in") && Object.keys(r).length > 0) ||
        Object.keys(r).some(k => !["in", "out", "pending", "failed", "pool"].includes(k) ||
          !Array.isArray(r[k]) || (k !== "in" && r[k].length !== 0)))
      throw new MoneroError("get_transfers: unexpected result");
    const out: Incoming[] = [];
    const states = new Map<string, { confirmations: number; locked: boolean; double_spend_seen: boolean }>();
    const watch = orderIndices?.length ? new Set(orderIndices) : null;
    for (const t of r.in ?? []) {
      const orderIndex = t?.subaddr_index?.minor;
      if (!Number.isSafeInteger(orderIndex) || orderIndex < 0 || (watch && !watch.has(orderIndex)) ||
          t.subaddr_index.major !== opts.accountIndex || !Number.isSafeInteger(t.amount) || t.amount <= 0 ||
          typeof t.txid !== "string" || !/^[0-9a-f]{64}$/.test(t.txid) ||
          !Number.isSafeInteger(t.confirmations) || t.confirmations < 0 ||
          typeof t.locked !== "boolean" || typeof t.double_spend_seen !== "boolean")
        throw new MoneroError("get_transfers: malformed incoming transfer");
      const previous = states.get(t.txid);
      if (previous && (previous.confirmations !== t.confirmations || previous.locked !== t.locked ||
          previous.double_spend_seen !== t.double_spend_seen))
        throw new MoneroError("get_transfers: inconsistent transaction state");
      states.set(t.txid, t);
      if (t.double_spend_seen) continue;
      const { amount, confirmations, locked } = t;
      out.push({
        orderIndex,
        idempotencyKey: `${t.txid}:${orderIndex}`,
        amount,
        confirmations,
        final: confirmations >= opts.confirmations && !locked,
      });
    }
    return out;
  }

  async function walletHeight(): Promise<number | null> {
    try {
      const { height } = await rpc("get_height");
      if (Number.isSafeInteger(height) && height > 0) return height;
    } catch { /* confirmed transfers may still be available */ }
    return null;
  }

  async function scan(indices: number[]): Promise<AddressScan> {
    if (indices.length === 0) return { transfers: [], cleanupThrough: null };
    // Capture the daemon observation BEFORE fetching. A wallet that catches up after a
    // partial read cannot make that read complete. Check again for a reset during the call.
    const tip = readTip(opts.tipPath ?? TIP_PATH);
    const fresh = () => tip && tip.observedAt <= Date.now() && Date.now() - tip.observedAt <= MAX_TIP_AGE_MS;
    const before = fresh() ? await walletHeight() : null;
    const transfers = await incomingTransfers(indices);
    if (tip && before !== null && before >= tip.height) {
      const after = await walletHeight();
      if (after !== null && after >= before && fresh())
        return { transfers, cleanupThrough: tip.cleanupThrough };
    }
    return { transfers, cleanupThrough: null };
  }

  return { createAddress, incomingTransfers, scan };
}

const RPC_URL = process.env.MONERO_WALLET_RPC_URL ?? "http://127.0.0.1:18083/json_rpc";
const ACCOUNT_INDEX = numEnv("MONERO_ACCOUNT_INDEX", 0, 0, 1_000_000);
const TIMEOUT_MS = numEnv("MONERO_TIMEOUT_MS", 30_000, 100, 600_000);
// Finality depth (also shown to buyers as confirmations_required). 10 = XMR finality. Per-rail env
// (MONERO_CONFIRMATIONS) with NO shared fallback — a generic CONFIRMATIONS both rails read would let one
// value govern both (dropping XMR's 10 to e.g. BTC's 3, a shallow reorg-exposed gate), the exact hazard the
// per-rail split exists to kill. Routed through numEnv (range [0,720]) so a typo fails fast at boot
// rather than silently reverting to the default and quietly weakening the gate.
const CONFIRMATIONS = Math.floor(numEnv("MONERO_CONFIRMATIONS", 10, 0, 720));

// The Monero rail: view-only wallet detection + the XMR/USD quote source (rate.ts) + the piconero scale
// (units.ts) + the confirmation depth. rails/index.ts registers it; the composition root selects active
// rails via PAY_RAILS (legacy PAY_RAIL = a single name); monero is the fallback default and, listed first,
// the /buy default.
const wallet = makeMonero({ rpcUrl: RPC_URL, accountIndex: ACCOUNT_INDEX, confirmations: CONFIRMATIONS, timeoutMs: TIMEOUT_MS });
export const moneroRail: AddressPayRail = {
  name: "monero",
  scale: ATOMIC_PER_XMR,
  confirmations: CONFIRMATIONS,
  unit: RAIL_META.monero.unit,
  paymentKind: "address",
  createPayment: async () => ({ paymentKind: "address", ...await wallet.createAddress("ns") }),
  scan: wallet.scan,
  rateUsd: xmrUsd,
  paymentUri: (address, amount) => `monero:${address}?tx_amount=${amount}`,
};
