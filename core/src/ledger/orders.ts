// Pending orders: the transient map from a per-order receive address — identified by the rail's integer
// index (Monero subaddress minor index / Bitcoin HD derivation index / LND invoice add_index) — to the token hash it funds, plus
// the expected coin amount and USD credit, and the address itself (the rail watches it; the buyer pays it).
//
// The ONLY place the payment↔token link lives, so it's deliberately a SEPARATE database from balances.db —
// a balances.db leak must never reveal who funded which token. While in-flight the index→hash link is
// money-critical and irreplaceable (the chain shows a payment to an address, not our token hash), so this
// DB is durable (WAL, systemd StateDirectory) and belongs in backups. Settlement removes the active order,
// then leaves only a durable delivery payload until the balance ledger gives a definite applied / already-
// applied response; that acknowledgement atomically scrubs the hash + amount and keeps the idempotency tombstone.
//
// Crediting is exactly-once via creditOnce() in db.ts, keyed by the rail's opaque idempotencyKey (Monero
// "txid:minor", Bitcoin "txid:orderIndex") — NOT a txid alone, since one tx can pay two of our addresses.
import { openSqlite } from "./sqlite";

export type PendingOrder = {
  rail: string; // the pay rail that owns this order ("monero" | "bitcoin" | …) — half of the composite PK
  order_index: number; // the rail's per-order index (Monero subaddress minor / Bitcoin HD derivation index)
  address: string; // the pay-to address for this order — shown to the buyer; the rail watches it
  hash: string;
  expected_atomic: number; // coin atomic units (PayRail.scale per whole coin) for credit_usd × MARGIN
  credit_micros: number; // USD credit for the full expected amount
  received_atomic: number; // retained for row shape; vestigial under pay-once (closes on first payment)
  created_at: number; // unix ms
  rate_usd: number; // coin/USD rate LOCKED at quote time — so settle can book gross (USD paid) from the
  // rate in force then, making the revenue book's gross figure independent of any later MARGIN change.
  seen_at: number | null; // unix ms the rail FIRST reported any inbound for this order (final or not), else
  // NULL. Durable "someone is paying this" memory: it is what spares the order from the unfunded fast-reap,
  // across process restarts. See settle.ts.
  payment_ref: string | null; // Lightning payment hash; address rails leave this NULL.
  expires_at: number | null; // Quoted pay-by deadline or LND invoice expiry, in unix ms.
};

export type NewPendingOrder = Omit<PendingOrder, "seen_at" | "payment_ref" | "expires_at"> &
  Partial<Pick<PendingOrder, "payment_ref" | "expires_at">>;

// Provisional qualification bound; measure polling at this cap before launch and lower it if needed.
export const MAX_LIGHTNING_OPEN_ORDERS = 50;

type AddressTiming = { ttlMs: number; graceMs: number; backstopMs: number };

// Payments supplies its timing policy. Opening a store for inspection must never guess legacy deadlines.
export function openOrderStore(path: string, timing?: AddressTiming) {
  // synchronous=FULL matters doubly here: this store holds the IRREPLACEABLE payment↔token link (the
  // deposit is on-chain; a lost row = a paid user we can never credit). See sqlite.ts for the shared PRAGMAs.
  const db = openSqlite(path);
  db.run(`CREATE TABLE IF NOT EXISTS pending_orders (
  rail            TEXT NOT NULL DEFAULT 'monero',
  order_index     INTEGER NOT NULL,
  address         TEXT NOT NULL,
  hash            TEXT NOT NULL,
  expected_atomic INTEGER NOT NULL,
  credit_micros   INTEGER NOT NULL,
  received_atomic INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  rate_usd        REAL NOT NULL DEFAULT 0,
  seen_at         INTEGER,
  payment_ref     TEXT,
  expires_at      INTEGER,
  unfunded_reap_at INTEGER,
  backstop_at     INTEGER,
  PRIMARY KEY (rail, order_index)
)`);

  // Older address quotes have no saved TTL. Preserve the first payments boot's settings on disk.
  const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(pending_orders)").all().map((c) => c.name));
  if (!columns.has("payment_ref")) db.run("ALTER TABLE pending_orders ADD COLUMN payment_ref TEXT");
  if (!columns.has("expires_at")) db.run("ALTER TABLE pending_orders ADD COLUMN expires_at INTEGER");
  if (!columns.has("unfunded_reap_at")) db.run("ALTER TABLE pending_orders ADD COLUMN unfunded_reap_at INTEGER");
  if (!columns.has("backstop_at")) db.run("ALTER TABLE pending_orders ADD COLUMN backstop_at INTEGER");
  function backfillAddressDeadlines(): void {
    if (!timing) throw new Error("address deadlines require payments timing");
    db.run(`UPDATE pending_orders SET
      expires_at = COALESCE(expires_at, created_at + ?),
      unfunded_reap_at = COALESCE(unfunded_reap_at, COALESCE(expires_at, created_at + ?) + ?),
      backstop_at = COALESCE(backstop_at, created_at + ?)
      WHERE rail <> 'lightning' AND (expires_at IS NULL OR unfunded_reap_at IS NULL OR backstop_at IS NULL)`,
      [timing.ttlMs, timing.ttlMs, timing.graceMs, timing.backstopMs]);
  }
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_payment_ref ON pending_orders (rail, payment_ref) WHERE payment_ref IS NOT NULL");

  // A token's hash can have an open order (the /order-status + balance-page-resume lookup path). One
  // hash → at most a few in-flight orders, but the table is keyed by order_index, so index the hash for
  // that reverse lookup. Cheap on a table bounded by MAX_OPEN_ORDERS.
  db.run(`CREATE INDEX IF NOT EXISTS idx_pending_hash ON pending_orders (hash)`);

  // --- The payment→ledger credit crossing + the sales book are PAYMENTS TRUST DOMAIN state, so they live
  //     here in pending.db and never in the ledger trust domain's balances.db. ---

  // credit_outbox: the durable, exactly-once credit hand-off. settle() writes a row here in the SAME
  // transaction that closes the order; the sender (credit-sender.ts) drains unacked rows into the balance
  // ledger's creditOnce over the owner-only unix socket. Keyed by the rail's opaque
  // idempotency_key — the very key creditOnce dedupes on — so a redelivery is a no-op at the receiver. acked_at
  // stays NULL until the credit lands; acknowledgement atomically replaces hash/micros with an opaque tombstone.
  // The partial index keeps the sender's "what's unsent" scan O(unacked).
  db.run(`CREATE TABLE IF NOT EXISTS credit_outbox (
  idempotency_key TEXT PRIMARY KEY,
  hash            TEXT NOT NULL,
  micros          INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  acked_at        INTEGER
)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_outbox_unacked ON credit_outbox (created_at) WHERE acked_at IS NULL`);

  // revenue: append-only sales book. One row per credited payment: WHEN, the
  // coin (`asset` + `scale` = atomic-units-per-whole) and how much of it landed (`asset_atomic`), and the USD
  // credit issued. Holds NO token hash / address / identity — a "$X sale at time T", not a request log. It
  // lives here rather than in balances.db so coin amounts, locked rates, and txid-derived keys stay out of
  // the proxy trust domain; settle() writes it in the outbox transaction (booked iff a credit is enqueued).
  db.run(`CREATE TABLE IF NOT EXISTS revenue (
  id           INTEGER PRIMARY KEY,
  at           INTEGER NOT NULL,
  asset        TEXT NOT NULL DEFAULT 'monero',
  asset_atomic INTEGER NOT NULL,
  scale        INTEGER NOT NULL DEFAULT 1000000000000,
  usd_micros   INTEGER NOT NULL,
  gross_micros INTEGER NOT NULL DEFAULT 0
)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_revenue_at ON revenue (at)`);

  // Atomic slot-claiming insert: the row lands ONLY if the open-order count is still under `maxOpen`,
  // evaluated inside the same statement. WAL serializes writers, so two concurrent claims run one-at-a-
  // time and the second sees the first's committed row in its COUNT — closing the openCount()→addOrder
  // TOCTOU a bare check-then-insert leaves open across the rate/wallet awaits. The COUNT spans ALL rails:
  // MAX_OPEN_ORDERS is a deliberately GLOBAL cap (a shared DoS bound), not per-rail.
  const tryInsertStmt = db.query(
    "INSERT INTO pending_orders (rail, order_index, address, hash, expected_atomic, credit_micros, received_atomic, created_at, rate_usd, payment_ref, expires_at, unfunded_reap_at, backstop_at) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM pending_orders) < ? " +
      "AND (? <> 'lightning' OR (SELECT COUNT(*) FROM pending_orders WHERE rail = 'lightning') < ?)",
  );
  const openStmt = db.query<PendingOrder, []>("SELECT * FROM pending_orders");
  const openByRailStmt = db.query<PendingOrder, [string]>("SELECT * FROM pending_orders WHERE rail = ?");
  // Unscoped fallback: prefer an order that has money on it. A hash can have several open orders at once
  // (a buyer tops up a $2 order with a second $10 one), so `(seen_at IS NOT NULL) DESC` surfaces the SEEN
  // one ahead of a newer EMPTY one — otherwise a client that can't scope (an old cached bundle mid-deploy,
  // a curl user) polls "newest wins" and is told "not seen yet" over a confirming payment, and may pay
  // twice. created_at DESC only tie-breaks within the same seen/unseen class.
  const byHashStmt = db.query<PendingOrder, [string]>(
    "SELECT * FROM pending_orders WHERE hash = ? ORDER BY (seen_at IS NOT NULL) DESC, created_at DESC LIMIT 1",
  );
  const byHashAddrStmt = db.query<PendingOrder, [string, string]>(
    "SELECT * FROM pending_orders WHERE hash = ? AND address = ? LIMIT 1",
  );
  const byHashRefStmt = db.query<PendingOrder, [string, string]>(
    "SELECT * FROM pending_orders WHERE rail = 'lightning' AND hash = ? AND payment_ref = ? LIMIT 1",
  );
  const countStmt = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM pending_orders");
  // After a long resync a first sighting can arrive beyond the original cleanup window.
  // Allow one original backstop interval to confirm. The write-once predicate bounds retention.
  const markSeenStmt = db.query(`UPDATE pending_orders SET seen_at = ?,
    backstop_at = CASE WHEN rail = 'monero' AND ? > unfunded_reap_at
      THEN ? + (backstop_at - created_at) ELSE backstop_at END
    WHERE rail = ? AND order_index = ? AND seen_at IS NULL`,
  );
  const deleteStmt = db.query("DELETE FROM pending_orders WHERE rail = ? AND order_index = ?");
  // An address with a saved quote must finish its original grace period, even if the new
  // backstop is shorter. Legacy rows without deadlines use age limits until migrated.
  const reapStmt = db.query(`DELETE FROM pending_orders WHERE rail = ? AND rail <> 'lightning' AND (
    (unfunded_reap_at < ? AND (seen_at IS NULL OR backstop_at < ?)) OR
    (unfunded_reap_at IS NULL AND (expires_at IS NULL OR expires_at < ?)
      AND (created_at < ? OR (seen_at IS NULL AND created_at < ?)))
  )`);
  const enqueueCreditStmt = db.query(
    "INSERT OR IGNORE INTO credit_outbox (idempotency_key, hash, micros, created_at) VALUES (?, ?, ?, ?)",
  );
  const listUnackedCreditsStmt = db.query<{ idempotency_key: string; hash: string; micros: number }, []>(
    "SELECT idempotency_key, hash, micros FROM credit_outbox WHERE acked_at IS NULL ORDER BY created_at ASC",
  );
  const countUnackedCreditsStmt = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM credit_outbox WHERE acked_at IS NULL",
  );
  const ackCreditStmt = db.query(
    "UPDATE credit_outbox SET acked_at = ?, hash = '', micros = 0 WHERE idempotency_key = ?",
  );
  // One-time rolling-upgrade bridge. Releases before delivered-link scrubbing left acknowledged payloads in
  // place. Re-arm only those payload-bearing rows so the receiver can verify each idempotency key again before
  // we scrub it. creditOnce makes an already-applied delivery a no-op. Tombstones (hash='', micros=0) must never
  // be re-armed: they deliberately no longer contain a deliverable credit and would wedge the FIFO sender.
  const rearmLegacyAckedCreditsStmt = db.query(
    "UPDATE credit_outbox SET acked_at = NULL WHERE acked_at IS NOT NULL AND hash <> ''",
  );
  // Served by the partial index (created_at WHERE acked_at IS NULL), so it stays O(1)-ish as the book grows.
  const oldestUnackedStmt = db.query<{ at: number }, []>(
    "SELECT created_at AS at FROM credit_outbox WHERE acked_at IS NULL ORDER BY created_at ASC LIMIT 1",
  );
  const recordRevenueStmt = db.query(
    "INSERT INTO revenue (at, asset, asset_atomic, scale, usd_micros, gross_micros) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const listRevenueStmt = db.query<{ at: number; asset: string; asset_atomic: number; scale: number; usd_micros: number; gross_micros: number }, [number, number]>(
    "SELECT at, asset, asset_atomic, scale, usd_micros, gross_micros FROM revenue WHERE at >= ? AND at < ? ORDER BY at ASC",
  );

  // Atomically claim an open-order slot and record the order, ONLY if fewer than `maxOpen` are currently
  // open. Returns true if stored, false if the ceiling was already reached (caller rejects with
  // busy_try_later). The authoritative, race-free cap gate; the handler's cheap openCount() pre-check
  // only sheds the bulk before the wallet round-trip.
  // `seen_at` is absent from the input by construction: a brand-new order has never been seen paying. It
  // back-fills NULL and only settle()'s markSeen ever sets it.
  function tryAddOrder(o: NewPendingOrder, maxOpen: number): boolean {
    if (o.rail === "lightning" &&
      (typeof o.payment_ref !== "string" || !/^[0-9a-f]{64}$/.test(o.payment_ref) ||
        !Number.isSafeInteger(o.expires_at) || (o.expires_at ?? 0) <= 0))
      throw new Error("invalid Lightning order metadata");
    // Keep at least one slot available for the address rails, even with a small global ceiling.
    const lightningCap = Math.min(MAX_LIGHTNING_OPEN_ORDERS, maxOpen - 1);
    const policy = o.rail === "lightning" ? undefined : timing;
    const expiresAt = o.expires_at ?? (policy ? o.created_at + policy.ttlMs : null);
    return (
      tryInsertStmt.run(o.rail, o.order_index, o.address, o.hash, o.expected_atomic, o.credit_micros, o.received_atomic, o.created_at, o.rate_usd,
        o.payment_ref ?? null, expiresAt, policy ? expiresAt! + policy.graceMs : null,
        policy ? o.created_at + policy.backstopMs : null, maxOpen, o.rail, lightningCap)
        .changes > 0
    );
  }

  // Every in-flight order, optionally scoped to one rail. Settled orders are deleted (pay-once), so all
  // present rows are still awaiting payment. The concurrent poller calls openOrders(rail) so a rail only
  // ever sees — and settles/reaps — its own orders; an un-scoped call returns every rail's orders.
  function openOrders(rail?: string): PendingOrder[] {
    return rail === undefined ? openStmt.all() : openByRailStmt.all(rail);
  }

  function openCount(): number {
    return countStmt.get()?.n ?? 0;
  }

  // The best single still-open order for a token hash, or null. Powers /order-status's UNSCOPED fallback,
  // for a client that can't name the order (an old cached bundle, a curl user). "Best" = seen-before-unseen
  // then newest (see byHashStmt), so a paid order is never shadowed by an empty newer sibling. Read-only and
  // privacy-safe: the hash already crossed the wire to /buy, and the row is dropped at settle, so a
  // closed/never-existed order is indistinguishable (returns null).
  function latestOpenOrderByHash(hash: string): PendingOrder | null {
    return byHashStmt.get(hash) ?? null;
  }

  // The still-open order a client is TRACKING, scoped to the exact (hash, pay_to address) /buy returned, or
  // null. A hash may have several open orders at once; the address disambiguates the one-to-many so a status
  // read reflects the order the payer is actually looking at, never a newer empty sibling. Same privacy
  // property as above: a non-matching address is indistinguishable from a closed/never-existed order.
  function openOrderByHashAddress(hash: string, address: string): PendingOrder | null {
    return byHashAddrStmt.get(hash, address) ?? null;
  }

  // Invoice recovery uses the short payment hash, scoped to BOTH its key hash and Lightning rail.
  function openOrderByHashPaymentRef(hash: string, paymentRef: string): PendingOrder | null {
    return byHashRefStmt.get(hash, paymentRef) ?? null;
  }

  // Drop an order's row — on its first confirmed payment (pay-once) or a reap. Also drops the index→hash
  // link. Composite-keyed: deletes ONLY (rail, orderIndex), never the other rail's row at the same index.
  // `rail` defaults to 'monero' so legacy single-rail callers stay correct without
  // passing it; settle passes the real rail explicitly. Returns whether a row was deleted.
  function removeOrder(orderIndex: number, rail: string = "monero"): boolean {
    return deleteStmt.run(rail, orderIndex).changes > 0;
  }

  // Record the FIRST sighting of any inbound for this order — the durable half of settle()'s reap guard.
  // `seen_at IS NULL` in the WHERE makes it write-once: later ticks re-observing the same deposit are no-ops,
  // so a slowly-confirming payment doesn't rewrite the row every 30s. A missing/closed order matches nothing.
  // Returns true iff this call was the sighting that stuck.
  function markSeen(orderIndex: number, rail: string, atMs: number): boolean {
    return markSeenStmt.run(atMs, atMs, atMs, rail, orderIndex).changes > 0;
  }

  function reapExpired(rail: string, now: number, backstopMs: number, unfundedReapMs?: number): void {
    reapStmt.run(rail, now, now, now, now - backstopMs, unfundedReapMs == null ? null : now - unfundedReapMs);
  }

  // --- credit_outbox + revenue accessors (see the table definitions above). ---

  // Enqueue a credit for delivery to the balance ledger. INSERT OR IGNORE keyed on idempotency_key: a repeat
  // (a re-scan of the same deposit, or a settle re-run) is a no-op and — crucially — never THROWS, so it can't
  // roll back the enclosing settle transaction and wedge the order open. Returns true iff a NEW row was
  // enqueued, so the caller books revenue only then ("booked iff a credit is requested").
  function enqueueCredit(key: string, hash: string, micros: number, atMs: number): boolean {
    return enqueueCreditStmt.run(key, hash, micros, atMs).changes > 0;
  }

  // Unacked outbox rows, oldest first — the sender's work list (each drained into creditOnce, then acked + scrubbed).
  function listUnackedCredits(): { idempotency_key: string; hash: string; micros: number }[] {
    return listUnackedCreditsStmt.all();
  }

  function unackedCreditCount(): number {
    return countUnackedCreditsStmt.get()?.n ?? 0;
  }

  // Mark a credit definitely delivered (the receiver returned applied / already_applied) and atomically scrub
  // the token hash + amount. Keep the opaque key and timestamps as an idempotency/audit tombstone. Idempotent;
  // a re-ack is harmless and never restores the payload.
  function ackCredit(key: string, atMs: number): void {
    ackCreditStmt.run(atMs, key);
  }

  // Re-deliver acknowledged rows written by releases that predate ack-time scrubbing. This is intentionally
  // called at payments-service startup before the first drain. It is safe across a rolling deploy and safe to
  // repeat: once a row receives a definite ledger response, ackCredit scrubs it and this predicate no longer
  // matches. Returns the number queued for verified migration.
  function rearmLegacyAckedCredits(): number {
    return rearmLegacyAckedCreditsStmt.run().changes;
  }

  // created_at of the OLDEST undelivered credit, or null when the outbox is drained. The health signal for the
  // crossing: two /healthz probes can't see a wedged credit socket or a stalled sender, but credits piling up
  // here can — the payments root alerts on this age.
  function oldestUnackedCreditAt(): number | null {
    return oldestUnackedStmt.get()?.at ?? null;
  }

  // Book a sale (see the revenue table). settle() calls this inside the same transaction as the outbox enqueue.
  function recordRevenue(atMs: number, asset: string, assetAtomic: number, scale: number, usdMicros: number, grossMicros: number): void {
    recordRevenueStmt.run(atMs, asset, assetAtomic, scale, usdMicros, grossMicros);
  }

  // Sales rows in [fromMs, toMs) (default: everything). Used by tests and invariants.
  function listRevenue(fromMs = 0, toMs = Number.MAX_SAFE_INTEGER): { at: number; asset: string; asset_atomic: number; scale: number; usd_micros: number; gross_micros: number }[] {
    return listRevenueStmt.all(fromMs, toMs);
  }

  // The settle path, as ONE atomic pending.db transaction: enqueue the credit (INSERT OR IGNORE — idempotent
  // per key, never throws so it can't roll the txn back), book revenue IFF the enqueue was NEW ("booked iff a
  // credit is requested" — mirrors the old creditOnce guard, so a re-processed key can't double-count), and
  // close the order. The whole money-critical step is a single write on ONE database — the two-DB credit→remove
  // window the old zombie handling guarded against is gone. removeOrder runs unconditionally (pay-once close;
  // also cleans up a would-be zombie). Synchronous, so settle keeps its no-await invariant.
  function commitSettlement(
    key: string,
    hash: string,
    micros: number,
    atMs: number,
    revenue: { asset: string; assetAtomic: number; scale: number; grossMicros: number },
    orderIndex: number,
    rail: string,
  ): boolean {
    const apply = db.transaction(() => {
      const fresh = enqueueCreditStmt.run(key, hash, micros, atMs).changes > 0;
      if (fresh) recordRevenueStmt.run(atMs, revenue.asset, revenue.assetAtomic, revenue.scale, micros, revenue.grossMicros);
      deleteStmt.run(rail, orderIndex);
      return fresh;
    });
    return apply();
  }

  return {
    db, backfillAddressDeadlines, tryAddOrder, openOrders, openCount, latestOpenOrderByHash, openOrderByHashAddress, openOrderByHashPaymentRef, removeOrder, reapExpired, markSeen,
    enqueueCredit, listUnackedCredits, unackedCreditCount, ackCredit, rearmLegacyAckedCredits, oldestUnackedCreditAt,
    recordRevenue, listRevenue, commitSettlement,
  };
}

export type OrdersStore = ReturnType<typeof openOrderStore>;

// Production has a distinct payments state root. Local tests/dev set PENDING_DB_PATH explicitly.
export const PENDING_DB_PATH =
  process.env.PENDING_DB_PATH ?? "/var/lib/nullsink-payments/pending.db";
