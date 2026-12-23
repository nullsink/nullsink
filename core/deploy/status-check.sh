#!/usr/bin/env bash
# Lean rail + app health check — privacy-safe and near-stateless: it reads the billing DBs only for an
# integrity pragma, and otherwise no user data / request content.
#
# Run every 10 min by status-check.timer; a non-zero exit trips status-check.service's OnFailure= and pages
# Telegram (deploy/alert.sh). Checks, in order of "is the service actually working for customers?":
#   1. The ENABLED app-box units are active (ledger, proxy, payments, Caddy, and enabled rail sidecars), the
#      two ledger sockets retain their exact ACLs, and each HTTP service serves its own /healthz. A unit that
#      is NOT enabled is SKIPPED — so an
#      Anthropic-only box with no buy rail, or a pre-public box with caddy not yet started, doesn't page every
#      tick; an enabled-but-down unit alerts.
#   2. Host: disk/inode headroom for the billing DBs, that the SQLite WAL sidecars are still owned by the
#      service user (a root CLI/backup write leaves root-owned sidecars that silently break billing writes),
#      a per-DB integrity pragma (catches silent corruption that breaks billing), and backup freshness.
#   3. Recent app journals, one per trust domain. Ledger: unexpected request-handler failures. Proxy: upstream
#      BILLING errors (our prepaid account ran dry -> everyone 503s) and billing anomalies. Payments:
#      rate-source failures (/buy down), a blind settlement
#      poller, and a STALLED CREDIT OUTBOX — paid credits that are not reaching the balance ledger, the one
#      failure the readiness/socket checks structurally cannot see. Greps the operator's own journal; emits only a
#      flag, never content.
#   4. The buy rail (whichever watcher is enabled): Monero — view-only wallet vs. the remote node over Tor;
#      Bitcoin — the pruned node is synced (blocks≈headers, not in IBD) and the watch-only wallet is loaded.
#
# On success it optionally pings HEARTBEAT_URL — a dead-man's-switch: an off-box monitor pages when the ping
# STOPS, catching a dead box/network/timer that OnFailure structurally cannot. Outbound-only, no data.
# Exit 0 if healthy, 1 otherwise. Run on the box (needs local wallet-rpc + Tor SOCKS + the node env).
set -u

WALLET_RPC="${MONERO_WALLET_RPC_URL:-http://127.0.0.1:18083/json_rpc}"
TOR_SOCKS="${TOR_SOCKS:-127.0.0.1:9050}"
NODE_ENV_FILE="${NODE_ENV_FILE:-/etc/monero-wallet-rpc.env}"
LAG_BLOCKS="${LAG_BLOCKS:-3}"                  # wallet may trail the tip by a block or two while scanning; alert past this
RPC_TIMEOUT="${RPC_TIMEOUT:-15}"
DB_DIR="${DB_DIR:-}"                      # optional legacy shared-directory fallback
BALANCES_DB_PATH="${BALANCES_DB_PATH:-${DB_DIR:+$DB_DIR/balances.db}}"
PENDING_DB_PATH="${PENDING_DB_PATH:-${DB_DIR:+$DB_DIR/pending.db}}"
BALANCES_DB_PATH="${BALANCES_DB_PATH:-/var/lib/nullsink-ledger/balances.db}"
PENDING_DB_PATH="${PENDING_DB_PATH:-/var/lib/nullsink-payments/pending.db}"
SVC_USER="${SVC_USER:-}"                 # optional legacy shared-owner fallback
BALANCES_DB_USER="${BALANCES_DB_USER:-$SVC_USER}"
PENDING_DB_USER="${PENDING_DB_USER:-$SVC_USER}"
BALANCES_DB_USER="${BALANCES_DB_USER:-nullsink-ledger}"
PENDING_DB_USER="${PENDING_DB_USER:-nullsink-payments}"
DISK_WARN_PCT="${DISK_WARN_PCT:-85}"
# Three app units, two Unix sockets, two loopback ports, and two /healthz probes. Kept literal because this
# script is run standalone by systemd and never sources deploy/lib.sh.
PROXY_UNIT="${PROXY_UNIT:-nullsink-proxy}"
LEDGER_UNIT="${LEDGER_UNIT:-nullsink-ledger}"
PAYMENTS_UNIT="${PAYMENTS_UNIT:-nullsink-payments}"
METERING_SOCK="${LEDGER_SOCK:-/run/nullsink-ledger/proxy.sock}"
CREDIT_SOCK="${CREDIT_SOCK:-/run/nullsink-credit/credit.sock}"
PROXY_HEALTHZ="${PROXY_HEALTHZ_URL:-http://127.0.0.1:8080/healthz}"
PAYMENTS_HEALTHZ="${PAYMENTS_HEALTHZ_URL:-http://127.0.0.1:8081/healthz}"
LOG_WINDOW="${LOG_WINDOW:-15 min ago}"         # journal lookback for the error greps (a bit over the 10m tick)
# Refusal aggregates flush hourly by default; cover that interval plus 5 min slack so ongoing warnings
# don't falsely recover between flushes. Increase this if METRICS_FLUSH_MS is configured above 60 min.
REFUSAL_LOG_WINDOW="${REFUSAL_LOG_WINDOW:-65 min ago}"
BACKUP_DIR="${BACKUP_DIR:-${DB_DIR:+$DB_DIR/backups}}"
BACKUP_DIR="${BACKUP_DIR:-/var/lib/nullsink-backup}" # where backup.sh writes artifacts
BACKUP_MAX_AGE_H="${BACKUP_MAX_AGE_H:-6}"      # four-hour timer + up to 15m jitter; leaves headroom for a slow run
STAMP="${STAMP:-/run/status-check.failed}"     # open-incident marker (tmpfs, clears on reboot) for the recovery page
MEM_WARN_PCT="${MEM_WARN_PCT:-75}"             # early OOM warning: page when a service's cgroup memory crosses this % of MemoryMax
NRESTARTS_WARN="${NRESTARTS_WARN:-5}"          # page when auto-restarts since last clean start reach this (crash-flap; ~StartLimitBurst)

fail=0
ok()   { echo "OK   $*"; }
warn() { echo "WARN $*"; fail=1; }

# Pull the first JSON number for a key out of an RPC response without a jq dependency.
jnum() { grep -o "\"$2\" *: *[0-9]\+" <<<"$1" | head -1 | grep -o '[0-9]\+'; }

# --- 1. units (skip a unit that isn't enabled — an intentionally-absent component, not a failure) ---
for unit in "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT" caddy monero-wallet-rpc tor tinfoil-proxy; do
  systemctl is-enabled --quiet "$unit" 2>/dev/null || { echo "skip unit $unit (not enabled)"; continue; }
  if [ "$(systemctl is-active "$unit" 2>/dev/null)" = active ]; then ok "unit $unit active"
  else warn "unit $unit NOT active"; fi
done

# --- 1a. capability boundary + ledger readiness. Directory execute permits reaching the socket; the socket's
# group write bit permits connect(2). Any wider mode or wrong group either breaks service or broadens money
# authority, so compare the complete contract rather than merely checking that a pathname exists. ---
check_socket_acl() {
  local path="$1" expected_group="$2" label="$3" actual
  if [ ! -S "$path" ]; then warn "$label socket absent: $path"; return; fi
  actual="$(stat -c '%U:%G:%a' "$path" 2>/dev/null)"
  if [ "$actual" = "nullsink-ledger:$expected_group:660" ]; then ok "$label socket ACL $actual"
  else warn "$label socket ACL is '${actual:-unreadable}' (expected nullsink-ledger:$expected_group:660)"; fi
}
check_socket_dir_acl() {
  local path="$1" expected_group="$2" label="$3" actual
  actual="$(stat -c '%U:%G:%a' "$path" 2>/dev/null)"
  if [ "$actual" = "nullsink-ledger:$expected_group:710" ]; then ok "$label directory ACL $actual"
  else warn "$label directory ACL is '${actual:-absent}' (expected nullsink-ledger:$expected_group:710)"; fi
}
if systemctl is-active --quiet "$LEDGER_UNIT" 2>/dev/null; then
  check_socket_dir_acl "$(dirname "$METERING_SOCK")" nullsink-ledger-proxy metering
  check_socket_acl "$METERING_SOCK" nullsink-ledger-proxy metering
  check_socket_dir_acl "$(dirname "$CREDIT_SOCK")" nullsink-credit credit
  check_socket_acl "$CREDIT_SOCK" nullsink-credit credit
fi

# --- 1b. each HTTP service actually SERVES (only if it's running): /healthz is unauthenticated + never forwarded,
#     so it reveals nothing; catches a process that is "active" but hung. Both trust domains are checked: the proxy
#     can serve prompts while payments is wedged (nobody can buy), and vice versa. ---
for probe in "$PROXY_UNIT|$PROXY_HEALTHZ" "$PAYMENTS_UNIT|$PAYMENTS_HEALTHZ"; do
  unit="${probe%%|*}"; url="${probe#*|}"
  systemctl is-active --quiet "$unit" 2>/dev/null || continue
  if [ "$(curl -sS --max-time "$RPC_TIMEOUT" -o /dev/null -w '%{http_code}' "$url" 2>/dev/null)" = 200 ]; then ok "$unit /healthz 200"
  else warn "$unit /healthz NOT 200 ($unit hung or not serving)"; fi
done

# --- 1c. per-service memory headroom + restart flap: an EARLY warning, BEFORE the cgroup OOM killer (MemoryMax
#     in each unit) reaps it. §1/§1b only fire once it's already down/hung; this pages while there's still room
#     to react (shed load, raise MemoryMax). The three units have deliberately asymmetric caps (the proxy streams,
#     ledger and payments do not), so check each against its own. Setting MemoryMax implicitly enables MemoryAccounting,
#     so MemoryCurrent is populated; skip cleanly if it isn't (older systemd) or the unit is unbounded. ---
for unit in "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT"; do
  systemctl is-active --quiet "$unit" 2>/dev/null || continue
  mem_cur="$(systemctl show "$unit" -p MemoryCurrent --value 2>/dev/null)"
  mem_max="$(systemctl show "$unit" -p MemoryMax --value 2>/dev/null)"
  if [ -n "$mem_cur" ] && [ "$mem_cur" -gt 0 ] 2>/dev/null && [ -n "$mem_max" ] && [ "$mem_max" -gt 0 ] 2>/dev/null; then
    mem_pct=$(( mem_cur * 100 / mem_max ))
    if [ "$mem_pct" -ge "$MEM_WARN_PCT" ]; then
      warn "$unit memory ${mem_pct}% of MemoryMax ($((mem_cur/1024/1024))M/$((mem_max/1024/1024))M) — approaching the cgroup OOM cap; shed load or raise MemoryMax before it's killed"
    else ok "$unit memory ${mem_pct}% of MemoryMax ($((mem_cur/1024/1024))M)"; fi
  else
    echo "skip memory headroom for $unit (cgroup MemoryCurrent/Max not exposed or unbounded)"
  fi
  # NRestarts is cumulative since the last clean start / reset-failed, so a climbing count is the auto-restart
  # flap that StartLimitBurst (default 5) soon turns into a hard 'failed' stop — page before it goes dark. An
  # OOM kill shows up here too; for the proxy, cross-check its boot log for 'recovered N stranded hold(s)'.
  nrestarts="$(systemctl show "$unit" -p NRestarts --value 2>/dev/null)"
  if [ -n "$nrestarts" ] && [ "$nrestarts" -ge "$NRESTARTS_WARN" ] 2>/dev/null; then
    warn "$unit restarted ${nrestarts}× since last clean start — crash-flap nearing StartLimitBurst, after which systemd stops retrying (hard outage). Check boot logs for an OOM/'stranded hold' cause"
  else ok "$unit restart count ${nrestarts:-?} since last clean start"; fi
done

# --- 1d. tinfoil-proxy reachability (only if active): the proxy has no local health route — it reverse-proxies
#     everything to the enclave — so this is an END-TO-END probe (proxy up AND enclave reachable), not a pure
#     liveness check. The proxy fails CLOSED (exits before binding :3301) on a failed startup attestation, so a
#     refused connect points at that; but a 000 can ALSO be a slow/unreachable enclave or CDN. Keyless +
#     privacy-safe — any HTTP status (even a 401/403/404 from the enclave) proves the round-trip works. Ongoing
#     per-request attestation failures (e.g. a mid-session cert rotation) surface as upstream 502s in §3, not here. ---
if systemctl is-active --quiet tinfoil-proxy 2>/dev/null; then
  tf_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3301/ 2>/dev/null)"
  if [ -n "$tf_code" ] && [ "$tf_code" != 000 ]; then ok "tinfoil-proxy reachable on :3301 (proxy+enclave round-trip, HTTP $tf_code)"
  else warn "tinfoil-proxy not answering :3301 — the proxy is down/failed-closed (attestation) OR the enclave is unreachable; Tinfoil requests will fail (other providers unaffected)"; fi
fi

# --- 2. host: disk + WAL-sidecar ownership (a full disk or wrong-owner sidecars silently break billing) ---
# Check each distinct state directory; proxy and payments stores live on separate permission boundaries.
check_filesystem() {
  local db_dir="$1" disk_pct inode_pct
  disk_pct="$(df --output=pcent "$db_dir" 2>/dev/null | tail -1 | tr -dc '0-9')"
  inode_pct="$(df --output=ipcent "$db_dir" 2>/dev/null | tail -1 | tr -dc '0-9')"
  # An EMPTY reading means df couldn't stat the mount — treat it as a warning, never a silent OK.
  if [ -z "$disk_pct" ]; then warn "could not read disk usage for $db_dir (df failed) — filesystem may be unhealthy"
  elif [ "$disk_pct" -ge "$DISK_WARN_PCT" ]; then warn "disk ${disk_pct}% full on $db_dir — billing writes at risk"
  else ok "disk ${disk_pct}% on $db_dir"; fi
  if [ -z "$inode_pct" ]; then warn "could not read inode usage for $db_dir (df failed)"
  elif [ "$inode_pct" -ge "$DISK_WARN_PCT" ]; then warn "inodes ${inode_pct}% used on $db_dir"; fi
}
balances_dir="$(dirname "$BALANCES_DB_PATH")"
pending_dir="$(dirname "$PENDING_DB_PATH")"
check_filesystem "$balances_dir"
[ "$pending_dir" = "$balances_dir" ] || check_filesystem "$pending_dir"

sidecar_bad=0
check_sidecars() {
  local db_path="$1" expected_user="$2" sc owner
  for sc in "$db_path-wal" "$db_path-shm"; do
    [ -e "$sc" ] || continue
    owner="$(stat -c '%U' "$sc" 2>/dev/null)"
    [ "$owner" = "$expected_user" ] || { warn "sidecar $sc owned by '$owner' (expected '$expected_user') — a root write broke billing perms; chown back"; sidecar_bad=1; }
  done
}
check_sidecars "$BALANCES_DB_PATH" "$BALANCES_DB_USER"
check_sidecars "$PENDING_DB_PATH" "$PENDING_DB_USER"
[ "$sidecar_bad" -eq 0 ] && ok "DB WAL sidecars have their expected owners (or none present)"

# --- 2b. billing-DB integrity + backup freshness. Run each integrity pragma as that DB's owning service user
#     so any sidecar it touches stays correctly owned; quick_check reads page structure, never row content. ---
if command -v sqlite3 >/dev/null; then
  check_integrity() {
    local db="$1" f="$2" db_user="$3" res
    [ -e "$f" ] || return 0
    # busy_timeout: the CLI's own connection has none, so a concurrent settler write lock would otherwise
    # return SQLITE_BUSY and read as a false integrity failure.
    res="$(sudo -u "$db_user" sqlite3 -cmd '.timeout 10000' "$f" 'PRAGMA quick_check;' 2>/dev/null | head -1)"
    if [ "$res" = ok ]; then ok "$db.db integrity ok"
    else warn "$db.db integrity check FAILED ('${res:-no result}') — DB may be corrupt; restore from backup"; fi
  }
  check_integrity balances "$BALANCES_DB_PATH" "$BALANCES_DB_USER"
  check_integrity pending "$PENDING_DB_PATH" "$PENDING_DB_USER"
else
  echo "skip DB integrity (sqlite3 not installed — apt-get install sqlite3)"
fi
# Backup freshness: a stopped backup.timer is a silent data-loss risk. Skip if backups aren't set up here.
if [ -d "$BACKUP_DIR" ]; then
  # shellcheck disable=SC2012  # names are our own controlled backup-*.tar(.age); ls -t sorts by mtime (newest first), which find can't do as tersely
  newest="$(ls -1t "$BACKUP_DIR"/backup-*.tar "$BACKUP_DIR"/backup-*.tar.age 2>/dev/null | head -1)"
  if [ -z "$newest" ]; then warn "no backups in $BACKUP_DIR — is backup.timer running? (seed one: systemctl start backup.service)"
  else
    ts="$(stat -c %Y "$newest" 2>/dev/null)"
    if [ -z "$ts" ]; then warn "could not stat newest backup ($newest)"
    else
      age_h=$(( ( $(date +%s) - ts ) / 3600 ))
      if [ "$age_h" -le "$BACKUP_MAX_AGE_H" ]; then ok "newest backup ${age_h}h old"
      else warn "newest backup ${age_h}h old (> ${BACKUP_MAX_AGE_H}h) — backups stale or stopped"; fi
    fi
  fi
else
  echo "skip backup freshness ($BACKUP_DIR absent — backups not configured here)"
fi

# --- 3a. recent LEDGER journal: a handler exception is replay-safe, but still a correctness anomaly. ---
if systemctl is-active --quiet "$LEDGER_UNIT" 2>/dev/null; then
  jlog="$(journalctl -u "$LEDGER_UNIT" --since "$LOG_WINDOW" --no-pager 2>/dev/null)"
  if grep -q '\[ledger\] request handler failed' <<<"$jlog"; then
    warn "ledger request handler failed in the last ${LOG_WINDOW% ago} — inspect $LEDGER_UNIT; callers retry ambiguous mutations"
  else ok "ledger handlers healthy (${LOG_WINDOW% ago})"; fi
fi

# --- 3b. recent PROXY journal: our-account-dry + billing anomalies (symptom greps; emit only a flag) ---
if systemctl is-active --quiet "$PROXY_UNIT" 2>/dev/null; then
  jlog="$(journalctl -u "$PROXY_UNIT" --since "$LOG_WINDOW" --no-pager 2>/dev/null)"
  if grep -qiE 'credit balance is too low|insufficient_quota|purchase credits' <<<"$jlog"; then
    warn "upstream BILLING error in the last ${LOG_WINDOW% ago} — prepaid account may be empty; TOP UP"
  else ok "no upstream billing errors (${LOG_WINDOW% ago})"; fi
  # A money-safety anomaly the app logs at ERROR (src/handler.ts billActual / reconcile): a 2xx or stream we
  # SERVED but couldn't meter ("refunded in full" — real usage delivered, billed nothing), or an actual cost
  # that priced above the up-front hold ("exceeded hold" — refund clamped to 0, no overdraft). src/log.ts marks
  # the refunded-in-full line "alert on that line specifically"; this IS that page. Keep these grep tokens in
  # sync with those [bill] log lines (metrics.ts also trends them as bill:refunded / bill:holdexceeded).
  if grep -qiE 'refunded in full|exceeded hold' <<<"$jlog"; then
    warn "BILLING anomaly in the last ${LOG_WINDOW% ago} — a request was served-but-unbilled or priced above its hold; see the '[bill]' journal lines and reconcile"
  else ok "no billing anomalies (${LOG_WINDOW% ago})"; fi
  # Periodic aggregate metadata warning, not proof of a billing loss or customer wrongdoing. Normal free
  # refusals are expected; only an unfamiliar/malformed policy signal needs operator review.
  refusal_jlog="$(journalctl -u "$PROXY_UNIT" --since "$REFUSAL_LOG_WINDOW" --no-pager 2>/dev/null)"
  if grep -qE '(^|[[:space:]])refusal:policy-warning=[1-9][0-9]*([[:space:]]|$)' <<<"$refusal_jlog"; then
    warn "Anthropic refusal metadata needs review (${REFUSAL_LOG_WINDOW% ago}) — inspect aggregate metrics and provider billing policy"
  else ok "no Anthropic refusal metadata warnings (${REFUSAL_LOG_WINDOW% ago})"; fi
fi

# --- 3c. recent PAYMENTS journal: /buy down, deposit detection down, and credits not crossing to the ledger.
#     These live in the payments unit's journal — grepping the proxy's would silently always pass. ---
if systemctl is-active --quiet "$PAYMENTS_UNIT" 2>/dev/null; then
  jlog="$(journalctl -u "$PAYMENTS_UNIT" --since "$LOG_WINDOW" --no-pager 2>/dev/null)"
  if grep -qiE 'rate unavailable' <<<"$jlog"; then
    warn "rate source unavailable in the last ${LOG_WINDOW% ago} — /buy is failing (rate sources / Tor)"
  else ok "rate source ok (${LOG_WINDOW% ago})"; fi
  # A rail's settlement poller has failed POLL_FAIL_ALERT consecutive ticks (the app emits this ERROR marker —
  # src/payments.ts pollRail). This is the AUTHORITATIVE deposit-detection signal: §4/§4b below probe the node
  # over a FRESH connection, so they can't see an app-side fault (e.g. a stale keep-alive socket the long-lived
  # poller reused). Keep the "POLL BLIND" grep token in sync with that log line.
  if grep -qiE 'POLL BLIND' <<<"$jlog"; then
    warn "POLL BLIND in the last ${LOG_WINDOW% ago} — a rail's deposit detection is DOWN (the APP can't reach its node/wallet); a confirmed deposit will NOT credit until it recovers. See the 'POLL BLIND' journal lines."
  else ok "poller healthy (no POLL BLIND, ${LOG_WINDOW% ago})"; fi
  if grep -q 'MONERO CLEANUP PAUSED:' <<<"$jlog"; then
    warn "MONERO CLEANUP PAUSED: check wallet synchronization and the monitor checkpoint"
  fi
  # The invoice worker repeats actionable markers once a minute. Transition-only messages would fall out
  # of this lookback during a persistent fault. Print fixed flags, never invoices, hashes or node balances.
  if grep -q 'LIGHTNING UNAVAILABLE:' <<<"$jlog"; then
    warn "LIGHTNING UNAVAILABLE in the last ${LOG_WINDOW% ago} — inspect the payments journal for receiver/capacity trouble; retain issued invoices"
  else ok "no Lightning receiver/capacity alert (${LOG_WINDOW% ago})"; fi
  if grep -q 'LIGHTNING UNRESOLVED:' <<<"$jlog"; then
    warn "LIGHTNING UNRESOLVED in the last ${LOG_WINDOW% ago} — an invoice remains unresolved after 30 minutes; investigate, never age-delete"
  else ok "no overdue Lightning invoice alert (${LOG_WINDOW% ago})"; fi
  # The credit crossing. A confirmed deposit is settled into pending.db's durable outbox and then delivered to
  # the balance ledger over the credit socket. If that socket is wedged (ledger down, stale socket, wire-version
  # skew after a half-applied deploy), the customer has PAID and holds no credit — yet both /healthz probes
  # answer 200 and every unit reads "active". This marker (src/payments.ts, emitted once the oldest unacked row
  # passes OUTBOX_AGE_ALERT_MS) is the only signal for it. Keep the token in sync with that log line.
  if grep -qiE 'CREDIT OUTBOX STALLED' <<<"$jlog"; then
    warn "CREDIT OUTBOX STALLED in the last ${LOG_WINDOW% ago} — PAID credits are not reaching the balance ledger (credit socket wedged / $LEDGER_UNIT down / wire-version skew). Customers have paid and hold nothing. Check: systemctl status $LEDGER_UNIT; ls -l /run/nullsink-credit/credit.sock"
  else ok "credit outbox draining (no CREDIT OUTBOX STALLED, ${LOG_WINDOW% ago})"; fi
fi

# Only a complete, synchronized get_info may authorize address cleanup. Keep the
# node endpoint in the monitor. Publish only the network, height and probe times.
publish_monero_tip() {
  python3 -I -c '
import json, os, sys, tempfile

def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError()
    return dict(pairs)

data = json.load(sys.stdin, object_pairs_hook=unique)
r = data["result"]
h = r["height"]
if (data["jsonrpc"] != "2.0" or data["id"] != "0" or "error" in data or
    r["status"] != "OK" or r["synchronized"] is not True or r["offline"] is not False or
    r["untrusted"] is not False or r["nettype"] != sys.argv[2] or r["busy_syncing"] is not False or
    type(h) is not int or not 0 < h < 2**53 or type(r["target_height"]) is not int or
    not 0 <= r["target_height"] <= h):
    sys.exit(1)

# The first observation establishes a baseline. A higher tip covers the previous
# observation time. A stopped daemon cannot advance the cutoff by repeating itself.
path = "/run/nullsink-monero-tip"
now = int(sys.argv[1]) * 1000
cutoff = None
try:
    with open(path) as previous:
        last = json.load(previous)
    if last["network"] != sys.argv[2] or h < last["height"] or now < last["observedAt"]:
        sys.exit(1)
    if h == last["height"] or now == last["observedAt"]:
        print(h)
        sys.exit(0)
    cutoff = last["observedAt"]
except FileNotFoundError:
    pass
with tempfile.NamedTemporaryFile(dir=os.path.dirname(path), mode="w", delete=False) as f:
    json.dump(dict(network=sys.argv[2], height=h, observedAt=now, cleanupThrough=cutoff), f)
    os.fchmod(f.fileno(), 0o644)
os.replace(f.name, path)
print(h)
' "$1" "$2" 2>/dev/null
}

# --- 4. buy rail (only when enabled) ---
if systemctl is-enabled --quiet monero-wallet-rpc 2>/dev/null; then
  # Retry like the node probe below: a wallet mid-refresh can briefly block get_height past RPC_TIMEOUT, and a
  # single shot then false-pages. A real wedge persists across all attempts and pages — clear it with
  # `systemctl restart monero-wallet-rpc`; only a genuinely dead/wedged wallet warns here.
  wallet_h=""
  for attempt in 1 2 3; do
    wallet_resp="$(curl -sS --max-time "$RPC_TIMEOUT" "$WALLET_RPC" \
      -H 'content-type: application/json' \
      -d '{"jsonrpc":"2.0","id":"0","method":"get_height"}' 2>/dev/null)"
    wallet_h="$(jnum "$wallet_resp" height)"
    [ -n "$wallet_h" ] && break
    sleep 5
  done
  if [ -n "$wallet_h" ]; then ok "wallet height $wallet_h"
  else warn "wallet-rpc unreachable or no height (get_height failed)"; fi

  # Default to Tor. Only the explicit direct mode in the wallet configuration may bypass it.
  unset MONERO_PROXY_ARG
  # shellcheck disable=SC1090
  [ -r "$NODE_ENV_FILE" ] && . "$NODE_ENV_FILE"
  if [ -z "${MONERO_NODE:-}" ]; then
    warn "MONERO_NODE not set (cannot reach node to compare height) — check $NODE_ENV_FILE"
  else
    # Give Tor's IsolateSOCKSAuth a distinct label for each run and attempt.
    # A failed Tor probe never switches to a direct connection.
    node_probe_id="$$-$RANDOM-$RANDOM"
    node_h=""
    network="${MONERO_NET_ARG:-mainnet}"
    for attempt in 1 2 3; do
      transport=(--socks5-hostname "$TOR_SOCKS" --noproxy '' --proxy-user "hc:$node_probe_id-$attempt")
      if [[ "${MONERO_PROXY_ARG-default}" == "" && "$MONERO_NODE" != *.[oO][nN][iI][oO][nN]* ]]; then
        transport=(--noproxy '*')
      fi
      observed_at="$(date +%s)"
      node_curl_rc=0
      node_resp="$(curl -q -fsS --max-time "$RPC_TIMEOUT" "${transport[@]}" \
        --max-filesize 65536 -w '\n%{http_code}' \
        "http://$MONERO_NODE/json_rpc" -H 'content-type: application/json' \
        -d '{"jsonrpc":"2.0","id":"0","method":"get_info"}' 2>/dev/null)" || node_curl_rc=$?
      # Only fixed categories and numeric codes may reach alerts. curl -f returns 22 for HTTP errors.
      node_http="${node_resp##*$'\n'}"
      [[ "$node_resp" == *$'\n'* && "$node_http" =~ ^[0-9]{3}$ ]] || node_http=000
      if (( node_curl_rc != 0 && node_curl_rc != 22 )); then
        node_failure=transport
      elif (( node_curl_rc != 0 )) || [[ "$node_http" != 200 ]]; then
        node_failure=HTTP
      elif node_h="$(publish_monero_tip "$observed_at" "${network#--}" <<<"${node_resp%$'\n'*}")" && [ -n "$node_h" ]; then
        break
      else
        node_failure=checkpoint
      fi
      node_h=""
      [ "$attempt" -eq 3 ] || sleep 5
    done
    if [ -z "$node_h" ]; then
      warn "Monero node check failed after 3 attempts (last=$node_failure curl=$node_curl_rc HTTP=$node_http)"
    else
      ok "node height $node_h synchronized"
      if [ -n "${wallet_h:-}" ]; then
        if [ "$wallet_h" -ge "$((node_h - LAG_BLOCKS))" ]; then ok "wallet in sync with node (lag $((node_h - wallet_h)))"
        else warn "wallet STALLED: $((node_h - wallet_h)) blocks behind node — deposits won't credit"; fi
      fi
    fi
  fi
else
  rails="${PAY_RAILS:-${PAY_RAIL:-}}"
  case ",${rails// /}," in
    *,monero,*) warn "Monero enabled without monero-wallet-rpc monitoring; cleanup will pause" ;;
    *) echo "skip buy rail (monero-wallet-rpc not enabled)" ;;
  esac
fi

# --- 4b. Bitcoin buy rail (only when the rail is active): pruned node synced + the watch-only wallet
#     loaded. Probes JSON-RPC over BITCOIN_RPC_URL with the app's Basic-auth creds — the SAME door the app
#     uses against the dedicated WireGuard node box, so a mismatched rpcauth pair surfaces here as a failed
#     probe. Gated on PAY_RAILS (the app's source of truth for active rails, matching setup.sh rail_active),
#     and goes quiet when an operator deliberately disables the rail. Env vars come from
#     status-check.service's EnvironmentFile; all read ${VAR:-} — an unset var must skip/warn, never
#     abort the whole check under set -u. ---
# An EMPTY PAY_RAILS almost always means the env never loaded (a bare `sudo ./status-check.sh` instead of
# `systemctl start status-check.service`, whose EnvironmentFile provides it) — every env-gated rail check
# below would then silently self-skip and the run would go green without ever looking at the buy rail.
# Fail LOUDLY instead of monitoring nothing.
_btc_rails="${PAY_RAILS:-${PAY_RAIL:-}}"
if [ -z "$_btc_rails" ]; then
  warn "PAY_RAILS is not set — env not loaded (run via: systemctl start status-check.service), so the rail checks were NOT performed"
fi
case ",${_btc_rails// /}," in *,bitcoin,*)
  _btc_url="${BITCOIN_RPC_URL:-}"
  case "$_btc_url" in
    http://*|https://*)
      {
    curl_user_config() {
      local credentials
      credentials="${BITCOIN_RPC_USER:-}:${BITCOIN_RPC_PASSWORD:-}"
      [[ "$credentials" != *$'\n'* && "$credentials" != *$'\r'* ]] || return 1
      credentials="${credentials//\\/\\\\}"
      credentials="${credentials//\"/\\\"}"
      printf 'user = "%s"\n' "$credentials"
    }

    # One JSON-RPC call with the app's creds: $1=method, $2=params (JSON array, default []). The URL is
    # wallet-scoped (/wallet/nullsink), which serves node methods AND wallet methods. Feed credentials through
    # curl's stdin config so neither the password nor token-shaped auth appears in process arguments.
    btc_rpc() {
      curl_user_config | env -u BITCOIN_RPC_USER -u BITCOIN_RPC_PASSWORD curl --config - \
        -sS --max-time "$RPC_TIMEOUT" \
        -H 'content-type: application/json' \
        --data "{\"jsonrpc\":\"1.0\",\"id\":\"hc\",\"method\":\"$1\",\"params\":${2:-[]}}" \
        "$_btc_url" 2>/dev/null
    }
    # Retry like the Monero node probe above: a WireGuard blip or a node mid-restart shouldn't false-page;
    # a real outage persists across all attempts and pages.
    chaininfo=""
    for attempt in 1 2 3; do
      chaininfo="$(btc_rpc getblockchaininfo)"
      [ -n "$(jnum "$chaininfo" blocks)" ] && break
      sleep 5
    done
    blocks="$(jnum "$chaininfo" blocks)"; headers="$(jnum "$chaininfo" headers)"
    if [ -z "$blocks" ]; then
      warn "bitcoind unreachable over RPC (getblockchaininfo failed) — node/WireGuard down, or rpcauth mismatched (401): re-pair with the node-box regen-rpcauth.sh"
    else
      ok "bitcoind block height $blocks"
      if grep -q '"initialblockdownload" *: *true' <<<"$chaininfo"; then
        warn "bitcoind still in initial block download — deposits won't credit until it's synced"
      elif [ -n "$headers" ] && [ "$blocks" -ge "$((headers - LAG_BLOCKS))" ]; then
        ok "bitcoind in sync (lag $((headers - blocks)))"
      else
        warn "bitcoind STALLED: $((headers - blocks)) blocks behind headers — deposits won't credit"
      fi
      # The watch-only wallet MUST be loaded for the rail to see deposits (createAddress / listunspent).
      if btc_rpc getwalletinfo | grep -q '"walletname"'; then
        ok "watch-only wallet loaded (getwalletinfo)"
      else
        warn "watch-only wallet NOT loaded — loadwallet it on the node (deposits won't be seen)"
      fi
      # The poller detects deposits via listunspent (minconf=0 + include_unsafe); if THIS read fails,
      # confirmed BTC won't be seen even with the wallet loaded. Read-only — we deliberately do NOT
      # getnewaddress per tick (that would burn the descriptor's keypool range and break real derivation).
      # Success = a null error member (a JSON-RPC error body still contains a "result" key, so grep that
      # instead and a 500 would read as healthy).
      if btc_rpc listunspent '[0,9999999,[],true]' | grep -q '"error" *: *null'; then
        ok "BTC deposit scan (listunspent) responds"
      else
        warn "BTC listunspent failed — the poller can't see deposits (wallet/RPC issue)"
      fi
    fi
      }
      ;;
    *) warn "BITCOIN_RPC_URL must be an explicit HTTP(S) wallet endpoint — BTC probe not performed" ;;
  esac
  ;;
*)
  echo "skip BTC buy rail (bitcoin not in PAY_RAILS)"
  ;;
esac

[ "$fail" -eq 0 ] && echo "--- all healthy ---" || echo "--- ATTENTION NEEDED ---"

# Incident open/close: mark a failure; on the first healthy run after one, page "recovered" so the operator
# knows the incident is over without SSHing in. OnFailure= keeps paging the failures; this only closes them.
# /run is tmpfs so a reboot clears the marker (fine: the off-box heartbeat covers a box that dies mid-incident).
if [ "$fail" -ne 0 ]; then
  touch "$STAMP" 2>/dev/null || true
elif [ -e "$STAMP" ]; then
  rm -f "$STAMP" 2>/dev/null || true
  "$(dirname "$0")/alert.sh" --recovered status-check.service || true
fi

# Dead-man's-switch: ping an off-box monitor so SILENCE = alarm (catches a dead box/network/timer that
# OnFailure cannot). healthchecks.io convention: base URL on success, base/fail on failure. No-op if unset.
if [ -n "${HEARTBEAT_URL:-}" ]; then
  if [ "$fail" -eq 0 ]; then curl -fsS --max-time 10 -o /dev/null "$HEARTBEAT_URL" 2>/dev/null || true
  else curl -fsS --max-time 10 -o /dev/null "${HEARTBEAT_URL%/}/fail" 2>/dev/null || true; fi
fi

exit "$fail"
