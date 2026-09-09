// Common payment instructions. Custody stays with each rail's receiver; this contract exposes no spend authority.
import type { makeLnd } from "./lnd";

export type NewAddress = { address: string; orderIndex: number };
export type PaymentInstructions =
  | (NewAddress & { paymentKind: "address" })
  | (NewAddress & { paymentKind: "lightning_invoice"; paymentRef: string; expiresAt: number });

// A confirmed-or-confirming incoming deposit, already normalised by the rail. The rail computes finality
// (`final`) by its own rule and supplies an opaque `idempotencyKey` unique per creditable unit, so the
// settlement core stays coin-agnostic — it never sees txids, a confirmations threshold, or Monero's
// locked / double-spend flags (all folded into `final` inside the rail).
export type Incoming = {
  orderIndex: number; // the open order this pays (the rail's per-order index)
  // The applied-orders key — unique per creditable unit AND globally unique ACROSS rails (they share one
  // applied_orders table). Monero is the legacy un-prefixed "txid:minor"; every OTHER rail prefixes its name
  // ("bitcoin:txid:idx") so two rails' keys can't alias even on a coincident txid. Monero stays un-prefixed
  // safely — it's the only un-prefixed rail and the keys are high-entropy on-chain hashes; never re-prefix a
  // rail that has live in-flight deposits (the format change would miss its old marker and double-credit).
  idempotencyKey: string;
  amount: number; // atomic units of the rail's coin (PayRail.scale atomic units per whole coin)
  confirmations: number; // depth, for the /order-status progress display (0 for an instant-final rail)
  final: boolean; // rail-computed: eligible to credit now
};

type RailBase = {
  name: string;
  scale: number; // atomic units per whole coin (units.ts)
  confirmations: number;
  unit: string;
  rateUsd(): Promise<number>;
  paymentUri(address: string, amount: string): string;
  createPayment(expectedAtomic: number): Promise<PaymentInstructions>;
};

export type AddressPayRail = RailBase & {
  paymentKind: "address";
  incomingTransfers(orderIndices?: number[]): Promise<Incoming[]>;
};

export type LightningPayRail = RailBase & {
  paymentKind: "lightning_invoice";
  receiver: ReturnType<typeof makeLnd>;
};

export type PayRail = AddressPayRail | LightningPayRail;

// The HTTP layer receives creation/quote capabilities; receiver observation stays with the worker.
export type RailView = Pick<PayRail,
  "name" | "paymentKind" | "scale" | "unit" | "confirmations" | "rateUsd" | "paymentUri" | "createPayment"
>;
