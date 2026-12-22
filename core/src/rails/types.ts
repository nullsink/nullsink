// Common payment instructions. Custody stays with each rail's receiver; this contract exposes no spend authority.

export type NewAddress = { address: string; orderIndex: number };
export type PaymentInstructions =
  | (NewAddress & { paymentKind: "address" })
  | (NewAddress & { paymentKind: "lightning_invoice"; paymentRef: string; expiresAt: number });

// A single-use creation capability. The worker binds its amount and authorization at reservation time.
export type LightningReservation = {
  create(): Promise<PaymentInstructions>;
  release(): void;
};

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
};

export type AddressScan = {
  transfers: Incoming[];
  // A missing cutoff still permits positive settlement, never deletion for lack of payment.
  cleanupThrough: number | null;
};

export type AddressPayRail = RailBase & {
  paymentKind: "address";
  createPayment(expectedAtomic: number): Promise<PaymentInstructions>;
  scan(orderIndices: number[]): Promise<AddressScan>;
};

export type LightningPayRail = RailBase & {
  paymentKind: "lightning_invoice";
};

export type PayRail = AddressPayRail | LightningPayRail;

// Address creation belongs to its rail; Lightning creation belongs exclusively to a reservation.
// Receiver observation and the raw invoice API stay with the worker.
export type RailView = Omit<AddressPayRail, "scan"> | LightningPayRail;
