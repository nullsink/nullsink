// PAYMENTS TRUST DOMAIN read endpoints — /order-status and /rails. Split out of reads.ts so the attested proxy binary,
// which imports only the prompt reads (/balance, /v1/models), never carries this payment-endpoint source. Both
// are cheap reads behind the shared, identity-free read throttle (no money gate), each `(req) => Promise<Response>`.
import { deny, readJsonBody } from "../http";
import { decimalsOf, type PaymentsEndpointDeps } from "./types";
import { readThrottled } from "./read-throttle";

// Upper bound on the optional /order-status `address` (the /buy pay_to a client scopes to). A type + length
// check is the whole validation: a non-matching address simply reads `closed`, so no per-rail charset regex
// is needed. 128 comfortably covers the longest we mint (Monero ~95, Bitcoin ~62) while rejecting a body
// padded past any real address to waste the exact-match lookup.
const MAX_ADDRESS_LEN = 128;

// POST /order-status: live payment progress for an in-flight order, keyed by the token's HASH (never the raw
// token — that goes only to /balance). The hash already crossed the wire to /buy, so this leaks nothing new;
// it reveals only how far along a payment is, never the balance. Once an order settles the row is dropped
// (settle.ts), so a credited/reaped/never-existed order all read `closed` — the dropped-link privacy
// property. The client confirms the actual credit via /balance.
export function makeOrderStatus(d: PaymentsEndpointDeps) {
  const { rails: RAILS, defaultRail: DEFAULT_RAIL, maxBuyBodyBytes: MAX_BUY_BODY_BYTES, orderTtlMs: ORDER_TTL_MS, latestOpenOrderByHash, openOrderByHashAddress, orderStatus, readRateLimit } = d;
  return async (req: Request): Promise<Response> => {
    const throttled = readThrottled(readRateLimit);
    if (throttled) return throttled;
    const parsed = await readJsonBody(req, MAX_BUY_BODY_BYTES);
    if ("rejection" in parsed) return parsed.rejection;
    const body = parsed.body;
    const hash: string | null = typeof body?.hash === "string" ? body.hash : null;
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return deny(400, "invalid_hash");
    // Optional `address`: the /buy pay_to the client is tracking. When present it is AUTHORITATIVE — it scopes
    // the lookup to the ONE order the payer is looking at, since a hash can have several open orders at once
    // (a top-up opens a second). Kept OPTIONAL, never required: an older cached bundle (or a curl user) polls
    // {hash} alone and must not 400 mid-payment — that would 400 the exact person the scoping protects. A
    // non-matching address just falls through to `closed` below, so validation is a type + length check only.
    let address: string | null = null;
    if (body?.address !== undefined) {
      if (typeof body.address !== "string" || body.address.length > MAX_ADDRESS_LEN) return deny(400, "invalid_address");
      address = body.address;
    }
    const order = address !== null ? openOrderByHashAddress(hash, address) : latestOpenOrderByHash(hash);
    if (!order) return Response.json({ state: "closed" });
    // Format by the ORDER's rail (a BTC order shows BTC sats/unit even while Monero is also active).
    // Fallback fires only if a rail is dropped from PAY_RAILS with open orders still live — it would then
    // render in the WRONG coin's scale/unit, so drain a rail's open orders before removing it.
    const r = RAILS.get(order.rail) ?? RAILS.get(DEFAULT_RAIL)!;
    const progress = orderStatus?.(order.order_index, order.rail);
    const received = progress?.received_atomic ?? 0;
    const confirmations = progress?.confirmations ?? 0;
    // waiting:    order open, no inbound EVER observed.
    // detected:   an inbound WAS observed — durably, via pending_orders.seen_at — but we have no live
    //             progress for it right now. That means the process restarted (deploy, restore, crash) and
    //             the wallet has not caught up yet. `orderStatus` is process-local and comes back empty, so
    //             without seen_at this order would report "waiting" and the client would render "not seen
    //             yet" OVER a payment we have already seen. A buyer who reads that may pay a SECOND time —
    //             and pay-once has already closed the order on the first deposit, so settle() drops the
    //             second one (no open order for that index) and it can never be credited. seen_at outlives
    //             the process, so this state can never regress back to "waiting".
    // confirming: seen, still gaining confirmations.
    // finalizing: confirmations met but the poller hasn't credited+closed it yet (e.g. the output is still
    //             locked) — the client should now check /balance for the authoritative credit.
    const state =
      received > 0
        ? confirmations < r.confirmations
          ? "confirming"
          : "finalizing"
        : order.seen_at != null
          ? "detected"
          : "waiting";
    return Response.json({
      state,
      confirmations,
      required: r.confirmations,
      received: (received / r.scale).toFixed(decimalsOf(r.scale)),
      expected: (order.expected_atomic / r.scale).toFixed(decimalsOf(r.scale)),
      unit: r.unit,
      expires_at: order.created_at + ORDER_TTL_MS,
    });
  };
}

// GET /rails: the active pay rails (name + display unit + confirmations), which one /buy defaults to, and
// the live purchase terms enforced by /buy. Limits and markup belong here rather than in a static browser
// bundle: deployments can configure them independently, and a stale UI must neither invite an amount the
// payment service will reject nor advertise a different markup from the one it quotes. Privacy-neutral (all
// fields describe public service capability). No-store keeps this configured-at-boot answer from surviving a
// deployment. A cheap read — the shared read limit applies.
export function makeRails(d: PaymentsEndpointDeps) {
  const { rails: RAILS, defaultRail: DEFAULT_RAIL, margin: MARGIN, buyMinUsd: BUY_MIN_USD, buyMaxUsd: BUY_MAX_USD, readRateLimit } = d;
  return async (_req: Request): Promise<Response> => {
    const throttled = readThrottled(readRateLimit);
    if (throttled) {
      throttled.headers.set("cache-control", "no-store");
      return throttled;
    }
    return Response.json(
      {
        default: DEFAULT_RAIL,
        // Publicly expose the exact multiplier /buy uses, not a rounded display percentage. 1.10 means the
        // buyer pays 1.10 USD of coin for each 1.00 USD of credit (a 10% funding markup).
        purchase: { min_usd: BUY_MIN_USD, max_usd: BUY_MAX_USD, markup_multiplier: MARGIN },
        rails: [...RAILS.values()].map((rv) => ({ name: rv.name, unit: rv.unit, confirmations: rv.confirmations })),
      },
      { headers: { "cache-control": "no-store" } },
    );
  };
}
