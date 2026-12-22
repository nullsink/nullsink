import type { OrderStatus, PaymentKind } from "./contracts";

const FUNDING_FEE_PERCENT = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 6,
});

const PREFERRED_FUNDING_AMOUNTS = [10, 25, 50, 100] as const;

export function parseCreditAmount(raw: string, min: number, max: number): number | null {
  const normalized = raw.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const amount = Number(normalized);
  return Number.isFinite(amount) && amount >= min && amount <= max ? amount : null;
}

/**
 * Keep quick amounts subordinate to the native input and inside the live
 * service range. Showing fewer (or none) is more honest than inventing a
 * prominent amount from an unfamiliar future range.
 */
export function fundingAmountPresets(min: number, max: number): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max < min) return [];
  return PREFERRED_FUNDING_AMOUNTS.filter((value) => value >= min && value <= max);
}

/**
 * A cents-rounded display preview. The later cryptocurrency quote remains
 * authoritative because it rounds upward to the rail's smallest atomic unit.
 */
export function fundingPricePreview(creditUsd: number, markupMultiplier: number): [number, number, number] {
  const creditCents = Math.round(creditUsd * 100);
  const totalCents = Math.round(creditCents * markupMultiplier);
  return [creditCents / 100, (totalCents - creditCents) / 100, totalCents / 100];
}

export function formatFundingFeePercent(markupMultiplier: number): string {
  return FUNDING_FEE_PERCENT.format(markupMultiplier - 1);
}

export function canRequestReplacement(input: {
  paymentKind: PaymentKind | undefined;
  expired: boolean;
  paymentSeen: boolean;
  statusReadFailed: boolean;
  status: OrderStatus["state"] | undefined;
}): boolean {
  return input.paymentKind === "address" && input.expired && !input.paymentSeen && !input.statusReadFailed && input.status === "waiting";
}

export type PaymentBalanceOutcome = "confirmed" | "closed-with-balance" | "keep-checking";

/**
 * Decide whether an order-status + balance observation is strong enough to
 * leave the live payment screen.
 *
 * Closing an order and delivering its credit are separate durable steps. The
 * payments service can therefore return `closed` while the balance ledger is
 * still unreachable or has not applied the queued credit. In particular, a
 * missing balance for a newly generated key must never be rendered as a final
 * "no balance" result; the tab keeps polling until a balance becomes visible.
 */
export function paymentBalanceOutcome(input: {
  confirmationObserved: boolean;
  state: OrderStatus["state"];
  balance: number | null;
}): PaymentBalanceOutcome {
  if (input.confirmationObserved && input.balance !== null) return "confirmed";
  if (input.state === "closed" && input.balance !== null) return "closed-with-balance";
  return "keep-checking";
}

export function paymentAmountRelation(received: string, expected: string): "none" | "partial" | "exact" | "over" | null {
  const normalize = (value: string): { whole: string; fraction: string } | null => {
    if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
    const [rawWhole, rawFraction = ""] = value.split(".");
    return {
      whole: rawWhole!.replace(/^0+(?=\d)/, ""),
      fraction: rawFraction.replace(/0+$/, ""),
    };
  };
  const left = normalize(received);
  const right = normalize(expected);
  if (!left || !right) return null;
  if (left.whole === "0" && left.fraction === "") return "none";
  if (left.whole.length !== right.whole.length) return left.whole.length < right.whole.length ? "partial" : "over";
  if (left.whole !== right.whole) return left.whole < right.whole ? "partial" : "over";
  const width = Math.max(left.fraction.length, right.fraction.length);
  const leftFraction = left.fraction.padEnd(width, "0");
  const rightFraction = right.fraction.padEnd(width, "0");
  if (leftFraction === rightFraction) return "exact";
  return leftFraction < rightFraction ? "partial" : "over";
}
