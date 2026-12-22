// POST /buy: quote a crypto payment for a token. The client generates its token locally and sends only the
// hash; the poller credits it once the deposit confirms. Self-serve and public: the billing hold is a sound
// upper bound (hold.ts), so /buy yields no free usage. Extracted from handler.ts.
import { deny, denyThrottled, readJsonBody } from "../http";
import * as log from "../log";
import * as metrics from "../metrics";
import { SATS_PER_BTC, MSATS_PER_SAT } from "../rails/units";
import { decimalsOf, type PaymentsEndpointDeps } from "./types";

export function makeBuy(d: PaymentsEndpointDeps) {
  const {
    rails: RAILS,
    defaultRail: DEFAULT_RAIL,
    margin: MARGIN,
    buyMinUsd: BUY_MIN_USD,
    buyMaxUsd: BUY_MAX_USD,
    orderTtlMs: ORDER_TTL_MS,
    maxOpenOrders: MAX_OPEN_ORDERS,
    maxBuyBodyBytes: MAX_BUY_BODY_BYTES,
    openCount,
    tryAddOrder,
    buyRateLimit,
    lightningAdmission,
  } = d;
  // In-flight createPayment reservations (this process). Gated at the slot check below so a burst never
  // starts more creates than free slots; per-handler state, resets between tests. See the reservation.
  let pendingCreates = 0;

  return async function buy(req: Request): Promise<Response> {
    // Global, identity-free burst guard — cheapest shed under a flood (no body/parse/wallet/rate I/O).
    // Fail-safe: throttles everyone, fine because /buy yields no free value. Bounds order-creation RATE
    // (cap bounds concurrent total, reaper bounds duration); none alone stops a determined attacker.
    if (buyRateLimit && !buyRateLimit.tryConsume()) {
      metrics.recordReject("buy"); // /buy local rate-limit shed
      // Match the free-read throttle: a real 429 carries a concrete backoff hint, not just a code.
      return denyThrottled(1);
    }
    const parsed = await readJsonBody(req, MAX_BUY_BODY_BYTES);
    if ("rejection" in parsed) return parsed.rejection;
    const body = parsed.body;
    const hash: string | null = typeof body?.hash === "string" ? body.hash : null;
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return deny(400, "invalid_hash");
    const creditUsd = body?.credit_usd;
    if (
      typeof creditUsd !== "number" ||
      !Number.isFinite(creditUsd) ||
      creditUsd < BUY_MIN_USD ||
      creditUsd > BUY_MAX_USD
    )
      return deny(400, "invalid_amount");
    // Default only when the rail is omitted. A malformed, unknown, or inactive rail must never silently
    // fall back, which would quote the wrong coin.
    if (body.rail !== undefined && typeof body.rail !== "string") return deny(400, "unknown_rail");
    const railName = body.rail === undefined ? DEFAULT_RAIL : body.rail;
    const r = RAILS.get(railName);
    if (!r) return deny(400, "unknown_rail");
    if (r.paymentKind === "lightning_invoice" && !lightningAdmission?.available()) {
      return deny(503, "rail_unavailable");
    }

    // Cheap pre-check: counts pendingCreates so the bulk of an over-cap flood sheds before the rate
    // round-trip; the load-bearing gate is the reservation below.
    if (openCount() + pendingCreates >= MAX_OPEN_ORDERS) {
      metrics.recordReject("orders"); // at the open-order cap
      return deny(503, "busy_try_later");
    }

    let rate: number;
    try {
      rate = await r.rateUsd();
    } catch (err) {
      log.warn("buy", `rate unavailable: ${log.errMsg(err)}`);
      return deny(503, "rate_unavailable");
    }
    // A resolved rate must be finite and positive. A degenerate value (0, negative, NaN, Infinity — a
    // broken/empty price source that RETURNS rather than throws) poisons the quote: expectedAtomic below
    // goes to 0 / non-finite, producing an order that can NEVER credit (settle skips it on the
    // `expected_atomic <= 0` guard) or credits nothing. Treat it exactly like an unavailable rate: a
    // retryable 503, never a stuck order. Same reason string so the health-check journal grep pages on it.
    if (!Number.isFinite(rate) || rate <= 0) {
      log.warn("buy", `rate invalid (${rate}); treating as unavailable`);
      return deny(503, "rate_unavailable");
    }
    // Expected amount = credit_usd × MARGIN dollars in atomic units, rounded UP so the margin is never
    // eroded. Credit is locked here (credit_micros); settlement credits proportional to the amount received
    // vs. this expectation, so no rate is re-fetched at payment time.
    // Lightning invoices request whole sats; settlement retains the exact received millisatoshis.
    const expectedAtomic = r.paymentKind === "lightning_invoice"
      ? Math.ceil(((creditUsd * MARGIN) / rate) * SATS_PER_BTC) * MSATS_PER_SAT
      : Math.ceil(((creditUsd * MARGIN) / rate) * r.scale);
    const creditMicros = Math.round(creditUsd * 1_000_000);
    const grossMicros = Math.round((expectedAtomic / r.scale) * rate * 1_000_000);
    if (!Number.isSafeInteger(expectedAtomic) || expectedAtomic <= 0 ||
        !Number.isSafeInteger(creditMicros) || creditMicros <= 0 ||
        !Number.isSafeInteger(grossMicros) || grossMicros <= 0) {
      return deny(503, "rate_unavailable");
    }
    // Address expiry uses the creation timestamp. Lightning persists the receiver's actual expiry.
    const createdAt = Date.now();

    // Reserve a create slot BEFORE the irreversible createPayment, gating on committed orders + creates
    // already in flight. The check and the ++ run with no await between them, so in this single-threaded
    // event loop they're atomic: at most (MAX_OPEN_ORDERS − openCount()) creates are ever in flight, so a
    // loser is shed HERE and never mints an address — a claim made only after the create would reject the
    // race but orphan the minted address. Held until the row commits or the attempt fails, then released
    // in `finally` (a committed order is then counted by openCount() instead, keeping the sum stable).
    if (openCount() + pendingCreates >= MAX_OPEN_ORDERS) {
      metrics.recordReject("orders"); // at the open-order cap, reservation gate
      return deny(503, "busy_try_later");
    }
    const lightningReservation = r.paymentKind === "lightning_invoice"
      ? lightningAdmission?.reserve(expectedAtomic)
      : undefined;
    if (r.paymentKind === "lightning_invoice" && !lightningReservation) return deny(503, "rail_unavailable");
    pendingCreates++;
    try {
      let instructions;
      try {
        // The ticket already binds the exact quoted amount. Receiver descriptions are fixed;
        // the temporary payment-to-key association belongs exclusively to pending.db.
        instructions = r.paymentKind === "lightning_invoice"
          ? await lightningReservation!.create()
          : await r.createPayment(expectedAtomic);
        if (instructions.paymentKind !== r.paymentKind) throw new Error("payment instruction kind mismatch");
      } catch (err) {
        log.warn("buy", `createPayment failed: ${log.errMsg(err)}`);
        return deny(502, "wallet_unavailable");
      }
      // Hard cap backstop: the reservation already bounds in-process creates to the free-slot count, but
      // this count-gated insert is the authoritative, race-free ceiling that ALSO holds across processes
      // (two app instances sharing pending.db, where the in-memory counter can't see the other). In
      // single-process it never fails; if it ever does, log a COUNT-only line (no hash) and reject.
      const expiresAt = instructions.paymentKind === "lightning_invoice" ? instructions.expiresAt : createdAt + ORDER_TTL_MS;
      const claimed = tryAddOrder(
        {
          rail: railName, // the buyer's chosen pay rail (defaults to DEFAULT_RAIL when the request omits it)
          order_index: instructions.orderIndex,
          address: instructions.address,
          hash,
          expected_atomic: expectedAtomic,
          credit_micros: creditMicros,
          received_atomic: 0,
          created_at: createdAt,
          expires_at: expiresAt,
          ...(instructions.paymentKind === "lightning_invoice" ? { payment_ref: instructions.paymentRef } : {}),
          rate_usd: rate, // lock the quote rate so settle books gross independent of any later MARGIN change
        },
        MAX_OPEN_ORDERS,
      );
      if (!claimed) {
        log.warn("buy", "slot race lost at cap; created payment could not be retained");
        metrics.recordReject("orders"); // cross-process claim lost at the cap
        return deny(503, "busy_try_later");
      }
      metrics.observeOpenOrders(openCount()); // high-water open orders — the count only RISES here, so observing at creation catches every peak (vs. a sampling tick)
      const amount = (expectedAtomic / r.scale).toFixed(decimalsOf(r.scale));
      return Response.json({
        rail: railName,
        payment_kind: instructions.paymentKind,
        ...(instructions.paymentKind === "lightning_invoice" ? { payment_ref: instructions.paymentRef } : {}),
        pay_to: instructions.address,
        pay_uri: r.paymentUri(instructions.address, amount),
        amount,
        unit: r.unit,
        rate_usd: rate,
        confirmations_required: r.confirmations,
        expires_at: expiresAt,
      });
    } finally {
      pendingCreates--;
      lightningReservation?.release();
    }
  };
}
