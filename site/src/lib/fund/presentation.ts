import type { ApiFailure, OrderStatus, PaymentKind } from "./contracts";
import { paymentAmountRelation } from "./state";

export function paymentAmountDisplay(amount: string, unit: string, kind?: PaymentKind): { amount: string; unit: string } {
  if (kind !== "lightning_invoice" || unit !== "BTC") return { amount, unit };
  // Shift the validated BTC decimal by eight places without rounding or float math.
  const [whole, fraction = ""] = amount.split(".");
  const sats = `${whole}${fraction.padEnd(8, "0").slice(0, 8)}`.replace(/^0+(?=\d)/, "");
  const subSat = fraction.slice(8).replace(/0+$/, "");
  return { amount: subSat ? `${sats}.${subSat}` : sats, unit: "sats" };
}

const DEFINITIVE_QUOTE_FAILURES = new Set([
  "rate_unavailable",
  "busy_try_later",
  "wallet_unavailable",
  "unknown_rail",
  "invalid_amount",
  "rail_unavailable",
]);

export function asFailure(error: unknown): ApiFailure {
  if (error && typeof error === "object" && "kind" in error && "code" in error) return error as ApiFailure;
  return { kind: "network", status: 0, code: "network" };
}

export function serviceFailureMessage(error: ApiFailure): string {
  if (error.code === "timeout") return "nullsink did not respond in time. Nothing was automatically retried.";
  if (error.kind === "network") return "Couldn’t reach nullsink. Check your connection and try again.";
  if (error.kind === "rate_limited") return "The service is busy. Wait a moment and try again.";
  if (error.kind === "invalid_response") return "The service returned an invalid response. Reload this page before trying again. Nothing was submitted again.";
  return "The service is temporarily unavailable. Try again shortly.";
}

export function ambiguousQuoteMessage(error: ApiFailure): string {
  const lead = error.code === "timeout"
    ? "The quote request timed out."
    : error.kind === "invalid_response"
      ? "The quote response could not be verified."
      : "The connection ended before the quote response arrived.";
  return `${lead} The service may have created an order, but this tab did not receive its payment instructions. Nothing was automatically retried. Keep your API key and check the payment status before deciding what to do.`;
}

export function quoteOutcomeIsAmbiguous(error: ApiFailure): boolean {
  if (error.kind === "network" || error.kind === "invalid_response") return true;
  if (error.kind === "rate_limited") return false;
  return !DEFINITIVE_QUOTE_FAILURES.has(error.code);
}

export function quoteFailureMessage(error: ApiFailure): string {
  switch (error.code) {
    case "rate_unavailable": return "A live price is unavailable. No payment instructions were created; try again shortly.";
    case "busy_try_later": return "The payment service is busy. No payment instructions were created; try again shortly.";
    case "wallet_unavailable": return "The payment wallet is unavailable. No payment instructions were created; try again shortly.";
    case "rail_unavailable": return "That payment method is temporarily unavailable. No payment instructions were created. Choose another available method or try again later.";
    case "unknown_rail": return "That payment method is no longer active. Available methods refresh automatically. Edit your funding details to choose another method.";
    case "invalid_amount": return "That amount is outside the payment service’s current limits.";
    default: return serviceFailureMessage(error);
  }
}

export function statusFailureMessage(error: ApiFailure): string {
  const lead = error.code === "timeout"
    ? "Payment status did not respond in time."
    : error.kind === "network"
      ? "Payment status could not be reached."
      : error.kind === "rate_limited"
        ? "Payment status is temporarily busy."
        : error.kind === "invalid_response"
          ? "Payment status returned an invalid response."
          : "Payment status is temporarily unavailable.";
  const wait = error.retryAfterSec ? ` Wait at least ${error.retryAfterSec} seconds.` : "";
  return `${lead} This order was recorded before its payment instructions were shown; the outage does not cancel it. If you already paid, keep this key and check again after service recovery. Do not send another payment.${wait}`;
}

export function recoveryStatusFailureMessage(error: ApiFailure): string {
  const wait = error.retryAfterSec ? ` Wait at least ${error.retryAfterSec} seconds.` : "";
  const lead = error.code === "timeout" ? "Open-payment status did not respond in time." : "Open-payment status is temporarily unavailable.";
  return `${lead} The balance above was checked independently. This does not prove that no payment is open; keep the key and do not resend based on this result.${wait}`;
}

export function balanceFailureMessage(error: ApiFailure, state: OrderStatus["state"]): string {
  const reason = error.kind === "network"
    ? "The balance service could not be reached."
    : error.kind === "rate_limited"
      ? "The balance service is temporarily busy."
      : error.kind === "invalid_response"
        ? "The balance service returned an invalid response."
        : "The balance service is temporarily unavailable.";
  if (state === "finalizing") {
    return `Payment confirmed. Balance verification is temporarily unavailable. ${reason} Credit may already be applied or still completing; this failed check cannot cancel it. Keep this key and check again shortly—do not send another payment.`;
  }
  return `This order is closed, but the balance cannot be verified right now. ${reason} A failed balance check does not remove credit, but this screen cannot yet confirm that it landed. Keep this key and retry shortly—do not send another payment.`;
}

export function formatTimeLeft(milliseconds: number): string {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function recoveryStatusDetail(status: OrderStatus, expired: boolean | null): string {
  if (status.state === "closed") {
    return "No open payment details remain. The balance above is current, but it is not a receipt for a specific top-up.";
  }
  if (status.payment_kind === "lightning_invoice") {
    if (status.state === "waiting") {
      return expired
        ? "The previous Lightning invoice has expired and cannot be restored here. Its final status is still being checked. Keep this key and do not send another payment."
        : "The previous Lightning invoice cannot be restored here. No payment is detected yet. Keep this key and check again; do not request another invoice.";
    }
    return "A Lightning payment is in progress. The original invoice cannot be restored here. Keep this key and wait for the available balance; do not resend.";
  }
  if (status.state === "waiting") {
    if (expired && status.payment_kind === "address") return "No payment is detected. The previous payment instructions cannot be restored. If you did not pay, use the button below to return to funding. If you already paid, keep your key and do not send another payment.";
    return "No payment is detected. The previous payment instructions cannot be restored here. Keep this key and check again; do not request another quote based on this status.";
  }
  return "The original payment instructions cannot be restored here. Payment was detected; do not resend.";
}

export function statusDetail(status: OrderStatus): string {
  if (status.state === "closed") return "The order is no longer open and status no longer exposes payment details. Do not resend.";
  if (status.payment_kind === "lightning_invoice") {
    return status.state === "detected"
      ? "A Lightning payment is in progress. Keep this key while payment and available credit are checked. Do not resend."
      : "Keep this key while payment status and available credit are checked. If you already started paying, do not resend.";
  }
  if (status.received && status.expected && status.unit) {
    const amountState = paymentAmountRelation(status.received, status.expected);
    if (amountState && amountState !== "none") {
      const relation = amountState === "partial"
        ? "less than the quoted amount"
        : amountState === "over"
          ? "more than the quoted amount"
          : "the exact quoted amount";
      return `${status.received} ${status.unit} detected (${relation}; expected ${status.expected} ${status.unit}). Credit is determined by the service. Do not resend.`;
    }
  }
  return "Checking payment progress. Keep this page open to follow its status. If you already paid, do not send another payment.";
}
