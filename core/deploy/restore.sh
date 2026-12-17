#!/usr/bin/env bash
# Restore the billing DBs from a backup.sh artifact. DEFAULT is a SAFE DRY-RUN: decrypt + extract to a temp
# dir and run PRAGMA integrity_check on each DB, touching NOTHING live. Pass --apply to actually replace the
# live DBs (stops all three services, installs the files service-owned, re-arms the credit outbox, restarts). A
# dry-run is also how you TEST a backup is restorable without risking production.
#
# Decryption (.tar.age artifacts) needs your age IDENTITY (private key), which is kept OFFLINE, NOT on the
# box. So verify on your secure machine (dry-run there), and for a real --apply provide the key transiently
# via BACKUP_AGE_IDENTITY. A plain .tar artifact needs no key.
#
# Usage:
#   restore.sh <artifact>            # dry-run: verify integrity, report, change nothing
#   restore.sh --apply <artifact>    # DESTRUCTIVE: replace the live DBs (stops/starts all three services)
# Env: BALANCES_DB_PATH, PENDING_DB_PATH, DB_DIR (legacy shared-directory fallback), per-DB USER/GROUP,
# LEDGER_UNIT, PROXY_UNIT, PAYMENTS_UNIT, BACKUP_AGE_IDENTITY (age key file, for .tar.age artifacts).
set -euo pipefail

apply=0
if [ "${1:-}" = "--apply" ]; then apply=1; shift; fi
artifact="${1:-}"
if [ -z "$artifact" ] || [ ! -f "$artifact" ]; then
  echo "usage: restore.sh [--apply] <artifact>   (default is a safe dry-run)" >&2
  exit 1
fi

DB_DIR="${DB_DIR:-}"
BALANCES_DB_PATH="${BALANCES_DB_PATH:-${DB_DIR:+$DB_DIR/balances.db}}"
PENDING_DB_PATH="${PENDING_DB_PATH:-${DB_DIR:+$DB_DIR/pending.db}}"
BALANCES_DB_PATH="${BALANCES_DB_PATH:-/var/lib/nullsink-ledger/balances.db}"
PENDING_DB_PATH="${PENDING_DB_PATH:-/var/lib/nullsink-payments/pending.db}"
SVC_USER="${SVC_USER:-}"
SVC_GROUP="${SVC_GROUP:-}"
BALANCES_DB_USER="${BALANCES_DB_USER:-${SVC_USER:-nullsink-ledger}}"
PENDING_DB_USER="${PENDING_DB_USER:-${SVC_USER:-nullsink-payments}}"
BALANCES_DB_GROUP="${BALANCES_DB_GROUP:-${SVC_GROUP:-nullsink-ledger-read}}"
PENDING_DB_GROUP="${PENDING_DB_GROUP:-${SVC_GROUP:-nullsink-payments-read}}"
PROXY_UNIT="${PROXY_UNIT:-nullsink-proxy}"
LEDGER_UNIT="${LEDGER_UNIT:-nullsink-ledger}"
PAYMENTS_UNIT="${PAYMENTS_UNIT:-nullsink-payments}"
RESTORE_MAX_MEMBER_BYTES="${RESTORE_MAX_MEMBER_BYTES:-8589934592}" # 8 GiB/member; real billing DBs are far smaller
[[ "$RESTORE_MAX_MEMBER_BYTES" =~ ^[0-9]+$ ]] && [ "$RESTORE_MAX_MEMBER_BYTES" -gt 0 ] || {
  echo "RESTORE_MAX_MEMBER_BYTES must be a positive integer" >&2
  exit 1
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Decrypt an age artifact, else copy the plain tar in.
tarball="$work/backup.tar"
case "$artifact" in
  *.age)
    [ -n "${BACKUP_AGE_IDENTITY:-}" ] || { echo "artifact is age-encrypted — set BACKUP_AGE_IDENTITY to your (offline) key file" >&2; exit 1; }
    command -v age >/dev/null || { echo "'age' is not installed (apt-get install age)" >&2; exit 1; }
    age -d -i "$BACKUP_AGE_IDENTITY" -o "$tarball" "$artifact" ;;
  *)
    cp "$artifact" "$tarball" ;;
esac

# Treat a backup as untrusted input until its archive shape is proven. backup.sh emits only these three flat
# regular files. Exact-name allowlisting rejects absolute paths and traversal; counts reject duplicate entries
# whose extraction order could otherwise make the file we inspect differ from the file an operator expects.
members="$(tar -tf "$tarball" 2>/dev/null)" || { echo "could not list backup archive — wrong/corrupt file?" >&2; exit 1; }
[ -n "$members" ] || { echo "backup archive is empty" >&2; exit 1; }
seen_balances=0
seen_pending=0
seen_labels=0
while IFS= read -r member; do
  case "$member" in
    balances.db) seen_balances=$((seen_balances + 1)); [ "$seen_balances" -eq 1 ] || { echo "duplicate archive member: $member" >&2; exit 1; } ;;
    pending.db) seen_pending=$((seen_pending + 1)); [ "$seen_pending" -eq 1 ] || { echo "duplicate archive member: $member" >&2; exit 1; } ;;
    bitcoin-wallet-labels.json) seen_labels=$((seen_labels + 1)); [ "$seen_labels" -eq 1 ] || { echo "duplicate archive member: $member" >&2; exit 1; } ;;
    *) echo "unexpected archive member: $member" >&2; exit 1 ;;
  esac
done <<< "$members"
[ "$seen_balances" -eq 1 ] || { echo "no balances.db inside the artifact — wrong/corrupt file?" >&2; exit 1; }

# GNU tar and bsdtar render different owner columns, but expected member names contain no spaces and are the
# final field in both formats. Regular-file type is the first character; size is field 3 (GNU) or 5 (BSD).
verbose_members="$(tar -tvf "$tarball" 2>/dev/null)" || { echo "could not inspect backup archive" >&2; exit 1; }
verbose_count=0
while IFS= read -r verbose_member; do
  verbose_count=$((verbose_count + 1))
  type="${verbose_member:0:1}"
  [ "$type" = - ] || { echo "backup archive contains a non-regular member" >&2; exit 1; }
  size="$(awk '{ if ($2 ~ /^[0-9]+$/ && $5 ~ /^[0-9]+$/) print $5; else if ($3 ~ /^[0-9]+$/) print $3; }' <<< "$verbose_member")"
  [[ "$size" =~ ^[0-9]+$ ]] || { echo "could not determine archive member size" >&2; exit 1; }
  [ "$size" -le "$RESTORE_MAX_MEMBER_BYTES" ] || {
    echo "backup archive member exceeds RESTORE_MAX_MEMBER_BYTES ($size > $RESTORE_MAX_MEMBER_BYTES)" >&2
    exit 1
  }
done <<< "$verbose_members"
[ "$verbose_count" -eq $((seen_balances + seen_pending + seen_labels)) ] || {
  echo "backup archive member listing is inconsistent" >&2
  exit 1
}

tar -C "$work" -xf "$tarball"
[ -f "$work/balances.db" ] && [ ! -L "$work/balances.db" ] || { echo "archive did not extract a regular balances.db" >&2; exit 1; }
for extracted in "$work/pending.db" "$work/bitcoin-wallet-labels.json"; do
  [ ! -e "$extracted" ] || { [ -f "$extracted" ] && [ ! -L "$extracted" ]; } || {
    echo "archive did not extract a regular $(basename "$extracted")" >&2
    exit 1
  }
done

# Verify each extracted DB before trusting it (a backup that won't open is no backup). The `|| true` is
# load-bearing: on a not-a-database / truncated / bad-header file, sqlite3 EXITS non-zero (SQLITE_NOTADB=26),
# and under `set -euo pipefail` that exit propagates through the pipe and kills the script AT the assignment —
# before the diagnostic below can print. The operator would see a bare `exit 26` on exactly the corrupt
# artifact this check exists to catch. Swallow sqlite3's exit; judge the artifact by its OUTPUT instead.
for db in "$work/balances.db" "$work/pending.db"; do
  [ -f "$db" ] || continue
  res="$(sqlite3 "$db" 'PRAGMA integrity_check;' 2>&1 | head -1 || true)"
  if [ "$res" = "ok" ]; then echo "integrity OK: $(basename "$db")"
  else echo "integrity FAILED: $(basename "$db"): ${res:-sqlite3 could not open it (not a database?)}" >&2; exit 1; fi
done

# Validate the cross-database money invariant, not just each SQLite file in isolation. A delivered tombstone
# has intentionally forgotten its hash + amount, so unlike a legacy acknowledged payload it CANNOT be re-armed
# to repair an older/mismatched balances.db. Every tombstone in the artifact must therefore have the matching
# applied_orders marker in the SAME artifact. Refuse poison/half-scrubbed rows too: an unacked tombstone would
# head-of-line block every real credit behind it.
if [ -f "$work/pending.db" ]; then
  artifact_has_outbox="$(sqlite3 "$work/pending.db" \
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='credit_outbox';")"
  if [ "$artifact_has_outbox" = 1 ]; then
    invalid_rows="$(sqlite3 "$work/pending.db" \
      "SELECT COUNT(*) FROM credit_outbox
        WHERE (acked_at IS NULL AND (hash = '' OR micros < 0))
           OR (acked_at IS NOT NULL AND ((hash = '' AND micros <> 0) OR (hash <> '' AND micros < 0))); ")"
    [ "$invalid_rows" = 0 ] || {
      echo "billing invariant FAILED: pending.db has $invalid_rows poison or partially scrubbed credit-outbox row(s)" >&2
      exit 1
    }

    tombstones="$(sqlite3 "$work/pending.db" \
      "SELECT COUNT(*) FROM credit_outbox WHERE acked_at IS NOT NULL AND hash = '' AND micros = 0;")"
    if [ "$tombstones" -gt 0 ]; then
      artifact_has_applied="$(sqlite3 "$work/balances.db" \
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='applied_orders';")"
      [ "$artifact_has_applied" = 1 ] || {
        echo "billing invariant FAILED: pending.db has scrubbed delivery tombstones but balances.db has no applied_orders table" >&2
        exit 1
      }
      missing_markers="$(sqlite3 "$work/pending.db" \
        "ATTACH '$work/balances.db' AS bal;
         SELECT COUNT(*) FROM credit_outbox AS outbox
          WHERE outbox.acked_at IS NOT NULL AND outbox.hash = '' AND outbox.micros = 0
            AND NOT EXISTS (SELECT 1 FROM bal.applied_orders AS applied
                             WHERE applied.order_id = outbox.idempotency_key);")"
      [ "$missing_markers" = 0 ] || {
        echo "billing invariant FAILED: $missing_markers scrubbed credit tombstone(s) have no matching ledger marker — DB snapshots are mismatched" >&2
        exit 1
      }
      echo "billing pair OK: $tombstones scrubbed delivery tombstone(s) backed by ledger markers"
    fi
  fi
fi

if [ "$apply" -eq 0 ]; then
  echo "--- dry-run OK: the artifact is intact and internally consistent. Re-run with --apply to restore for real. ---"
  exit 0
fi

# --apply: replace the live ledger. Assert root FIRST — the install/chown + systemctl below need it, and we
# must NOT stop the service and then fail before restoring. STAGE the verified snapshots next to the live
# DBs (so a live copy is never deleted before its replacement is in hand); then, service stopped, swap them
# in, keeping the previous live DB as <db>.prerestore for recovery. The snapshots are already checkpointed,
# so the stale -wal/-shm are dropped.
[ "$(id -u)" -eq 0 ] || { echo "--apply must run as root (it installs files + (re)starts the services)" >&2; exit 1; }

live_path_for() {
  case "$1" in
    balances.db) printf '%s\n' "$BALANCES_DB_PATH" ;;
    pending.db) printf '%s\n' "$PENDING_DB_PATH" ;;
    *) echo "unknown restore member: $1" >&2; return 1 ;;
  esac
}

stage_path_for() {
  local live_path
  live_path="$(live_path_for "$1")"
  printf '%s/.%s.restoring\n' "$(dirname "$live_path")" "$(basename "$live_path")"
}

owner_for() {
  case "$1" in
    balances.db) printf '%s\n' "$BALANCES_DB_USER" ;;
    pending.db) printf '%s\n' "$PENDING_DB_USER" ;;
    *) echo "unknown restore member: $1" >&2; return 1 ;;
  esac
}

group_for() {
  case "$1" in
    balances.db) printf '%s\n' "$BALANCES_DB_GROUP" ;;
    pending.db) printf '%s\n' "$PENDING_DB_GROUP" ;;
    *) echo "unknown restore member: $1" >&2; return 1 ;;
  esac
}

# A balances-only restore over a scrub-era pending.db can rewind the receiver below acknowledgements whose
# payloads no longer exist. There is nothing safe to redeliver, so prohibit that partial restore. Historical
# balances-only artifacts remain applicable only to installations that do not yet have pending.db.
if [ ! -f "$work/pending.db" ] && [ -f "$PENDING_DB_PATH" ]; then
  echo "unsafe partial restore refused: artifact has balances.db but no pending.db; scrub-era billing DBs must be restored as a matched pair" >&2
  exit 1
fi

# A snapshot can predate unresolved gateway work. Pause the restored pilot before any
# service can start. Older ledgers and ledgers without an initialized allowance stay closed.
has_allowance="$(sqlite3 "$work/balances.db" \
  "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='gateway_allowance';")"
if [ "$has_allowance" = 1 ]; then
  fault="$(sqlite3 -bail "$work/balances.db" \
    "UPDATE gateway_allowance SET fault = 1 WHERE singleton = 1;
     SELECT fault FROM gateway_allowance WHERE singleton = 1;")"
  if [ -n "$fault" ]; then
    # Only the main database file is installed below. Never leave the pause in a WAL.
    sqlite3 -bail "$work/balances.db" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null
    [ "$fault" = 1 ] && [ ! -s "$work/balances.db-wal" ] || {
      echo "could not persist the gateway pause in the restored ledger" >&2
      exit 1
    }
    echo "Gateway paused. Reconcile the allowance offline before reopening."
  fi
fi

staged=()
for db in balances.db pending.db; do
  [ -f "$work/$db" ] || continue
  stage_path="$(stage_path_for "$db")"
  install -o "$(owner_for "$db")" -g "$(group_for "$db")" -m 0640 "$work/$db" "$stage_path"   # fails here = live DBs untouched
  staged+=("$db")
done

# Stop all three in one transaction. systemd ordering drains the proxy before stopping the ledger and stops
# payments before its credit receiver disappears.
echo "STOPPING $PAYMENTS_UNIT + $PROXY_UNIT + $LEDGER_UNIT to swap in the restored databases…"
systemctl stop "$PAYMENTS_UNIT" "$PROXY_UNIT" "$LEDGER_UNIT"
for db in "${staged[@]}"; do
  live_path="$(live_path_for "$db")"
  stage_path="$(stage_path_for "$db")"
  # Keep the pre-restore ledger, recoverable — but NEVER clobber an existing .prerestore. A failed re-arm tells
  # the operator to re-run this script; on that second --apply the live DB is already the RESTORED one, so a
  # plain `mv -f` would overwrite the ORIGINAL pre-restore copy with restored data and lose the real ledger.
  # `-n` (no-clobber) preserves the first, true pre-restore snapshot across re-runs.
  [ -e "$live_path" ] && mv -n "$live_path" "$live_path.prerestore" && rm -f "$live_path"
  mv -f "$stage_path" "$live_path"
  rm -f "$live_path-wal" "$live_path-shm"
  echo "restored $db to $live_path (previous kept as $live_path.prerestore)"
done

# --- Re-arm the credit outbox. Any restore rewinds ONE database relative to the other, and the two carry
# opposite halves of a credit: pending.db's credit_outbox says "this credit was delivered" (acked_at set),
# balances.db's applied_orders says "this credit was received". Restore a pair where the outbox claims a
# delivery the ledger never saw and that customer's PAID credit is silently gone forever — the sender skips
# acked rows, and nothing else remembers the debt. backup.sh now orders its snapshots so a single artifact
# can't be skewed that way, but a partial restore (one DB, not the other) or an artifact written by an older
# backup.sh still can be.
#
# So un-ack exactly the rows the RESTORED ledger has not applied, and the poller redelivers them on its next
# tick. Safe by construction: applied_orders is never purged in the outbox era, and creditOnce is idempotent
# on the same idempotency_key — a redelivery of an already-applied credit is a no-op. We scope it with a
# cross-DB ATTACH rather than un-acking everything, so a box with a long history redelivers only what is
# genuinely missing instead of its entire lifetime of credits.
#
# NEVER un-ack a TOMBSTONE. Current releases intentionally turn definitely delivered rows into hash='' and
# micros=0; older migrations may also contain marker-only rows. Un-acking one hands the sender an empty,
# undeliverable payload, wedging every genuine credit queued behind it. Artifact validation above already
# proved each scrubbed tombstone has a matching ledger marker. `hash <> ''` selects real credits only:
# settle() always enqueues a 64-hex token hash and nothing else writes ''.
#
# The recovery control plane needs to write pending.db while reading balances.db, a capability neither app
# principal has in steady state. Run this bounded transaction as root while all three services are stopped, then
# normalize every DB/sidecar back to its declared owner and read group before either service starts.
if [ -f "$PENDING_DB_PATH" ] && command -v sqlite3 >/dev/null; then
  # This is the ONLY thing standing between a rewound ledger and a permanently-skipped paid credit, so it must
  # never fail quietly. The service is stopped and the databases are already swapped: abort LOUDLY and leave it
  # stopped rather than starting a box whose outbox still claims undelivered credits were delivered.
  rearm_or_abort() {  # $1=sql — echo the last output line; abort with the error on failure
    local out
    if ! out="$(sqlite3 "$PENDING_DB_PATH" "$1" 2>&1)"; then
      echo "!! credit-outbox re-arm FAILED — sqlite3 said:" >&2
      printf '%s\n' "$out" >&2
      echo "!! The databases ARE restored but the outbox was NOT re-armed, so a paid credit may be marked" >&2
      echo "!! delivered while the restored ledger never received it. $LEDGER_UNIT + $PROXY_UNIT + $PAYMENTS_UNIT are left" >&2
      echo "!! STOPPED on purpose. Fix the cause, re-run this script, and only then start them." >&2
      exit 1
    fi
    printf '%s\n' "$out" | tail -1
  }

  has_outbox="$(sqlite3 -readonly "$PENDING_DB_PATH" \
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='credit_outbox';" 2>/dev/null || echo 0)"
  has_applied=0
  if [ -f "$BALANCES_DB_PATH" ]; then
    has_applied="$(sqlite3 -readonly "$BALANCES_DB_PATH" \
      "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='applied_orders';" 2>/dev/null || echo 0)"
  fi

  if [ "$has_outbox" = 1 ] && [ "$has_applied" = 1 ]; then
    rearmed="$(rearm_or_abort \
      "ATTACH '$BALANCES_DB_PATH' AS bal;
       UPDATE credit_outbox SET acked_at = NULL
        WHERE acked_at IS NOT NULL
          AND hash <> ''
          AND idempotency_key NOT IN (SELECT order_id FROM bal.applied_orders);
       SELECT changes();")"
    echo "credit outbox re-armed: ${rearmed:-0} credit(s) acked in pending.db but absent from the restored ledger — the poller will redeliver them"
  elif [ "$has_outbox" = 1 ]; then
    # An old balances.db with no applied_orders can't tell us what it already has. Un-ack every REAL credit:
    # each redelivery is idempotent, so the cost is a slow first tick, never a double credit.
    rearm_or_abort "UPDATE credit_outbox SET acked_at = NULL WHERE hash <> '';" >/dev/null
    echo "credit outbox re-armed: ALL real credits (restored balances.db has no applied_orders table to reconcile against)"
  else
    echo "skip credit-outbox re-arm (this pending.db predates the outbox)"
  fi

  for path in "$BALANCES_DB_PATH" "$PENDING_DB_PATH"; do
    [ -e "$path" ] || continue
    if [ "$path" = "$BALANCES_DB_PATH" ]; then owner="$BALANCES_DB_USER"; group="$BALANCES_DB_GROUP"
    else owner="$PENDING_DB_USER"; group="$PENDING_DB_GROUP"; fi
    for file in "$path" "$path-wal" "$path-shm"; do
      [ -e "$file" ] || continue
      chown "$owner:$group" "$file"
      chmod 0640 "$file"
    done
  done
else
  echo "skip credit-outbox re-arm (no pending.db, or sqlite3 not installed — apt-get install sqlite3)"
fi

systemctl start "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT"
echo "--- restored + all three services restarted. Verify with nsk financials, both /healthz endpoints,"
echo "    the next finalized aggregate report, and credit delivery in:"
echo "      journalctl -u $PAYMENTS_UNIT -f"
echo "    then remove $BALANCES_DB_PATH.prerestore and $PENDING_DB_PATH.prerestore once you're happy. ---"
exit 0
