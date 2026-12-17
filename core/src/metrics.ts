// Aggregate, identity-free operational counters — the "are we serving, and are we nearing a ceiling?"
// signal. Like log.ts, this is a process-global, in-memory module (NO per-request record, no identity, reset
// on restart, nothing persisted). It holds only aggregate COUNTS + high-water marks, flushed to one [metrics]
// journald line on a coarse cadence and on shutdown (each composition root), then the window resets. Families:
//
//   bill.*     — money-safety anomalies on the metered path (handler.ts). Each is ALSO logged per-event at
//     ERROR there (and paged by deploy/status-check.sh); these are the trend behind that page.
//       refundedInFull  a 2xx / stream carried NO parseable usage, so real usage was served and billed
//                       NOTHING — the one event log.ts says to alert on. A spike = a metering break.
//       holdExceeded    actual cost priced ABOVE the up-front hold; the refund was clamped to 0 (no
//                       overdraft). Sound by construction, but a spike means the hold is mis-sized.
//   upstream.* — every reason a forwarded request came back non-2xx (i.e. the served↔req gap), BY CAUSE,
//     classified in handler.ts relayOrSanitizeUpstream + the transport catch. Level is per-member, not a
//     family-wide rule: the our/provider-side causes below pair with a per-event log → WARN; relayed4xx is
//     the CLIENT's own request error → routine INFO (no per-event log — a 4xx body can echo the prompt).
//       throttle    a relayed genuine HTTP 429 rate limit — the ceiling tripwire (NOT an out-of-funds 429)
//       server      relayed 5xx / overload — provider failure or a compatibility layer's misclassified request error
//       auth        401/403 — OUR key/permission is wrong (operator must fix)
//       billing     out-of-funds (the upstream wore 400/402/429; we mask to 503) — top up the account
//       timeout     the upstream call hit our wall-clock cap (504) — often a long generation, not an outage
//       unreachable a transport failure reaching the upstream (502) — DNS/connection/TLS down
//       relayed4xx  a user-fixable 400/422/413 passed back verbatim — the CLIENT's request error (not
//                   ours, not the provider's). Routine INFO, not a problem: no operator action, it just
//                   itemizes the gap. (Emitted as `upstream:4xx`, keeping the family's label prefix.)
//       notfound    the provider rejected the MODEL (Anthropic 404 / OpenAI 404|400) — the CLIENT's bad or
//                   unsupported model, relayed with the exact provider explanation. Routine INFO, like relayed4xx.
//                   Emitted as `upstream:notfound`.
//       other       a relayed non-2xx that is none of the buckets above (a rare 405/409/…). WARN. Emitted as
//                   `upstream:other`. With notfound + other, EVERY
//                   forwarded non-2xx is now bucketed, so served + Σ upstream.* = req (the gap reconciles).
//   failure.*  — detail counters for the ambiguous accepted-request failures whose rate and exposure we need to
//     measure. These do NOT add another primary request outcome; they annotate servedPartial,
//     streamAborted, or upstream.unreachable so the reconciliation identity below remains unchanged.
//       streamReported     upstream-failed SSE billed provider-reported partial usage (count + microdollars)
//       streamEstimated    upstream-failed SSE billed a visible-work estimate (count + microdollars)
//       streamRefunded     upstream-failed SSE had no usage evidence and fully refunded
//       streamTimeout      upstream-failed SSE reached the wall-clock cap after 2xx headers (count only);
//                          orthogonal to the reported/estimated/refunded settlement evidence above
//       bufferedInputFloor buffered HTTP received 2xx headers, then its body broke; caller got 502 and paid
//                          the conservative input floor (count + microdollars)
//   streamPartial.* — aggregate detail for the existing servedPartial outcome, not every incomplete response.
//     Cause and evidence are separate totals: they cannot attribute estimated charges to a specific cause.
//     client_cancel observes downstream cancellation, not intent. Evidence is reported usage or a local
//     estimate (including input-only floors); microdollars are effective user charges, not provider losses.
//   billingEvidence.* — confirmed settlements with reported or estimated usage, on EVERY buffered/stream
//     termination path (including clean EOF). Counts include valid zero-cost usage; evidence-free refunds
//     are excluded. Microdollars are effective charges after the hold clamp, not provider cost or loss.
//     This overlaps the partial/failure details above and never adds a primary request outcome. Like all
//     counters here it is windowed and in-memory, not a durable financial reconciliation record.
//   sealedUsage — upstream dispatch attempts and the sealed subset of confirmed reported settlements.
//     Dispatch and settlement can land in different windows. Micros are the actual debit after the hold clamp.
//   anthropic.* — confirmed Anthropic settlements (including refunds) and effective user debit totals.
//     Upfront refusal counts are mutually exclusive billed/free/unclassified outcomes; policyWarnings
//     counts missing/malformed or unfamiliar category metadata once per settled refusal. These details
//     never add a primary request outcome and retain no category strings or request identity.
//   reject.*   — LOCAL shedding WE did, before/without an upstream call (our own limits, not the vendor):
//       buy       /buy global rate-limit 429
//       read      /balance + /order-status + /rails read-throttle 429
//       orders    MAX_OPEN_ORDERS "busy_try_later" 503
//   auth.*     — customer credential rejections across inference + /balance (never provider keys).
//       missing    no usable credential (401)
//       unknown    token absent from the ledger, including never-funded keys (401)
//       conflict   two different usable credentials (400); neither is looked up
//     Detail counts overlap gate.auth and balance.unknown; do not add them to request totals.
//     Routine INFO, with no tokens, hashes or other identities.
//   balance.*  — GET /balance outcomes, separated from the shared free-read throttle. Conflicting
//     credentials appear only in auth.conflict; the existing outcome counters retain their meanings.
//       ok         a funded token's balance was returned
//       unknown    missing/unrecognised token (401)
//       throttled  the balance endpoint's share of reject.read
//       error      an unexpected balance-read failure reached the handler
//   credit.*   — durable payment→balance outbox throughput. Counts only outcomes, never a hash, amount,
//     address, rail, or idempotency key.
//       enqueued        fresh credits durably added to the outbox
//       acked           rows acknowledged after applied or already_applied
//       alreadyApplied  acked redeliveries the receiver had committed before (exactly-once dedupe)
//       blocked         drain ticks stopped by an ambiguous socket outcome; rows remain durable for retry
//   gate.*     — metered requests REJECTED before we forwarded upstream (so NOT in `requests`/`served`). All
//     client-caused + expected, so counter-only (no per-event log) and routine INFO — but a spike is visible
//     (e.g. `gate:auth=5000` = an unauthenticated/bad-token flood the door shed cheaply). Emitted as `gate:*`.
//       auth      400/401 — conflicting, missing or unknown credentials (incl. the openHold race-loss)
//       request   400/413 — the residual malformed-request kinds: invalid_json / max_tokens_required / payload_too_large
//       model     400 — unsupported_model: client asked for a model we don't serve (demand/config signal; cf. upstream:notfound)
//       premium   400 — a premium feature we don't price (inference_geo / server tools / web_search / service_tier / n>1) —
//                       carved out of `request` because the demand for unsupported features is an operator/product signal
//       funds     402 — insufficient_balance (pre-check or openHold race-loss)
//   premium.*  — the first blocking feature of each gate.premium rejection, using fixed provider-authored
//     labels only. Counts requests, not unique users or every option present; never records raw values.
//     These detail counts sum to gate.premium and share its window/reset and routine INFO level.
//   requests / served — metered traffic volume: `requests` = requests we FORWARDED upstream (post-gates);
//     `served` = those we forwarded AND billed on clean completion (with reported OR estimated usage). served ≤ requests
//     always; the gap is the forwarded requests that did NOT bill clean — upstream.* failures, relayed 4xx,
//     and the streaming-success outcomes below (servedPartial + streamAborted + the bill.refundedInFull leak).
//     Every forwarded request lands in exactly one of these, so they reconcile:
//       requests = served + servedPartial + streamAborted + bill.refundedInFull + Σ upstream.*
//     The per-window `served=N req=M` heartbeat makes "successful serving silently stopped" (served → 0 while
//     the box is still up) VISIBLE — the one drop /healthz can't.
//   servedPartial / streamAborted — the streamed-request outcomes that aren't a clean bill (so NOT in served):
//       servedPartial   a caller disconnect, deadline, metered shutdown drain, or upstream failure after
//                       evidenced usage → billed the reported/conservative partial; otherwise an INPUT-FLOOR
//                       for caller/deadline termination. ROUTINE — real, bounded billing. Emitted `stream:partial`.
//       streamAborted   a 2xx SSE that failed upstream before any usage evidence, or a shutdown drain before
//                       any usage → refunded in full. ROUTINE (nothing billable was observed) — NOT the money
//                       leak (that's bill.refundedInFull, which pages). Emitted `stream:aborted`.
//   peakStreams / peakOpenOrders — high-water marks for concurrent live streams and open payment orders, so
//     saturation toward the in-flight ceilings is visible before it bites.
//   peakOutbox / maxOutboxAgeMs — maximum queued-credit count and oldest-row age observed in the window.
//   recoveredHolds — how many stranded holds boot recoverHolds() refunded at startup (a crash/SIGKILL between
//     debit and settle leaves them; db.ts). A boot-point money-movement gauge: non-zero only in the first
//     window after an UNgraceful restart, behind the existing [boot] WARN. ROUTINE. Emitted `recovered:holds`.
//
// All aggregate, no identity. More counters extend this the same way.

import type { UpfrontRefusal, UsageEvidence } from "./cost/usage/types";
import type { PremiumFeature } from "./providers/types";

export type UpstreamKind = "throttle" | "server" | "auth" | "billing" | "timeout" | "unreachable" | "relayed4xx" | "notfound" | "other";
export type RejectKind = "buy" | "read" | "orders";
export type BillKind = "refundedInFull" | "holdExceeded";
export type GateKind = "auth" | "request" | "model" | "premium" | "funds";
export type AuthKind = "missing" | "unknown" | "conflict";
export type BalanceKind = "ok" | "unknown" | "throttled" | "error";
export type CreditKind = "enqueued" | "acked" | "alreadyApplied" | "blocked";
export type FailureKind = "streamReported" | "streamEstimated" | "streamRefunded" | "streamTimeout" | "bufferedInputFloor";
const sealedRefundReasons = ["missing_report", "invalid_report", "client_cancel", "upstream_error", "timeout", "shutdown", "gateway_reroute"] as const;
export type SealedRefundReason = typeof sealedRefundReasons[number];
export type StreamPartialCause = "client_cancel" | "deadline" | "shutdown_drain" | "upstream_error" | "upstream_timeout";
type ChargedUsage = { count: number; micros: number };
type AnthropicMetrics = {
  settled: ChargedUsage;
  upfrontRefusals: Record<UpfrontRefusal["billing"], number>;
  policyWarnings: number;
};
type FailureMetrics = {
  streamReported: ChargedUsage;
  streamEstimated: ChargedUsage;
  streamRefunded: number;
  streamTimeout: number;
  bufferedInputFloor: ChargedUsage;
};
type StreamPartialMetrics = {
  cause: Record<StreamPartialCause, number>;
  evidence: Record<UsageEvidence, ChargedUsage>;
};

const upstream = { throttle: 0, server: 0, auth: 0, billing: 0, timeout: 0, unreachable: 0, relayed4xx: 0, notfound: 0, other: 0 };
const reject = { buy: 0, read: 0, orders: 0 };
const bill = { refundedInFull: 0, holdExceeded: 0 };
const gate = { auth: 0, request: 0, model: 0, premium: 0, funds: 0 }; // metered requests shed at a pre-forward gate (NOT in requests/served)
let premium: Partial<Record<PremiumFeature, number>> = {};
const sealedUsage = { dispatched: 0, reported: { count: 0, micros: 0 } };
let sealedRefunds: Partial<Record<SealedRefundReason, number>> = {};
let sealedDuplicateTrailerPairs = 0;
const auth = { missing: 0, unknown: 0, conflict: 0 };
const balance = { ok: 0, unknown: 0, throttled: 0, error: 0 };
const credit = { enqueued: 0, acked: 0, alreadyApplied: 0, blocked: 0 };
const failure: FailureMetrics = {
  streamReported: { count: 0, micros: 0 },
  streamEstimated: { count: 0, micros: 0 },
  streamRefunded: 0,
  streamTimeout: 0,
  bufferedInputFloor: { count: 0, micros: 0 },
};
const streamPartial: StreamPartialMetrics = {
  cause: { client_cancel: 0, deadline: 0, shutdown_drain: 0, upstream_error: 0, upstream_timeout: 0 },
  evidence: {
    reported: { count: 0, micros: 0 },
    estimated: { count: 0, micros: 0 },
  },
};
const billingEvidence: Record<UsageEvidence, ChargedUsage> = {
  reported: { count: 0, micros: 0 },
  estimated: { count: 0, micros: 0 },
};
const anthropic: AnthropicMetrics = {
  settled: { count: 0, micros: 0 },
  upfrontRefusals: { billed: 0, free: 0, unclassified: 0 },
  policyWarnings: 0,
};
let requests = 0; // metered requests forwarded upstream (post-gates)
let served = 0; // of those, clean completions billed with reported or estimated usage
let servedPartial = 0; // streamed, non-clean termination → billed evidenced usage/estimate or input floor
let streamAborted = 0; // streamed 2xx failed upstream with no usage evidence, or drained before usage → refunded
let peakStreams = 0;
let peakOpenOrders = 0;
let peakOutbox = 0;
let maxOutboxAgeMs = 0;
let recoveredHolds = 0; // stranded holds boot recoverHolds() refunded (ungraceful restart) — boot-point money gauge
let windowStart = 0;

// One non-clean upstream outcome, already classified by the caller (handler.ts relayOrSanitizeUpstream / catch).
export function recordUpstream(kind: UpstreamKind): void {
  upstream[kind] += 1;
}

// One LOCAL rejection we issued (our own rate limit / capacity cap — handler.ts).
export function recordReject(kind: RejectKind): void {
  reject[kind] += 1;
}

// One money-safety anomaly on the metered path (handler.ts billActual / reconcile). The per-event ERROR log
// stays the immediate pager; this is the trend.
export function recordBill(kind: BillKind): void {
  bill[kind] += 1;
}

export function recordSealedDispatch(): void {
  sealedUsage.dispatched++;
}

// A confirmed sealed receipt contributes to both the sealed subset and the shared billing total.
export function recordSealedReported(debit: number): void {
  sealedUsage.reported.count++;
  sealedUsage.reported.micros += Math.max(0, debit);
  recordBillingEvidence("reported", debit);
}

// A sealed hold was released without a usable report. Count only after the ledger confirms the release.
export function recordSealedRefund(reason: SealedRefundReason): void {
  sealedRefunds[reason] = (sealedRefunds[reason] ?? 0) + 1;
}

// One confirmed settlement backed by a receipt repeated in two identical trailers.
export function recordSealedDuplicateTrailerPair(): void {
  sealedDuplicateTrailerPairs++;
}

// Called once after the ledger confirms settlement, with the actual hold-clamped debit. A zero-cost
// usage report/estimate remains evidence; a refund without usage does not call this function.
export function recordBillingEvidence(evidence: UsageEvidence, micros: number): void {
  billingEvidence[evidence].count += 1;
  billingEvidence[evidence].micros += Math.max(0, micros);
}

// Called once after an Anthropic ledger settlement succeeds, including zero-cost refunds. The caller
// supplies the effective hold-clamped debit; category classification happens in the usage adapter.
export function recordAnthropicSettlement(micros: number, refusal?: UpfrontRefusal): void {
  anthropic.settled.count += 1;
  anthropic.settled.micros += Math.max(0, micros);
  if (!refusal) return;
  anthropic.upfrontRefusals[refusal.billing] += 1;
  if (refusal.billing === "unclassified" || refusal.policyWarning) anthropic.policyWarnings += 1;
}

// One metered request REJECTED at a pre-forward gate (handler.ts denyApi sites). Client-caused + counter-only.
export function recordGate(kind: Exclude<GateKind, "premium">): void {
  gate[kind] += 1;
}

export function recordPremiumReject(feature: PremiumFeature): void {
  gate.premium += 1;
  premium[feature] = (premium[feature] ?? 0) + 1;
}

export function recordAuth(kind: AuthKind): void {
  auth[kind] += 1;
}

export function recordBalance(kind: BalanceKind): void {
  balance[kind] += 1;
}

export function recordCredit(kind: CreditKind, count = 1): void {
  credit[kind] += count;
}

// Detail-only classification for ambiguous accepted-request failures. Charged cases retain both frequency
// and microdollar exposure, split by reported vs estimated evidence. These are secondary dimensions and must
// never be added into the primary request reconciliation formula.
export function recordFailure(kind: FailureKind, micros = 0): void {
  if (kind === "streamRefunded" || kind === "streamTimeout") {
    failure[kind] += 1;
    return;
  }
  failure[kind].count += 1;
  failure[kind].micros += Math.max(0, micros);
}

// One metered request forwarded upstream (handler.ts, just before the upstream fetch).
export function recordRequest(): void {
  requests += 1;
}

// One clean completion with billable usage, whether reported or estimated (handler.ts, buffered + streaming).
export function recordServed(): void {
  served += 1;
}

// One non-clean stream billed from evidenced usage, a conservative visible-work estimate, or an input floor.
// Update the primary outcome and both detail marginals atomically so each detail family always reconciles to
// servedPartial. `micros` is the effective debit after the hold clamp, never the pre-clamp requested cost.
export function recordServedPartial(cause: StreamPartialCause, evidence: UsageEvidence, micros: number): void {
  servedPartial += 1;
  streamPartial.cause[cause] += 1;
  streamPartial.evidence[evidence].count += 1;
  streamPartial.evidence[evidence].micros += Math.max(0, micros);
}

// One upstream-failed stream with no usage evidence, or shutdown drain before usage, refunded in full.
export function recordStreamAborted(): void {
  streamAborted += 1;
}

// High-water observers: keep the max seen this window. Cheap; called at the moment the level changes (a new
// live stream registers; a new payment order is created — the open count only rises there).
export function observeStreams(n: number): void {
  if (n > peakStreams) peakStreams = n;
}
export function observeOpenOrders(n: number): void {
  if (n > peakOpenOrders) peakOpenOrders = n;
}
export function observeCreditOutbox(unackedCredits: number, oldestAgeMs: number): void {
  if (unackedCredits > peakOutbox) peakOutbox = unackedCredits;
  if (oldestAgeMs > maxOutboxAgeMs) maxOutboxAgeMs = oldestAgeMs;
}

// Boot-time: the count of stranded holds recoverHolds() refunded at startup (proxy.ts, once per start). Adds (not
// sets) so the boot event survives into whatever window is open; a clean restart records nothing.
export function recordRecoveredHolds(n: number): void {
  recoveredHolds += n;
}

// One window's aggregate counts + peaks, as returned by snapshot() and consumed by formatMetricsLine.
export type MetricsSnapshot = {
  upstream: { throttle: number; server: number; auth: number; billing: number; timeout: number; unreachable: number; relayed4xx: number; notfound: number; other: number };
  reject: { buy: number; read: number; orders: number };
  bill: { refundedInFull: number; holdExceeded: number };
  gate: { auth: number; request: number; model: number; premium: number; funds: number };
  premium: Partial<Record<PremiumFeature, number>>;
  sealedUsage: { dispatched: number; reported: ChargedUsage };
  sealedRefunds: Partial<Record<SealedRefundReason, number>>;
  sealedDuplicateTrailerPairs: number;
  auth: Record<AuthKind, number>;
  balance: { ok: number; unknown: number; throttled: number; error: number };
  credit: { enqueued: number; acked: number; alreadyApplied: number; blocked: number };
  failure: FailureMetrics;
  streamPartial: StreamPartialMetrics;
  billingEvidence: Record<UsageEvidence, ChargedUsage>;
  anthropic: AnthropicMetrics;
  requests: number;
  served: number;
  servedPartial: number;
  streamAborted: number;
  peakStreams: number;
  peakOpenOrders: number;
  peakOutbox: number;
  maxOutboxAgeMs: number;
  recoveredHolds: number;
  windowStart: number;
};

// Point-in-time read for the periodic / shutdown flush. Pure (no reset); returns copies so a caller can't
// mutate the live counters.
export function snapshot(): MetricsSnapshot {
  return {
    upstream: { ...upstream }, reject: { ...reject }, bill: { ...bill }, gate: { ...gate }, premium: { ...premium },
    sealedUsage: { dispatched: sealedUsage.dispatched, reported: { ...sealedUsage.reported } },
    sealedRefunds: { ...sealedRefunds },
    sealedDuplicateTrailerPairs,
    auth: { ...auth }, balance: { ...balance }, credit: { ...credit },
    failure: {
      streamReported: { ...failure.streamReported },
      streamEstimated: { ...failure.streamEstimated },
      streamRefunded: failure.streamRefunded,
      streamTimeout: failure.streamTimeout,
      bufferedInputFloor: { ...failure.bufferedInputFloor },
    },
    streamPartial: {
      cause: { ...streamPartial.cause },
      evidence: {
        reported: { ...streamPartial.evidence.reported },
        estimated: { ...streamPartial.evidence.estimated },
      },
    },
    billingEvidence: {
      reported: { ...billingEvidence.reported },
      estimated: { ...billingEvidence.estimated },
    },
    anthropic: {
      settled: { ...anthropic.settled },
      upfrontRefusals: { ...anthropic.upfrontRefusals },
      policyWarnings: anthropic.policyWarnings,
    },
    requests, served, servedPartial, streamAborted,
    peakStreams, peakOpenOrders, peakOutbox, maxOutboxAgeMs, recoveredHolds, windowStart,
  };
}

// Format a snapshot into the single [metrics] journald line + its level, or null when nothing happened (so
// the flush never spams). PURE — kept free of the logger and timers so the WARN-vs-INFO precedence is
// unit-testable. Problem signals (money anomalies + upstream errors + local
// rejects) are notable → WARN, so `journalctl -p warning` stays problem-only; the served/req heartbeat +
// peaks (and relayed user 4xx — a client error, not ours) are routine → INFO, and ride along on the WARN
// line for context when a problem IS present. bill.* sorts first — it's the money-safety signal. `nowMs`
// is injected (clock-free).
export function formatMetricsLine(m: MetricsSnapshot, nowMs: number): { level: "warn" | "info"; line: string } | null {
  const problems: string[] = [];
  if (m.bill.refundedInFull) problems.push(`bill:refunded=${m.bill.refundedInFull}`);
  if (m.bill.holdExceeded) problems.push(`bill:holdexceeded=${m.bill.holdExceeded}`);
  if (m.anthropic.policyWarnings) problems.push(`refusal:policy-warning=${m.anthropic.policyWarnings}`);
  if (m.upstream.throttle) problems.push(`upstream:throttle=${m.upstream.throttle}`);
  if (m.upstream.server) problems.push(`upstream:5xx=${m.upstream.server}`);
  if (m.upstream.auth) problems.push(`upstream:auth=${m.upstream.auth}`);
  if (m.upstream.billing) problems.push(`upstream:billing=${m.upstream.billing}`);
  if (m.upstream.timeout) problems.push(`upstream:timeout=${m.upstream.timeout}`);
  if (m.upstream.unreachable) problems.push(`upstream:unreachable=${m.upstream.unreachable}`);
  if (m.upstream.other) problems.push(`upstream:other=${m.upstream.other}`); // a rare relayed 405/409/…
  if (m.reject.buy) problems.push(`reject:buy=${m.reject.buy}`);
  if (m.reject.read) problems.push(`reject:read=${m.reject.read}`);
  if (m.reject.orders) problems.push(`reject:orders=${m.reject.orders}`);
  if (m.balance.error) problems.push(`balance:error=${m.balance.error}`);
  if (m.credit.blocked) problems.push(`credit:blocked=${m.credit.blocked}`);
  // Routine heartbeat: any window that forwarded metered traffic emits `served=N req=M`, so a drop to
  // served=0 (the box up but serving nothing) is visible in the journal, not just inferable from silence.
  const routine: string[] = [];
  if (m.sealedUsage.dispatched) routine.push(`sealed:dispatched=${m.sealedUsage.dispatched}`);
  if (m.sealedUsage.reported.count) routine.push(
    `sealed:reported=${m.sealedUsage.reported.count}`,
    `sealed:debited-microusd=${m.sealedUsage.reported.micros}`,
  );
  if (m.sealedDuplicateTrailerPairs) routine.push(`sealed-trailer:duplicate-pair=${m.sealedDuplicateTrailerPairs}`);
  for (const reason of sealedRefundReasons) {
    const count = m.sealedRefunds[reason];
    if (count) routine.push(`sealed-refund:${reason}=${count}`);
  }
  if (m.requests) routine.push(`served=${m.served}`, `req=${m.requests}`);
  // The streamed-success outcomes that aren't a clean bill, itemizing their slice of the served↔req gap. Both
  // are routine: a partial is real bounded billing, an abort is a refund — neither is an operator problem (the
  // streamed money LEAK is bill:refunded, in the problem segment above).
  if (m.servedPartial) routine.push(`stream:partial=${m.servedPartial}`);
  if (m.streamAborted) routine.push(`stream:aborted=${m.streamAborted}`);
  if (m.streamPartial.cause.client_cancel) routine.push(`partial:cause-client=${m.streamPartial.cause.client_cancel}`);
  if (m.streamPartial.cause.deadline) routine.push(`partial:cause-deadline=${m.streamPartial.cause.deadline}`);
  if (m.streamPartial.cause.shutdown_drain) routine.push(`partial:cause-drain=${m.streamPartial.cause.shutdown_drain}`);
  if (m.streamPartial.cause.upstream_error) routine.push(`partial:cause-upstream=${m.streamPartial.cause.upstream_error}`);
  if (m.streamPartial.cause.upstream_timeout) routine.push(`partial:cause-timeout=${m.streamPartial.cause.upstream_timeout}`);
  const evidence = (
    key: UsageEvidence,
    value: ChargedUsage,
  ) => {
    if (!value.count) return;
    routine.push(`partial:evidence-${key}=${value.count}`, `partial:evidence-${key}-microusd=${value.micros}`);
  };
  evidence("reported", m.streamPartial.evidence.reported);
  evidence("estimated", m.streamPartial.evidence.estimated);
  for (const key of ["reported", "estimated"] as const) {
    const value = m.billingEvidence[key];
    if (value.count) routine.push(`bill:evidence-${key}=${value.count}`, `bill:evidence-${key}-microusd=${value.micros}`);
  }
  if (m.anthropic.settled.count) routine.push(
    `anthropic:settled=${m.anthropic.settled.count}`,
    `anthropic:debited-microusd=${m.anthropic.settled.micros}`,
  );
  for (const key of ["billed", "free", "unclassified"] as const) {
    const count = m.anthropic.upfrontRefusals[key];
    if (count) routine.push(`refusal:${key}=${count}`);
  }
  // Detail-only accepted-failure telemetry. It lets us measure whether a more elaborate reconciliation
  // architecture is warranted without creating per-request state or changing the primary req identity.
  if (m.failure.streamTimeout) routine.push(`failure:stream-timeout=${m.failure.streamTimeout}`);
  if (m.failure.streamReported.count) routine.push(
    `failure:stream-reported=${m.failure.streamReported.count}`,
    `failure:stream-reported-microusd=${m.failure.streamReported.micros}`,
  );
  if (m.failure.streamEstimated.count) routine.push(
    `failure:stream-estimated=${m.failure.streamEstimated.count}`,
    `failure:stream-estimated-microusd=${m.failure.streamEstimated.micros}`,
  );
  if (m.failure.streamRefunded) routine.push(`failure:stream-refunded=${m.failure.streamRefunded}`);
  if (m.failure.bufferedInputFloor.count) routine.push(
    `failure:http-input-floor=${m.failure.bufferedInputFloor.count}`,
    `failure:http-input-floor-microusd=${m.failure.bufferedInputFloor.micros}`,
  );
  // Relayed user 4xx rides here (right after served/req), itemizing the gap — a client error, not an
  // operator-actionable problem, so it never flips the line to WARN on its own.
  if (m.upstream.relayed4xx) routine.push(`upstream:4xx=${m.upstream.relayed4xx}`);
  // Model-not-found rides here too — the client's bad model, returned as unsupported_model; not our problem.
  if (m.upstream.notfound) routine.push(`upstream:notfound=${m.upstream.notfound}`);
  // Pre-forward gate rejections (client-caused, never forwarded) — counter-only, routine; a spike (e.g. an
  // unauthenticated flood) stays visible without per-event spam.
  if (m.gate.auth) routine.push(`gate:auth=${m.gate.auth}`);
  if (m.gate.request) routine.push(`gate:request=${m.gate.request}`);
  if (m.gate.model) routine.push(`gate:model=${m.gate.model}`); // client asked for a model we don't serve
  if (m.gate.premium) routine.push(`gate:premium=${m.gate.premium}`); // demand for a premium feature we don't price
  for (const [feature, count] of Object.entries(m.premium).sort(([a], [b]) => a.localeCompare(b))) {
    if (count) routine.push(`premium:${feature}=${count}`);
  }
  if (m.gate.funds) routine.push(`gate:funds=${m.gate.funds}`);
  if (m.auth.missing) routine.push(`auth:missing=${m.auth.missing}`);
  if (m.auth.unknown) routine.push(`auth:unknown=${m.auth.unknown}`);
  if (m.auth.conflict) routine.push(`auth:conflict=${m.auth.conflict}`);
  if (m.balance.ok) routine.push(`balance:ok=${m.balance.ok}`);
  if (m.balance.unknown) routine.push(`balance:unknown=${m.balance.unknown}`);
  if (m.balance.throttled) routine.push(`balance:throttled=${m.balance.throttled}`);
  if (m.credit.enqueued) routine.push(`credit:enqueued=${m.credit.enqueued}`);
  if (m.credit.acked) routine.push(`credit:acked=${m.credit.acked}`);
  if (m.credit.alreadyApplied) routine.push(`credit:dedup=${m.credit.alreadyApplied}`);
  if (m.peakStreams) routine.push(`peak:streams=${m.peakStreams}`);
  if (m.peakOpenOrders) routine.push(`peak:orders=${m.peakOpenOrders}`);
  if (m.peakOutbox) routine.push(`peak:outbox=${m.peakOutbox}`);
  if (m.maxOutboxAgeMs) routine.push(`max:outbox-age-s=${Math.ceil(m.maxOutboxAgeMs / 1000)}`);
  // Boot-point gauge: stranded holds the last (ungraceful) restart refunded. Non-zero only in the first window
  // after a rough restart; the actionable signal is the [boot] WARN, this is the cross-restart trend.
  if (m.recoveredHolds) routine.push(`recovered:holds=${m.recoveredHolds}`);
  const mins = Math.max(1, Math.round((nowMs - m.windowStart) / 60_000));
  if (problems.length > 0) return { level: "warn", line: `${[...problems, ...routine].join(" ")} (last ${mins}m)` };
  if (routine.length > 0) return { level: "info", line: `${routine.join(" ")} (last ${mins}m)` };
  return null;
}

// Start a fresh window: zero every counter / peak and stamp the start. `nowMs` is injected (each composition root passes
// Date.now()) so this module stays clock-free and unit-testable.
export function reset(nowMs: number): void {
  upstream.throttle = upstream.server = upstream.auth = upstream.billing = upstream.timeout = upstream.unreachable = upstream.relayed4xx = upstream.notfound = upstream.other = 0;
  reject.buy = reject.read = reject.orders = 0;
  bill.refundedInFull = bill.holdExceeded = 0;
  gate.auth = gate.request = gate.model = gate.premium = gate.funds = 0;
  premium = {};
  sealedUsage.dispatched = sealedUsage.reported.count = sealedUsage.reported.micros = 0;
  sealedRefunds = {};
  sealedDuplicateTrailerPairs = 0;
  auth.missing = auth.unknown = auth.conflict = 0;
  balance.ok = balance.unknown = balance.throttled = balance.error = 0;
  credit.enqueued = credit.acked = credit.alreadyApplied = credit.blocked = 0;
  failure.streamReported.count = failure.streamReported.micros = 0;
  failure.streamEstimated.count = failure.streamEstimated.micros = 0;
  failure.streamRefunded = 0;
  failure.streamTimeout = 0;
  failure.bufferedInputFloor.count = failure.bufferedInputFloor.micros = 0;
  streamPartial.cause.client_cancel = streamPartial.cause.deadline = streamPartial.cause.shutdown_drain = streamPartial.cause.upstream_error = streamPartial.cause.upstream_timeout = 0;
  streamPartial.evidence.reported.count = streamPartial.evidence.reported.micros = 0;
  streamPartial.evidence.estimated.count = streamPartial.evidence.estimated.micros = 0;
  billingEvidence.reported.count = billingEvidence.reported.micros = 0;
  billingEvidence.estimated.count = billingEvidence.estimated.micros = 0;
  anthropic.settled.count = anthropic.settled.micros = 0;
  anthropic.upfrontRefusals.billed = anthropic.upfrontRefusals.free = anthropic.upfrontRefusals.unclassified = 0;
  anthropic.policyWarnings = 0;
  requests = 0;
  served = 0;
  servedPartial = 0;
  streamAborted = 0;
  peakStreams = 0;
  peakOpenOrders = 0;
  peakOutbox = 0;
  maxOutboxAgeMs = 0;
  recoveredHolds = 0;
  windowStart = nowMs;
}
