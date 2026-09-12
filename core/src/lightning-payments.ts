// Payments owns reconciliation and admission. The receiver never sees a customer key or the order store.
import { MAX_LIGHTNING_OPEN_ORDERS, type OrdersStore, type PendingOrder } from "./ledger/orders";
import { settlePayments } from "./ledger/settle";
import { LndError, type InvoiceObservation, type InvoiceWatch, type LightningChannel, type makeLnd } from "./rails/lnd";
import { MSATS_PER_BTC, MSATS_PER_SAT } from "./rails/units";

const CONCURRENCY = 5;
const CAPACITY_TTL_MS = 15_000;
const ALERT_INTERVAL_MS = 60_000;
const UNRESOLVED_GRACE_MS = 15 * 60_000;
const MAX_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
type Issue = LndError["code"] | "paused" | "stale" | "low_capacity" | "busy";
type Result = { order: PendingOrder; observation: InvoiceObservation } | { error: LndError["code"] };

function integer(value: number, positive = false): bigint {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) throw new LndError("invalid_response");
  return BigInt(value);
}

function watch(order: PendingOrder): InvoiceWatch {
  integer(order.order_index, true);
  integer(order.expected_atomic, true);
  if (order.expected_atomic % MSATS_PER_SAT !== 0 || order.payment_ref == null ||
    !/^[0-9a-f]{64}$/.test(order.payment_ref) || order.expires_at == null) throw new LndError("invalid_response");
  integer(order.expires_at, true);
  return { orderIndex: order.order_index, paymentRef: order.payment_ref, expectedMsat: order.expected_atomic };
}

function identity(order: PendingOrder): string {
  return JSON.stringify([order.order_index, order.payment_ref, order.expected_atomic, order.expires_at]);
}

function sameOrders(a: PendingOrder[], b: PendingOrder[]): boolean {
  const expected = new Set(a.map(identity));
  return a.length === b.length && b.every((order) => expected.has(identity(order)));
}

type Capacity = { headroom: bigint; minimum: bigint; channels: { room: bigint; minimum: bigint }[] };

function capacity(channels: LightningChannel[]): Capacity {
  let total = 0n;
  let smallest: bigint | undefined;
  const usable: Capacity["channels"] = [];
  const seen = new Set<string>();
  for (const channel of channels) {
    if (seen.has(channel.channelPoint)) throw new LndError("invalid_response");
    seen.add(channel.channelPoint);
    if (!channel.active) continue;
    const balance = (integer(channel.remoteBalanceSat) - integer(channel.remoteReserveSat)) * BigInt(MSATS_PER_SAT);
    // ListChannels truncates each incoming HTLC to sats. Round each up conservatively for its in-flight cap.
    const pending = channel.pendingIncomingSat.reduce((sum, sats) => sum + integer(sats) * BigInt(MSATS_PER_SAT) + 999n, 0n);
    const inflight = integer(channel.maxPendingMsat) - pending;
    const minimum = integer(channel.minHtlcMsat);
    const slots = integer(channel.maxAcceptedHtlcs) - BigInt(channel.pendingIncomingSat.length);
    const room = balance < inflight ? balance : inflight;
    // Pending HTLCs are already absent from the committed remote balance; do not subtract them twice.
    if (slots > 0n && room > 0n && room >= minimum) {
      total += room;
      usable.push({ room, minimum });
      if (smallest === undefined || minimum < smallest) smallest = minimum;
    }
    if (total > MAX_INTEGER) throw new LndError("invalid_response");
  }
  return { headroom: total, channels: usable,
    minimum: smallest !== undefined && smallest > BigInt(MSATS_PER_SAT) ? smallest : BigInt(MSATS_PER_SAT) };
}

export function makeLightningPayments(options: {
  receiver: ReturnType<typeof makeLnd>;
  orders: OrdersStore;
  maxOpenOrders: number;
  enabled?: boolean;
  now?: () => number;
  onEnqueued?: (count: number) => void;
  onAlert?: (message: string) => void;
}) {
  const { receiver, orders, maxOpenOrders, enabled = false } = options;
  const now = options.now ?? Date.now;
  integer(maxOpenOrders, true);
  const openLimit = Math.min(MAX_LIGHTNING_OPEN_ORDERS, maxOpenOrders - 1);
  const reservations = new Map<symbol, bigint>();
  let generation = 0;
  let snapshot: Capacity & { at: number } | undefined;
  let issue: Issue = "stale";
  // Missing history and node replacement require operator repair and a process restart to acknowledge it.
  // The latch only pauses creation: the expected node's valid retained invoices keep reconciling.
  let incident: "wrong_node" | "missing_invoice" | undefined;
  let flight: Promise<void> | undefined;
  let faultSince: number | undefined;
  let lastAlertAt = -Infinity;

  function invalidate(reason: Issue): void {
    snapshot = undefined;
    issue = reason;
    if (reason === "wrong_node" || reason === "missing_invoice") incident = reason;
  }

  function remaining(expectedMsat?: number): { issue: Issue | null; room: bigint } {
    if (!enabled) return { issue: "paused", room: 0n };
    if (incident) return { issue: incident, room: 0n };
    if (!snapshot) return { issue, room: 0n };
    const age = now() - snapshot.at;
    if (age < 0 || age >= CAPACITY_TTL_MS) return { issue: "stale", room: 0n };
    const open = orders.openOrders("lightning");
    if (open.length + reservations.size >= openLimit || orders.openCount() + reservations.size >= maxOpenOrders)
      return { issue: "busy", room: 0n };
    let promised = 0n;
    try {
      for (const order of open) promised += BigInt(watch(order).expectedMsat);
    } catch {
      invalidate("invalid_response");
      return { issue, room: 0n };
    }
    for (const amount of reservations.values()) promised += amount;
    // A channel whose minimum exceeds the whole invoice cannot carry even one part of that payment.
    const eligible = expectedMsat === undefined ? snapshot.headroom : snapshot.channels.reduce((sum, channel) =>
      channel.minimum <= BigInt(expectedMsat) ? sum + channel.room : sum, 0n);
    const room = eligible - promised;
    return { issue: room < snapshot.minimum ? "low_capacity" : null, room };
  }

  function available(): boolean { return remaining().issue === null; }

  function reserve(expectedMsat: number): (() => void) | undefined {
    if (!Number.isSafeInteger(expectedMsat) || expectedMsat <= 0 || expectedMsat % MSATS_PER_SAT !== 0) return;
    const free = remaining(expectedMsat);
    if (free.issue || !snapshot || BigInt(expectedMsat) < snapshot.minimum || BigInt(expectedMsat) > free.room) return;
    const key = Symbol();
    reservations.set(key, BigInt(expectedMsat));
    generation++;
    return () => {
      if (reservations.delete(key)) {
        generation++;
        invalidate("stale"); // Success exposes a new watch; failure may have observed a degraded receiver.
      }
    };
  }

  async function run(): Promise<void> {
    const startedGeneration = generation;
    try {
      if (!(await receiver.getInfo()).ready) { invalidate("unavailable"); return; }
      const initial = orders.openOrders("lightning");
      if (initial.length > MAX_LIGHTNING_OPEN_ORDERS) { invalidate("busy"); return; }
      const results: Result[] = [];
      for (let offset = 0; offset < initial.length; offset += CONCURRENCY) {
        results.push(...await Promise.all(initial.slice(offset, offset + CONCURRENCY).map(async (order): Promise<Result> => {
          try { return { order, observation: await receiver.lookupInvoice(watch(order)) }; }
          catch (error) {
            const code = error instanceof LndError ? error.code : "unavailable";
            invalidate(code); // Close admission as soon as uncertainty is observed, before the other reads finish.
            return { error: code };
          }
        })));
        if (results.some((result) => "error" in result && result.error === "wrong_node")) return;
      }

      let complete = results.every((result) => !("error" in result));
      let failure = results.find((result): result is { error: LndError["code"] } => "error" in result)?.error;
      const retained = new Map(initial.map((order) => [order.order_index, order]));
      const current = new Map(orders.openOrders("lightning").map((order) => [order.order_index, order]));
      let enqueued = 0;
      for (const result of results) {
        if ("error" in result) continue;
        const { order, observation } = result;
        const live = current.get(order.order_index);
        if (!live || identity(live) !== identity(order)) { complete = false; invalidate("stale"); continue; }
        if (observation.state === "pending") {
          if (observation.detected) orders.markSeen(order.order_index, "lightning", now());
          continue; // Expiry is display-only. OPEN/ACCEPTED retain their mapping however old they are.
        }
        // Removing a reservation must never expose headroom from before this terminal observation.
        // Keep invalidation and the money/order mutation synchronous, with no await between them.
        invalidate("stale");
        try {
          if (observation.state === "canceled") orders.removeOrder(order.order_index, "lightning");
          else {
            const incoming = observation.incoming;
            if (incoming.orderIndex !== order.order_index || incoming.idempotencyKey !== `lightning:${order.payment_ref}` ||
              !incoming.final || integer(incoming.amount, true) < BigInt(order.expected_atomic)) throw new LndError("invalid_response");
            enqueued += settlePayments([incoming], orders, now(), { scale: MSATS_PER_BTC, asset: "lightning", rail: "lightning" });
          }
          retained.delete(order.order_index);
        } catch {
          complete = false;
          failure = "invalid_response";
          invalidate("invalid_response");
        }
      }
      if (enqueued > 0) options.onEnqueued?.(enqueued);
      if (!complete) { invalidate(failure ?? "stale"); return; }
      if (reservations.size > 0 || !sameOrders([...retained.values()], orders.openOrders("lightning")) || generation !== startedGeneration) {
        invalidate("stale"); return;
      }
      // This is the only capacity read. It starts after terminal writes; a creation overlapping it
      // invalidates this pass, so an older read cannot republish readiness for newly exposed invoices.
      const at = now();
      const usable = capacity(await receiver.listChannels());
      if (reservations.size > 0 || !sameOrders([...retained.values()], orders.openOrders("lightning")) || generation !== startedGeneration) {
        invalidate("stale"); return;
      }
      snapshot = { ...usable, at };
    } catch (error) {
      invalidate(error instanceof LndError ? error.code : "unavailable");
    }
  }

  function status() { return { issue: incident ?? (snapshot ? remaining().issue : issue) }; }

  function report(): void {
    if (!options.onAlert) return;
    const at = now();
    const current = status().issue;
    // An intentional pause is quiet, but receiver errors still surface through status while paused.
    const actionable = current === "paused" ? null : current;
    // Changing error reasons does not reset a continuously unhealthy receiver's grace period.
    if (!actionable) faultSince = undefined;
    else if (faultSince === undefined || at < faultSince) faultSince = at;
    if (at >= lastAlertAt && at - lastAlertAt < ALERT_INTERVAL_MS) return;
    const unresolved = orders.openOrders("lightning").some((order) =>
      order.expires_at !== null && at - order.expires_at >= UNRESOLVED_GRACE_MS);
    const receiverAlert = actionable && (actionable === "wrong_node" || actionable === "missing_invoice" ||
      at - faultSince! >= ALERT_INTERVAL_MS);
    if (receiverAlert) options.onAlert(`LIGHTNING UNAVAILABLE: ${actionable}; inspect receiver and admission evidence`);
    if (unresolved)
      options.onAlert("LIGHTNING UNRESOLVED: retained invoice is at least 15 minutes past expiry; reconcile authoritative evidence, never age-delete");
    // Repeat persistent faults inside status-check's journal lookback; no identifiers or node balances.
    if (receiverAlert || unresolved) lastAlertAt = at;
  }

  function poll(): Promise<void> {
    if (!flight) flight = run().finally(() => { flight = undefined; report(); });
    return flight;
  }

  // Operator diagnostics must still expose reconciliation failures while admission is manually paused.
  return { poll, available, reserve, status };
}
