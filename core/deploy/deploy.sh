#!/usr/bin/env bash
# Health-gated redeploy for an EXISTING box (use setup.sh for the first bootstrap). Binary-only: fetches +
# verifies a release TAG's assets (three service binaries, optional nsk, deploy tarball, UI), atomically
# activates them, reinstalls app units and release-owned Caddy configuration, restarts the app, waits for ledger
# readiness, matching /healthz release versions, public /rails availability, and the target release's declared
# web contract through Caddy, and ROLLS BACK binaries + UI if any part of that release is unhealthy.
# Run as root:
#   sudo deploy/deploy.sh v0.3.0     # deploy a release tag (the only mode — no source/Bun on the box)
# Only the app services are restarted; the rail daemons' unit files are refreshed (drift closure) but left
# running — a redeploy WARNS when an enabled daemon's unit changed so you can restart it on your schedule.
# Timers are reconciled too (status-check, backup).
# CONTROL_SERVICE_DRAIN_TIMEOUT bounds timer suspension and admitted control jobs together (default 300s,
# range 1–86400). Drain/restore timer clients have a 10s cap plus a 1s termination grace; restoration gets
# a separate 20s budget. A refused pre-activation drain leaves running jobs and the live release intact.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/nullsink}"
PROXY_ENV_FILE="${PROXY_ENV_FILE:-/etc/nullsink-proxy.env}"
PAYMENTS_ENV_FILE="${PAYMENTS_ENV_FILE:-/etc/nullsink-payments.env}"
MONITOR_ENV_FILE="${MONITOR_ENV_FILE:-/etc/nullsink-monitor.env}"
WEB_BASE="${WEB_BASE:-/var/www/nullsink}"   # base for the versioned client UI ($WEB_BASE/web-<tag> + current-web)
REF="${1:-}"                              # release tag to deploy (vX.Y.Z) — required; the box is binary-only
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-60}"    # seconds to wait for EACH service's /healthz before declaring failure
DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/run/lock/nullsink-deploy.lock}"

# install_units() + health_ok() + the LEDGER_UNIT/PROXY_UNIT/PAYMENTS_UNIT names live here — the shared "apply repo
# config" library, so the explicit app-host unit allowlist is shared by this script and setup.sh.
# Sourced after APP_DIR and the role-specific env paths.
# shellcheck source=deploy/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

DEPLOY_TRANSACTION_ARMED=0
DEPLOY_TRANSACTION_COMMITTED=0
DEPLOY_TRANSACTION_ROLLING_BACK=0
DEPLOY_TRANSACTION_SNAPSHOT_READY=0
DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=0
DEPLOY_TRANSACTION_DIR=""

sync_caddy() {  # validate a staged edge config before atomically replacing the live file
  # The Caddyfile is a {$NULLSINK_DOMAIN} template. The running caddy.service already has that env (from the
  # caddy.service.d drop-in setup.sh wrote), but this ad-hoc `caddy validate` is a separate process that does
  # NOT — so pass the domain in, or validation sees an empty site address and fails. reload (not restart) is
  # correct on a redeploy: the domain is unchanged, and reload re-resolves {$VAR} from the running env.
  local domain candidate
  load_host_config_owner || return 1
  [ "$HOST_CONFIG_OWNER" = release ] || return 0
  domain="$(grep -E '^NULLSINK_DOMAIN=' "$MONITOR_ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  candidate="$(mktemp /etc/caddy/.Caddyfile.nullsink.XXXXXX)"
  if ! install -o root -g root -m 0644 "$APP_DIR/deploy/Caddyfile" "$candidate"; then
    rm -f -- "$candidate"
    return 1
  fi
  if ! NULLSINK_DOMAIN="$domain" caddy validate --adapter caddyfile --config "$candidate" >/dev/null 2>&1; then
    rm -f -- "$candidate"
    echo "!! candidate Caddyfile failed validation — live configuration was not changed" >&2
    return 1
  fi
  if ! mv -f -- "$candidate" /etc/caddy/Caddyfile; then
    rm -f -- "$candidate"
    return 1
  fi
  # Install the validated config now, then reload an already-active edge.
  if systemctl is-active --quiet caddy 2>/dev/null; then systemctl reload caddy || return 1; fi
}
# Apply release-owned configuration only; an adopted host keeps infrastructure-owned Caddy untouched.
# The timers stay suspended until the refreshed
# services pass their health gate, so no control one-shot executes across a mixed old/new layout.
apply_repo_config() {
  install_units || return 1
  enable_app_units || return 1
  sync_caddy || return 1
}
record() { printf '%s  %s%s\n' "$1" "$(date -u +%FT%TZ)" "${2:-}" > "$APP_DIR/REVISION"; }

begin_deploy_transaction() {
  # Arm first: even snapshot creation is covered by the one exit path. The snapshot is deliberately outside
  # deploy/, which install_deploy_tree replaces. Live rollback retains it for inspection; a clean pre-live
  # failure removes it with the staged web root because there is no changed release state to investigate.
  DEPLOY_TRANSACTION_ARMED=1
  trap deploy_exit_trap EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  DEPLOY_TRANSACTION_DIR="$(mktemp -d "$APP_DIR/.deploy-transaction.XXXXXX")" || return 1
  capture_deploy_snapshot "$DEPLOY_TRANSACTION_DIR" "$APP_DIR" "$WEB_BASE" || return 1
  DEPLOY_TRANSACTION_SNAPSHOT_READY=1
  DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=0
}

cleanup_pre_live_deploy_transaction() {
  local failed=0
  echo "!! deployment stopped before live release mutation; cleaning staged state" >&2
  restore_control_timers || failed=1
  if [ -z "$REF" ] || [ -z "$WEB_BASE" ]; then
    echo "!! cannot identify the staged web root for pre-mutation cleanup" >&2
    failed=1
  else
    rm -rf -- "$WEB_BASE/web-$REF.new" || failed=1
    rm -rf -- "$APP_DIR/.deploy-$REF.new" || failed=1
  fi
  if [ "$failed" -eq 0 ]; then
    if rm -rf -- "$DEPLOY_TRANSACTION_DIR"; then
      echo "!! pre-mutation staged state removed; live services were not touched" >&2
    else
      failed=1
    fi
  fi
  if [ "$failed" -ne 0 ]; then
    echo "!! pre-mutation cleanup incomplete; snapshot retained at $DEPLOY_TRANSACTION_DIR" >&2
  fi
  return "$failed"
}

rollback_deploy_transaction() {  # idempotent; continue every restoration step and retain evidence
  [ "$DEPLOY_TRANSACTION_ARMED" -eq 1 ] || return 0
  [ "$DEPLOY_TRANSACTION_COMMITTED" -eq 0 ] || return 0
  [ "$DEPLOY_TRANSACTION_ROLLING_BACK" -eq 0 ] || return 0
  DEPLOY_TRANSACTION_ROLLING_BACK=1
  local failed=0
  if [ "$DEPLOY_TRANSACTION_SNAPSHOT_READY" -eq 1 ] \
    && [ "$DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED" -eq 1 ]; then
    echo "!! restoring the complete previous release transaction" >&2
    if restore_complete_deploy_snapshot "$DEPLOY_TRANSACTION_DIR" "$APP_DIR" "$WEB_BASE" "$REF"; then
      echo "!! previous services and web are healthy after rollback" >&2
    else
      echo "!! rollback attempted every restore step but state and/or health verification is incomplete" >&2
      failed=1
    fi
    echo "!! rollback snapshot retained at $DEPLOY_TRANSACTION_DIR" >&2
  elif [ "$DEPLOY_TRANSACTION_SNAPSHOT_READY" -eq 1 ]; then
    cleanup_pre_live_deploy_transaction || failed=1
  else
    # No live release mutation is allowed before snapshot-ready. This only reconciles a timer if snapshot
    # capture itself failed after the exit path was armed.
    restore_control_timers || failed=1
  fi
  DEPLOY_TRANSACTION_ROLLING_BACK=0
  return "$failed"
}

# shellcheck disable=SC2329 # invoked indirectly by EXIT
deploy_exit_trap() {
  local status=$?
  trap - EXIT INT TERM HUP
  set +e
  if [ "$status" -ne 0 ] && [ "$DEPLOY_TRANSACTION_COMMITTED" -eq 0 ]; then
    rollback_deploy_transaction
  elif [ "$CONTROL_TIMERS_SUSPENDED" -eq 1 ]; then
    restore_control_timers
  fi
  exit "$status"
}

commit_deploy_transaction() {
  # Commit is the point of no return. Cleanup is deliberately after the marker/traps are cleared, and is
  # non-fatal: a healthy release must not roll back merely because retained recovery bytes need manual pruning.
  DEPLOY_TRANSACTION_COMMITTED=1
  DEPLOY_TRANSACTION_ARMED=0
  trap - EXIT INT TERM HUP
  commit_client_ui_activation "$REF" "$WEB_BASE" ||
    echo "!! committed, but same-tag UI predecessor cleanup failed" >&2
  rm -rf "$DEPLOY_TRANSACTION_DIR" ||
    echo "!! committed, but transaction snapshot cleanup failed: $DEPLOY_TRANSACTION_DIR" >&2
}

# The app-local Monero watcher is deliberately not bounced by a redeploy. If its unit changes, tell the
# operator to restart it deliberately after the app deployment. Bitcoin Core lives on the node box and is
# neither shipped nor managed here.
warn_changed_daemons() {
  local u="monero-wallet-rpc" live new
  live="/etc/systemd/system/$u.service"
  new="$APP_DIR/deploy/$u.service"
  [ -f "$new" ] || return 0
  systemctl is-enabled --quiet "$u" 2>/dev/null || return 0
  if [ -f "$live" ] && ! cmp -s "$live" "$new"; then
    echo "!! $u.service changed in $REF but the daemon was left running the OLD unit — restart on your schedule: systemctl restart $u" >&2
  fi
}

deploy_binary() {  # binary mode: one transaction across binaries, site, deploy tree, units, and Caddy
  local prev_ledger prev_proxy prev_pay prev_web new_ledger new_proxy new_pay new_web
  prev_ledger="$(readlink "$NULLSINK_BINARY_DIR/current-ledger" 2>/dev/null || true)"
  prev_proxy="$(readlink "$NULLSINK_BINARY_DIR/current-proxy" 2>/dev/null || true)"
  prev_pay="$(readlink "$NULLSINK_BINARY_DIR/current-payments" 2>/dev/null || true)"
  prev_web="$(readlink "$WEB_BASE/current-web" 2>/dev/null || true)"
  echo ">>> Deploying $REF  (ledger was ${prev_ledger:-none}, proxy was ${prev_proxy:-none}, payments was ${prev_pay:-none}, UI was ${prev_web:-none})"
  if [ ! -f /etc/nullsink-service-isolation.prepared ]; then
    echo "!! service isolation is not prepared; no release artifact, unit, or service was changed" >&2
    echo "!! Review and run: $APP_DIR/deploy/migrate-service-isolation.sh --prepare" >&2
    echo "!! Then rerun this exact deploy command. The old services remain live on the legacy layout." >&2
    exit 1
  fi
  # This deploy tree is the post-migration release floor. Refuse before downloading anything unless the
  # one-time ledger extraction was finalized and the complete steady-state topology is present.
  if [ ! -f /etc/nullsink-ledger-extraction.finalized ] \
    || [ -z "$prev_ledger" ] || [ -z "$prev_proxy" ] || [ -z "$prev_pay" ] \
    || [ ! -x /usr/local/lib/nullsink/current-ledger ] \
    || [ ! -x /usr/local/lib/nullsink/current-proxy ] \
    || [ ! -x /usr/local/lib/nullsink/current-payments ] \
    || [ ! -f /var/lib/nullsink-ledger/balances.db ] \
    || [ ! -f /var/lib/nullsink-payments/pending.db ]; then
    echo "!! the finalized three-service topology is incomplete; no release artifact, unit, or service was changed" >&2
    echo "!! complete and finalize the v1.14.0 ledger extraction before installing a newer release" >&2
    exit 1
  fi
  begin_deploy_transaction               # exact old bytes/state + one rollback trap, before first mutation
  stage_client_ui "$REF" "$WEB_BASE"    # current-web remains untouched; retained assets merge additively
  stage_deploy_tree "$REF" "$APP_DIR"  # verify target tool compatibility before any live binary changes
  suspend_control_timers                 # drain admitted control one-shots before release activation
  DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=1
  install_binary "$REF"                  # fetch+verify+activate current-{ledger,proxy,payments}
  # Finish downloads while the running verifier still has its own --source policy. A downgrade
  # can replace it with an older verifier that has no source selector.
  if [ -x "$NSK_WRAPPER_PATH" ]; then install_nsk "$REF"; fi
  activate_deploy_tree "$REF" "$APP_DIR" # promote the already-verified tree (units + scripts + templates)
  new_ledger="$(readlink "$NULLSINK_BINARY_DIR/current-ledger" 2>/dev/null || true)"
  new_proxy="$(readlink "$NULLSINK_BINARY_DIR/current-proxy" 2>/dev/null || true)"
  new_pay="$(readlink "$NULLSINK_BINARY_DIR/current-payments" 2>/dev/null || true)"
  warn_changed_daemons                   # flag (don't bounce) an enabled rail daemon whose unit changed — before the overwrite below
  apply_repo_config                      # refresh units + edge from the now-current deploy/; timers remain stopped
  restart_isolation_sidecars             # one-time uid transition only; finalized boxes retain the no-bounce policy
  restart_app                            # one ordered ledger/proxy/payments transaction

  if ! health_ok_app "$REF"; then
    echo "!! new services failed health; staged UI remains inactive and the transaction will roll back" >&2
    return 1
  fi
  if ! health_ok_rails; then
    echo "!! new /rails endpoint failed through local Caddy; staged UI remains inactive and the transaction will roll back" >&2
    return 1
  fi

  # Only expose the staged UI after the candidate backend is running and its public capability route responds.
  # Retain a same-tag predecessor until the web gate passes; different-tag rollback remains an atomic symlink swap.
  activate_client_ui "$REF" "$WEB_BASE" 1
  new_web="$(readlink "$WEB_BASE/current-web" 2>/dev/null || true)"
  if ! health_ok_release_web "$REF"; then
    echo "!! target edge failed web health; transaction will roll back" >&2
    return 1
  fi
  record "$REF" "  (ledger $new_ledger, proxy $new_proxy, payments $new_pay, UI $new_web)"
  enable_timers                          # last fallible mutation; a failure still enters the one rollback path
  commit_deploy_transaction              # only now may snapshots/predecessors be deleted
  echo ">>> OK — services + target site healthy through local Caddy on $REF"
}

deploy_main() {
  # Binary-only: a version tag is required. The box has no source tree or Bun to run from (source-free box),
  # so recovery is the transaction rollback or a fixed release.
  if [ -z "$REF" ]; then
    echo "usage: deploy/deploy.sh <vX.Y.Z>   (deploys a release tag; there is no source mode)" >&2
    exit 1
  fi
  if [[ ! "$REF" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$ ]]; then
    echo "!! '$REF' is not a version tag (expected vX.Y.Z). The box is binary-only; pass a release tag." >&2
    exit 1
  fi
  command -v flock >/dev/null 2>&1 || {
    echo "!! flock is required (normally provided by util-linux)" >&2
    exit 2
  }
  # Every app release mutates the same versioned roots, symlinks, units, Caddyfile, and control timers. Hold one
  # fail-fast lock across precondition reads, staging, activation, health, and rollback so concurrent operators
  # or automation cannot validate or restore each other's transaction.
  exec 9>"$DEPLOY_LOCK_FILE"
  flock -n 9 || { echo "!! another nullsink deployment is already running" >&2; exit 2; }
  check_host_config_ownership || exit 1
  deploy_binary   # exits within (health-gated, symlink rollback on failure)
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  deploy_main
fi
