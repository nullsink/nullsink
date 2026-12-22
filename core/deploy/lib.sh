# shellcheck shell=bash
# Shared "apply repo config to the box" helpers, SOURCED by setup.sh (bootstrap), deploy.sh (redeploy), and
# upgrade-component.sh (pinned rail/provider dependencies) so fetch/verify/install logic lives in one place
# and can't drift. No side effects beyond defining helpers + pins.
# Caller may override the role-specific environment paths before sourcing.

PROXY_ENV_FILE="${PROXY_ENV_FILE:-/etc/nullsink-proxy.env}"
PAYMENTS_ENV_FILE="${PAYMENTS_ENV_FILE:-/etc/nullsink-payments.env}"
BACKUP_ENV_FILE="${BACKUP_ENV_FILE:-/etc/nullsink-backup.env}"
MONITOR_ENV_FILE="${MONITOR_ENV_FILE:-/etc/nullsink-monitor.env}"
NULLSINK_BINARY_DIR="${NULLSINK_BINARY_DIR:-/usr/local/lib/nullsink}"
NSK_WRAPPER_PATH="${NSK_WRAPPER_PATH:-/usr/local/bin/nsk}"
SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
CADDYFILE_PATH="${CADDYFILE_PATH:-/etc/caddy/Caddyfile}"
HOST_CONFIG_OWNER_FILE="${HOST_CONFIG_OWNER_FILE:-/etc/nullsink-host-config-owner}"
DEPLOY_LIBRARY_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
HOST_CONFIG_OWNER=release
HOST_CONFIG_SOURCE_VALIDATED=0

load_host_config_owner() {
  HOST_CONFIG_OWNER=release
  if [ -e "$HOST_CONFIG_OWNER_FILE" ] || [ -L "$HOST_CONFIG_OWNER_FILE" ]; then
    if [ ! -f "$HOST_CONFIG_OWNER_FILE" ] || [ -L "$HOST_CONFIG_OWNER_FILE" ] \
      || ! cmp -s "$HOST_CONFIG_OWNER_FILE" <(printf 'ansible-v1\n'); then
      echo "!! invalid host configuration ownership; refusing to select a configuration writer" >&2
      return 1
    fi
    HOST_CONFIG_OWNER=ansible-v1
  fi
}

require_host_config_contract() {  # $1=deploy tree, already verified or retained by the release transaction
  if [ ! -f "$1/host-config-contract" ] || [ -L "$1/host-config-contract" ] \
    || ! cmp -s "$1/host-config-contract" <(printf 'ansible-v1\n'); then
    echo "!! deploy tree lacks the ansible-v1 host configuration contract: $1" >&2
    return 1
  fi
}

require_running_host_config_contract() {
  # The installed deploy path can disappear during its atomic swap. Pin the already-loaded library's
  # successful validation for this invocation so rollback does not depend on that mutable pathname.
  [ "$HOST_CONFIG_SOURCE_VALIDATED" -eq 0 ] || return 0
  require_host_config_contract "$DEPLOY_LIBRARY_DIR" || return 1
  HOST_CONFIG_SOURCE_VALIDATED=1
}

check_host_config_ownership() {  # re-read AFTER acquiring the deployment/adoption lock
  load_host_config_owner || return 1
  [ "$HOST_CONFIG_OWNER" = ansible-v1 ] || return 0
  require_running_host_config_contract || return 1
  require_host_config_contract "${1:-$APP_DIR}/deploy"
}
SERVICE_ISOLATION_FINALIZED_MARKER="${SERVICE_ISOLATION_FINALIZED_MARKER:-/etc/nullsink-service-isolation.finalized}"

# Public GitLab Release base used by every nullsink artifact fetch. Env-overridable so a public fork or
# mirror can point elsewhere without editing this file. The GitHub base is a read-only compatibility path
# for tags published before the forge migration; new releases are published only on GitLab.
RELEASE_BASE_URL="${RELEASE_BASE_URL:-https://gitlab.com/c99e/nullsink/-/releases}"
LEGACY_RELEASE_BASE_URL="${LEGACY_RELEASE_BASE_URL:-https://github.com/nullsink/nullsink/releases/download}"
RELEASE_FETCH_CONNECT_TIMEOUT_SECONDS=10
RELEASE_FETCH_MAX_TIME_SECONDS=600

artifact_source_contract_for_tag() {  # $1=release tag — immutable forge boundary
  # Only releases actually published on the retired forge may use it as a compatibility source. v1.14.2
  # through v1.14.7 still use the legacy UI layout, but were published after the GitLab migration and are
  # GitLab-only.
  # Never infer source provenance from UI layout or from a GitLab miss.
  local tag="$1" major minor
  case "$tag" in
    v1.14.0|v1.14.0-rc.1|v1.14.0-rc.2|v1.14.1)
      echo github-fallback
      return 0
      ;;
    v1.14.2|v1.14.3|v1.14.4|v1.14.5|v1.14.6|v1.14.7)
      echo gitlab-only
      return 0
      ;;
  esac
  [[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z][0-9A-Za-z.-]*)?$ ]] \
    || return 1
  major="${BASH_REMATCH[1]}"
  minor="${BASH_REMATCH[2]}"
  if [ "$major" -gt 1 ] || { [ "$major" -eq 1 ] && [ "$minor" -ge 15 ]; }; then
    echo gitlab-only
    return 0
  fi
  return 1
}

# Download one release asset with bounded waits and useful interactive progress. Non-interactive deploys keep
# curl quiet so their logs contain only the stable per-asset line and any actionable error. A failed curl may
# leave partial bytes at -o, so always remove the destination before returning failure.
fetch_release_asset_url() {  # $1=source label $2=asset $3=url $4=destination
  local source_label="$1" asset="$2" url="$3" dest="$4"
  local -a curl_args=(
    --fail
    --location
    --show-error
    --connect-timeout "$RELEASE_FETCH_CONNECT_TIMEOUT_SECONDS"
    --max-time "$RELEASE_FETCH_MAX_TIME_SECONDS"
  )
  if [ -t 2 ]; then
    curl_args+=(--progress-bar)
  else
    curl_args+=(--silent)
  fi

  printf '    -> fetching %s from %s\n' "$asset" "$source_label" >&2
  if curl "${curl_args[@]}" "$url" -o "$dest"; then
    return 0
  fi
  rm -f -- "$dest"
  return 1
}

# Fetch one PUBLIC Release asset $2 for tag $1 into dir $3. GitLab's direct asset links are backed by its
# Generic Package registry and need no auth. Only releases through v1.14.1 may fall back to GitHub; every
# GitLab-era release is GitLab-only and a GitLab miss fails closed. Every installer must then call
# verify_release_assets; source compatibility never permits unsigned assets.
fetch_asset() {
  local tag="$1" asset="$2" dest="$3/$2" contract
  contract="$(artifact_source_contract_for_tag "$tag")" || {
    rm -f -- "$dest"
    echo "    !! release $tag has no supported artifact-source contract" >&2
    return 1
  }
  if fetch_release_asset_url \
    GitLab "$asset" "$RELEASE_BASE_URL/$tag/downloads/$asset" "$dest"; then
    return 0
  fi
  if [ "$contract" = gitlab-only ]; then
    echo "    !! GitLab-only release $tag is unavailable; retired GitHub fallback is disabled" >&2
    return 1
  fi
  fetch_release_asset_url \
    'retired GitHub' "$asset" "$LEGACY_RELEASE_BASE_URL/$tag/$asset" "$dest"
}

# Always use the verifier from the already trusted installed/reviewed deploy tree. A downloaded helper
# cannot establish its own authenticity. This prerequisite is also checked before setup mutates the host.
require_release_verifier() {
  if [ ! -f "$DEPLOY_LIBRARY_DIR/verify-release.sh" ] || [ -L "$DEPLOY_LIBRARY_DIR/verify-release.sh" ]; then
    echo "    !! trusted deploy/verify-release.sh is required; review and install the verification tooling first" >&2
    return 1
  fi
  command -v cosign >/dev/null 2>&1 || {
    echo "    !! trusted cosign is required; provision it before installing release assets" >&2
    return 1
  }
}

verify_release_assets() {  # $1=tag $2=download directory $3...=every asset this operation will install
  require_release_verifier || return 1
  # Explicit failure propagation remains necessary when an installer is called inside if/||, where Bash
  # suspends errexit throughout the call chain. The standalone verifier itself exits on any failed gate.
  bash "$DEPLOY_LIBRARY_DIR/verify-release.sh" "$@" || return 1
}

# --- App-box-only pinned external toolchain + verified-install primitives. Bitcoin Core lives in the
# standalone node-box bundle and is deliberately absent from this app deployment library. ---
# Monero CLI bundle: pinned version + the SHA-256 of the linux-x64 bundle, taken from the
# binaryFate-signed hashes.txt (gpg-verified at authoring; key 81AC591FE9C4B65C5806AFC3F0AF4D462A0BDF92).
MONERO_VERSION="0.18.5.4"
MONERO_SHA256_X64="ba2928962c101b609434bf8c1b43ad59ebe96c5525977284ca599d8bf0f02d10"
# tinfoil-proxy: the local verifying proxy for the Tinfoil provider (enclave attestation). PROVENANCE is
# verified at authoring against the Linux amd64 artifact's Sigstore release-workflow identity:
# https://github.com/tinfoilsh/tinfoil-proxy/.github/workflows/release.yml@refs/tags/v0.2.8
# Installations enforce the pinned SHA-256. The enclave measurement still floats with Tinfoil's latest
# Sigstore-gated release; the proxy CLI offers no measurement pin.
TINFOIL_PROXY_VERSION="v0.2.8"
TINFOIL_PROXY_SHA256_X64="2c4bb0b520233ae6194e0d0b7b50031718ced48d7f6fc05543a9d6cf6fa981a1"

fetch_verified() {  # $1=url $2=sha256 $3=dest — download + checksum-check; refuses on mismatch
  # Explicit `|| return 1` on the checksum, not a bare `set -e` gate: install_verified_tinfoil_proxy is called
  # as `if install_verified_tinfoil_proxy ...` in setup.sh, which suspends set -e for the whole call chain (see
  # verify_release_assets), so a bare pipe failure here would fall through to install an unverified binary.
  curl -fsSL "$1" -o "$3" || return 1
  echo "$2  $3" | sha256sum -c - || { echo "    !! CHECKSUM MISMATCH for $3 — refusing to install" >&2; return 1; }
}
require_x86_64() {  # $1=label — these pins are x86_64-only; fail loud rather than install a dud
  if [ "$(uname -m)" != "x86_64" ]; then
    echo "    !! pin for $1 is x86_64 only; this box is $(uname -m). Add the matching asset + hash." >&2
    exit 1
  fi
}

monero_wallet_binary_matches_pin() {  # $1=monero-wallet-rpc path
  local first
  first="$("$1" --version 2>/dev/null | sed -n '1p')" || return 1
  [[ "$first" == *"(v${MONERO_VERSION}-release)"* ||
     "$first" == *" v${MONERO_VERSION} "* ]]
}
monero_wallet_is_pinned() {
  monero_wallet_binary_matches_pin /usr/local/bin/monero-wallet-rpc
}
tinfoil_proxy_is_pinned() {
  [ -x /usr/local/bin/tinfoil-proxy ] &&
    echo "$TINFOIL_PROXY_SHA256_X64  /usr/local/bin/tinfoil-proxy" | sha256sum -c --status -
}

stage_verified_monero_wallet() {  # $1=dest — verified wallet RPC + CLI, without touching the live binaries
  require_x86_64 "Monero CLI"
  local dest="$1" tmp
  mkdir -p "$dest" || return 1
  tmp="$(mktemp -d)" || return 1
  fetch_verified "https://downloads.getmonero.org/cli/monero-linux-x64-v${MONERO_VERSION}.tar.bz2" \
    "$MONERO_SHA256_X64" "$tmp/monero.tar.bz2" || { rm -rf "$tmp"; return 1; }
  tar -xjf "$tmp/monero.tar.bz2" -C "$tmp" --strip-components=1 ||
    { rm -rf "$tmp"; return 1; }   # -> $tmp/monero-wallet-{rpc,cli}
  install -m755 "$tmp/monero-wallet-rpc" "$dest/monero-wallet-rpc" ||
    { rm -rf "$tmp"; return 1; }
  install -m755 "$tmp/monero-wallet-cli" "$dest/monero-wallet-cli" ||
    { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
}
stage_verified_tinfoil_proxy() {  # $1=dest — verified proxy, without touching the live binary
  # Unlike the bootstrap's required rail tools, Tinfoil is optional. Return instead of exiting on wrong arch
  # so setup.sh can keep configuring the rest of the box and print a next-step warning.
  if [ "$(uname -m)" != "x86_64" ]; then
    echo "    !! tinfoil-proxy pin is x86_64-only; this box is $(uname -m) — refusing to stage" >&2
    return 1
  fi
  local dest="$1" tmp
  mkdir -p "$dest" || return 1
  tmp="$(mktemp -d)" || return 1
  fetch_verified "https://github.com/tinfoilsh/tinfoil-proxy/releases/download/${TINFOIL_PROXY_VERSION}/tinfoil-proxy-linux-amd64" \
    "$TINFOIL_PROXY_SHA256_X64" "$tmp/tinfoil-proxy" || { rm -rf "$tmp"; return 1; }
  install -m755 "$tmp/tinfoil-proxy" "$dest/tinfoil-proxy" ||
    { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
}

install_verified_monero_wallet() {  # wallet watcher + CLI (the latter creates the view-only wallet once)
  if monero_wallet_is_pinned; then return 0; fi
  local tmp
  tmp="$(mktemp -d)" || return 1
  stage_verified_monero_wallet "$tmp" || { rm -rf "$tmp"; return 1; }
  install -m755 "$tmp/monero-wallet-rpc" "$tmp/monero-wallet-cli" /usr/local/bin/ ||
    { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  echo "    monero-wallet-rpc/cli v${MONERO_VERSION} installed"
}
install_verified_tinfoil_proxy() {  # local attestation sidecar
  if tinfoil_proxy_is_pinned; then return 0; fi
  local tmp
  tmp="$(mktemp -d)" || return 1
  stage_verified_tinfoil_proxy "$tmp" || { rm -rf "$tmp"; return 1; }
  install -m755 "$tmp/tinfoil-proxy" /usr/local/bin/tinfoil-proxy ||
    { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  echo "    tinfoil-proxy ${TINFOIL_PROXY_VERSION} installed"
}

# The three app units. systemd owns the ordering: ledger starts first; on a joint restart, proxy/payments stop
# before ledger so the proxy can finish its bounded settlement drain while the ledger is still available.
LEDGER_UNIT="nullsink-ledger"
PROXY_UNIT="nullsink-proxy"
PAYMENTS_UNIT="nullsink-payments"
APP_UNIT_FILES=(
  nullsink-ledger.service nullsink-proxy.service nullsink-payments.service
  monero-wallet-rpc.service tinfoil-proxy.service nullsink-bitcoin-label-export.service
  backup.service backup.timer status-check.service status-check.timer status-alert@.service
)
DEPLOY_RUNTIME_UNITS=(
  "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT" caddy status-check.timer backup.timer
  monero-wallet-rpc tinfoil-proxy
)

install_units() {  # refresh the explicit app-box unit allowlist; other host roles cannot leak into this box
  local unit
  load_host_config_owner || return 1
  for unit in "${APP_UNIT_FILES[@]}"; do
    # deploy.sh invokes this helper on the left of `|| return 1`, which disables Bash's implicit `set -e`
    # handling throughout the function. Keep every mutation explicit so one failed copy cannot be hidden by a
    # later successful copy or daemon-reload.
    install -m644 "$APP_DIR/deploy/$unit" "$SYSTEMD_UNIT_DIR/$unit" || return 1
  done
  if [ "$HOST_CONFIG_OWNER" = release ]; then
    install -d -m755 "$SYSTEMD_UNIT_DIR/caddy.service.d" || return 1
    install -m644 "$APP_DIR/deploy/caddy-drain.conf" \
      "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf" || return 1
  fi
  systemctl daemon-reload || return 1
}

enable_app_units() { systemctl enable "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT"; }

restart_app() {
  # One transaction lets systemd honor Before=/After= for both stop and start. Sequentially restarting the
  # ledger first would take it away from a still-draining proxy.
  systemctl restart "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT"
}

CONTROL_TIMERS_SUSPENDED=0
CONTROL_TIMERS_WERE_ACTIVE=()

bounded_control_systemctl() {  # $1=SECONDS deadline; limit the client, never the admitted service process
  local deadline="$1" remaining limit
  shift
  remaining=$((deadline - SECONDS))
  [ "$remaining" -gt 0 ] || return 124
  limit="$remaining"
  [ "$limit" -le 10 ] || limit=10
  timeout --kill-after=1s "${limit}s" systemctl "$@" || return $?
  # A late reply must not turn an expired drain into permission to activate a release.
  [ "$SECONDS" -lt "$deadline" ] || return 124
}

wait_control_service_inactive() {  # $1=one-shot unit $2=shared deadline — never terminate admitted work
  local unit="$1" snapshot key value state="" job="" seen_state=0 seen_job=0
  local deadline="$2"
  while true; do
    if ! snapshot="$(bounded_control_systemctl "$deadline" show "$unit" --property=ActiveState --property=Job --all --no-pager 2>/dev/null)"; then
      echo "!! could not inspect $unit within the control drain deadline" >&2
      return 1
    fi
    state=""
    job=""
    seen_state=0
    seen_job=0
    while IFS='=' read -r key value; do
      case "$key" in
        ActiveState)
          [ "$seen_state" -eq 0 ] || {
            echo "!! $unit returned duplicate ActiveState while suspending control timers" >&2
            return 1
          }
          state="$value"
          seen_state=1
          ;;
        Job)
          [ "$seen_job" -eq 0 ] || {
            echo "!! $unit returned duplicate Job while suspending control timers" >&2
            return 1
          }
          job="$value"
          seen_job=1
          ;;
        *)
          echo "!! $unit returned an unexpected property while suspending control timers" >&2
          return 1
          ;;
      esac
    done <<< "$snapshot"
    if [ "$seen_state" -ne 1 ] || [ "$seen_job" -ne 1 ]; then
      echo "!! $unit returned an incomplete state snapshot while suspending control timers" >&2
      return 1
    fi
    case "$state" in
      inactive)
        case "$job" in
          ""|0|"[not set]") return 0 ;;
        esac
        ;;
      activating|active|reloading|deactivating) ;;
      failed)
        echo "!! $unit failed while suspending control timers" >&2
        return 1
        ;;
      *)
        echo "!! $unit reported unexpected ActiveState '${state:-<empty>}' while suspending control timers" >&2
        return 1
        ;;
    esac
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "!! control drain deadline expired while waiting for $unit" >&2
      return 1
    fi
    sleep 1
  done
}

suspend_control_timers() {
  # The three control one-shots execute scripts through the live deploy/ path. Stop both timers first to close
  # admission, then let any active or queued job finish before replacing that tree. Never terminate these jobs:
  # doing so can hide a failed health check or interrupt a valid backup/label export.
  local unit state deadline drain_timeout="${CONTROL_SERVICE_DRAIN_TIMEOUT:-300}"
  # Bound the integer before arithmetic as well as the wait. Linux supplies timeout in coreutils.
  if [[ ! "$drain_timeout" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$drain_timeout" -gt 86400 ]; then
    echo "!! CONTROL_SERVICE_DRAIN_TIMEOUT must be an integer from 1 to 86400 seconds" >&2
    return 1
  fi
  command -v timeout >/dev/null 2>&1 || {
    echo "!! timeout with --kill-after support is required to drain control jobs" >&2
    return 1
  }
  deadline=$((SECONDS + drain_timeout))
  CONTROL_TIMERS_WERE_ACTIVE=()
  for unit in status-check.timer backup.timer; do
    if ! state="$(bounded_control_systemctl "$deadline" show "$unit" --property=ActiveState --value --no-pager 2>/dev/null)"; then
      echo "!! could not inspect $unit before suspending control timers" >&2
      return 1
    fi
    case "$state" in
      active) CONTROL_TIMERS_WERE_ACTIVE+=("$unit") ;;
      inactive) ;;
      *) echo "!! $unit reported unexpected ActiveState '${state:-<empty>}' before suspension" >&2; return 1 ;;
    esac
  done
  CONTROL_TIMERS_SUSPENDED=1
  bounded_control_systemctl "$deadline" stop status-check.timer backup.timer || { restore_control_timers || true; return 1; }
  for unit in status-check.service backup.service nullsink-bitcoin-label-export.service; do
    wait_control_service_inactive "$unit" "$deadline" || { restore_control_timers || true; return 1; }
  done
}

restore_control_timers() {
  [ "$CONTROL_TIMERS_SUSPENDED" -eq 1 ] || return 0
  # Restore exact prior activity, not merely "start what used to be active": a failed enable --now may have
  # partially started a timer that was previously inactive.
  # Cleanup has its own budget: the drain deadline may already have expired. A timed-out client does not
  # cancel a job submitted to systemd, so retain state and report incomplete cleanup on any failed call.
  local deadline=$((SECONDS + 20))
  bounded_control_systemctl "$deadline" stop status-check.timer backup.timer || return 1
  if [ "${#CONTROL_TIMERS_WERE_ACTIVE[@]}" -gt 0 ]; then
    bounded_control_systemctl "$deadline" start "${CONTROL_TIMERS_WERE_ACTIVE[@]}" || return 1
  fi
  CONTROL_TIMERS_SUSPENDED=0
  CONTROL_TIMERS_WERE_ACTIVE=()
}

enable_timers() {  # reconcile the box's timers from the repo — shared by setup.sh + deploy.sh, idempotent.
  # Run after install_units. Status checks can alert; backups create local artifacts and require an age
  # recipient for encryption. Missing transfer credentials do not disable local snapshot creation.
  systemctl enable --now status-check.timer backup.timer
  CONTROL_TIMERS_SUSPENDED=0
  CONTROL_TIMERS_WERE_ACTIVE=()
}

install_binary() {  # $1=tag — fetch+verify+activate all self-contained app binaries for a release tag
  # Binary layout: versioned /usr/local/lib/nullsink/nullsink-{ledger,proxy,payments}-<tag> + one `current-*`
  # symlink per service -> the active version (RELATIVE targets, so the dir is
  # self-contained/relocatable). Each unit's ExecStart runs its symlink; activation is an atomic `ln -sfn`
  # swap, rollback is repointing it at the previous target. Each binary is a self-contained
  # `bun build --compile` artifact (bundles prices.json etc.) — it runs with role-specific environment and
  # state paths, no source/Bun needed.
  #
  # The three are ONE release, deployed in lockstep: they speak versioned socket contracts and a mismatched set
  # fails closed. Fetch, verify, and install ALL before flipping ANY symlink. If a later link update fails,
  # report failure immediately so the caller can recover; deploy.sh owns the release rollback transaction.
  local tag="$1" tmp svc
  mkdir -p "$NULLSINK_BINARY_DIR" || return 1
  tmp="$(mktemp -d)" || return 1
  for svc in ledger proxy payments; do
    fetch_asset "$tag" "nullsink-$svc-linux-x64" "$tmp" || { rm -rf "$tmp"; return 1; }
  done
  fetch_asset "$tag" 'SHA256SUMS' "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS.sigstore.json' "$tmp" || { rm -rf "$tmp"; return 1; }
  verify_release_assets "$tag" "$tmp" nullsink-ledger-linux-x64 nullsink-proxy-linux-x64 nullsink-payments-linux-x64 \
    || { rm -rf "$tmp"; return 1; }
  for svc in ledger proxy payments; do
    install -m755 "$tmp/nullsink-$svc-linux-x64" "$NULLSINK_BINARY_DIR/nullsink-$svc-$tag" \
      || { rm -rf "$tmp"; return 1; }
  done
  for svc in ledger proxy payments; do
    ln -sfn "nullsink-$svc-$tag" "$NULLSINK_BINARY_DIR/current-$svc" \
      || { rm -rf "$tmp"; return 1; }
  done
  rm -rf "$tmp"
  echo "    app binaries $tag activated (current-{ledger,proxy,payments} -> nullsink-{ledger,proxy,payments}-$tag)"
}

install_nsk() {  # $1=tag — install the optional read-only operator CLI
  local tag="$1" tmp wrapper
  mkdir -p "$NULLSINK_BINARY_DIR" || return 1
  tmp="$(mktemp -d)" || return 1
  fetch_asset "$tag" 'nsk-linux-x64' "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS' "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS.sigstore.json' "$tmp" || { rm -rf "$tmp"; return 1; }
  verify_release_assets "$tag" "$tmp" nsk-linux-x64 || { rm -rf "$tmp"; return 1; }
  install -m755 "$tmp/nsk-linux-x64" "$NULLSINK_BINARY_DIR/nsk-$tag"
  ln -sfn "nsk-$tag" "$NULLSINK_BINARY_DIR/current-nsk"
wrapper="$tmp/nsk"
  cat > "$wrapper" <<'EOF'
#!/bin/sh
exec env \
  BALANCES_DB_PATH=/var/lib/nullsink-ledger/balances.db \
  PENDING_DB_PATH=/var/lib/nullsink-payments/pending.db \
  /usr/local/lib/nullsink/current-nsk "$@"
EOF
  install -m755 "$wrapper" "$NSK_WRAPPER_PATH"
  rm -rf "$tmp"
  echo "    read-only operator CLI nsk $tag installed"
}

stage_deploy_tree() {  # $1=tag $2=dest — verify once, before any live release activation
  # Source-free box: the systemd units ExecStart $APP_DIR/deploy/*.sh, so the box needs deploy/ (NOT src/ or
  # cli/). Extract away from the live path and discard archive ownership. Activation later promotes exactly
  # this verified directory, after control jobs have drained; no second download can change its contract.
  local tag="$1" dest="$2" tmp staging
  load_host_config_owner || return 1
  tmp="$(mktemp -d)" || return 1
  fetch_asset "$tag" "deploy-${tag}.tar.gz" "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS' "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS.sigstore.json' "$tmp" || { rm -rf "$tmp"; return 1; }
  verify_release_assets "$tag" "$tmp" "deploy-${tag}.tar.gz" || { rm -rf "$tmp"; return 1; }
  mkdir -p "$dest" || { rm -rf "$tmp"; return 1; }
  staging="$dest/.deploy-${tag}.new"
  rm -rf -- "$staging" || { rm -rf "$tmp"; return 1; }
  mkdir -p "$staging" || { rm -rf "$tmp"; return 1; }
  tar --no-same-owner -xzf "$tmp/deploy-${tag}.tar.gz" -C "$staging" || {
    rm -rf "$tmp" "$staging"; return 1;
  }
  for required in deploy.sh lib.sh verify-release.sh status-check.sh backup.sh; do
    if [ ! -f "$staging/deploy/$required" ] || [ -L "$staging/deploy/$required" ]; then
      echo "    !! deploy tree $tag is missing deploy/$required — refusing to activate" >&2
      rm -rf "$tmp" "$staging"
      return 1
    fi
  done
  chown -R root:root "$staging/deploy" || { rm -rf "$tmp" "$staging"; return 1; }
  chmod -R go-w "$staging/deploy" || { rm -rf "$tmp" "$staging"; return 1; }
  if [ "$HOST_CONFIG_OWNER" = ansible-v1 ]; then
    require_host_config_contract "$staging/deploy" || { rm -rf "$tmp" "$staging"; return 1; }
  fi
  rm -rf "$tmp"
}

activate_deploy_tree() {  # $1=tag $2=dest — promote the same verified staged bytes, without downloading again
  local tag="$1" dest="$2" staging="$2/.deploy-$1.new" previous="$2/.deploy.previous" had_previous=0
  load_host_config_owner || return 1
  [ -d "$staging/deploy" ] || return 1
  if [ "$HOST_CONFIG_OWNER" = ansible-v1 ]; then
    require_host_config_contract "$staging/deploy" || return 1
  fi
  rm -rf -- "$previous" || return 1
  if [ -e "$dest/deploy" ] || [ -L "$dest/deploy" ]; then
    mv "$dest/deploy" "$previous" || { rm -rf "$staging"; return 1; }
    had_previous=1
  fi
  if ! mv "$staging/deploy" "$dest/deploy"; then
    [ "$had_previous" -eq 0 ] || mv "$previous" "$dest/deploy" || true
    rm -rf "$staging"
    return 1
  fi
  rm -rf "$staging" "$previous"
  echo "    deploy tree $tag extracted to $dest/deploy"
}

install_deploy_tree() {  # legacy bootstrap convenience; deployments stage before activating any binaries
  stage_deploy_tree "$1" "$2" || return 1
  activate_deploy_tree "$1" "$2"
}

client_ui_contract_for_tag() {  # $1=release tag — independent artifact-layout boundary
  local tag="$1" major minor
  case "$tag" in
    v1.14.0|v1.14.0-rc.1|v1.14.0-rc.2|v1.14.1|v1.14.2|v1.14.3|v1.14.4|v1.14.5|v1.14.6|v1.14.7)
      echo legacy
      return 0
      ;;
  esac
  [[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z][0-9A-Za-z.-]*)?$ ]] \
    || return 1
  major="${BASH_REMATCH[1]}"
  minor="${BASH_REMATCH[2]}"
  if [ "$major" -gt 1 ] || { [ "$major" -eq 1 ] && [ "$minor" -ge 15 ]; }; then
    echo canonical
    return 0
  fi
  return 1
}

validate_client_ui_root() {  # $1=extracted webroot $2=release tag — selected contract + reference closure
  # Keep this validator dependency-free: production boxes are source-free and have no Bun/Node runtime. Every
  # canonical document and non-HTML launch asset must be present and non-empty, and every local href/src in every
  # HTML document must resolve inside the extracted root. That catches the common "HTML shipped, hashed chunk did
  # not" failure before current-web moves. Symlinks are forbidden so a checksummed archive cannot make validation
  # (or Caddy later) escape the versioned webroot.
  local root="$1" tag="$2" contract required html assignment ref path candidate found_sitemap=0
  [ -d "$root" ] || { echo "    !! UI staging root does not exist: $root" >&2; return 1; }
  contract="$(client_ui_contract_for_tag "$tag")" || {
    echo "    !! release $tag has no supported UI contract — refusing to activate" >&2
    return 1
  }
  if find "$root" -type l -print -quit | grep -q .; then
    echo "    !! UI staging root contains a symlink — refusing to activate" >&2
    return 1
  fi
  if [ "$contract" = canonical ]; then
    for required in \
      .nullsink-site-contract-v1 \
      index.html fund/index.html models/index.html api/index.html privacy/index.html terms/index.html 404.html \
      .well-known/security.txt .well-known/security-pgp.asc \
      favicon.ico favicon.svg apple-touch-icon.png og.png robots.txt sitemap-index.xml; do
      [ -s "$root/$required" ] || {
        echo "    !! canonical UI staging root is missing required file $required — refusing to activate" >&2
        return 1
      }
    done
    for required in "$root"/sitemap-*.xml; do
      [ -s "$required" ] || continue
      found_sitemap=1
      break
    done
    [ "$found_sitemap" -eq 1 ] || {
      echo "    !! canonical UI staging root has no page sitemap — refusing to activate" >&2
      return 1
    }
    grep -qx 'canonical-static-site-v1' "$root/.nullsink-site-contract-v1" || {
      echo "    !! canonical UI staging root has a malformed .nullsink-site-contract-v1 — refusing to activate" >&2
      return 1
    }
  else
    [ -s "$root/index.html" ] || {
      echo "    !! bounded legacy UI staging root has no index.html — refusing to activate" >&2
      return 1
    }
  fi

  while IFS= read -r -d '' html; do
    while IFS= read -r assignment; do
      ref="${assignment#*=}"
      ref="${ref:1:${#ref}-2}" # remove the matching single or double quotes emitted by grep
      case "$ref" in
        ""|\#*|//* ) continue ;;
      esac
      # URI schemes are not files in this artifact. Root-relative and document-relative references are.
      if [[ "$ref" =~ ^[A-Za-z][A-Za-z0-9+.-]*: ]]; then continue; fi
      path="${ref%%\#*}"
      path="${path%%\?*}"
      [ -n "$path" ] || continue
      case "$path" in
        ..|../*|*/../*|*/..)
          echo "    !! UI document ${html#"$root"/} contains escaping reference $ref — refusing to activate" >&2
          return 1
          ;;
        /*) candidate="$root/${path#/}" ;;
        *) candidate="$(dirname "$html")/$path" ;;
      esac
      if [ -d "$candidate" ]; then candidate="$candidate/index.html"; fi
      if [ ! -f "$candidate" ] && [ -f "$candidate/index.html" ]; then candidate="$candidate/index.html"; fi
      [ -s "$candidate" ] || {
        echo "    !! UI document ${html#"$root"/} references missing local asset $ref — refusing to activate" >&2
        return 1
      }
    done < <(grep -Eo "(href|src)=(\"[^\"]*\"|'[^']*')" "$html" || true)
  done < <(find "$root" -type f -name '*.html' -print0)
}

normalize_client_ui_permissions() {  # $1=webroot — root-owned; 0755 directories and 0644 files
  local root="$1"
  chmod -R go-w "$root" || return 1
  chown -R root:root "$root" || return 1
  find "$root" -type d -exec chmod 0755 {} + || return 1
  find "$root" -type f -exec chmod 0644 {} + || return 1
}

merge_retained_client_assets() {  # $1=webbase $2=staging — make cached old HTML's assets survive the swap
  # current-web exposes only one versioned root. Copy both historical asset conventions forward so HTML cached
  # before the swap can still resolve its content-hashed URLs afterward. A fingerprint is immutable: identical
  # duplicates are harmless, but the same path with different bytes is a release-integrity failure. Never
  # overwrite either side of such a collision, and never admit links/special files from a retained root.
  local webbase="$1" staging="$2" retained bucket source relative destination
  for retained in "$webbase"/web-*; do
    [ -d "$retained" ] || continue
    [ "$retained" != "$staging" ] || continue
    case "$(basename "$retained")" in *.new) continue ;; esac
    for bucket in assets _assets; do
      [ -e "$retained/$bucket" ] || continue
      [ -d "$retained/$bucket" ] || {
        echo "    !! retained UI has non-directory $bucket path: $retained/$bucket" >&2
        return 1
      }
      if find "$retained/$bucket" \( -type l -o \( ! -type d ! -type f \) \) -print -quit | grep -q .; then
        echo "    !! retained UI asset tree contains a link or special file: $retained/$bucket" >&2
        return 1
      fi
      while IFS= read -r -d '' source; do
        relative="${source#"$retained"/}"
        destination="$staging/$relative"
        if [ -e "$destination" ] || [ -L "$destination" ]; then
          if [ ! -f "$destination" ] || ! cmp -s "$source" "$destination"; then
            echo "    !! immutable UI asset collision at /$relative — retained and new bytes differ" >&2
            return 1
          fi
          continue
        fi
        mkdir -p "$(dirname "$destination")" || return 1
        cp -p "$source" "$destination" || return 1
      done < <(find "$retained/$bucket" -type f -print0)
    done
  done
}

stage_client_ui() {  # $1=tag $2=webbase — fetch, verify, extract, and validate without changing current-web
  # Versioned webroot, mirroring the binary's versioned dir + `current` symlink: each release's UI lands in
  # $webbase/web-<tag>, and an atomic `ln -sfn` swaps $webbase/current-web at it. The Caddyfile root is
  # {$NULLSINK_WEBROOT:/var/www/nullsink/current-web}, so this swap (and its rollback in deploy.sh) is exactly
  # what the edge serves. The release archive has entries under dist/*, so strip one component.
  local tag="$1" webbase="$2" tmp
  mkdir -p "$webbase" || return 1
  tmp="$(mktemp -d)" || return 1
  fetch_asset "$tag" "nullsink-ui-${tag}.tar.gz" "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS' "$tmp" || { rm -rf "$tmp"; return 1; }
  fetch_asset "$tag" 'SHA256SUMS.sigstore.json' "$tmp" || { rm -rf "$tmp"; return 1; }
  verify_release_assets "$tag" "$tmp" "nullsink-ui-${tag}.tar.gz" || { rm -rf "$tmp"; return 1; }
  # Stage the extract in web-$tag.new and swap it into place only once it's verified-good, so a
  # fetch-ok-then-extract-fail on a SAME-tag redeploy can't destroy the currently-serving web-$tag. Each step
  # that must hold before the destructive `rm -rf web-$tag` gets an explicit `|| return 1`: setup.sh calls us
  # as `if install_client_ui ...`, which SUSPENDS set -e for this whole body (see verify_release_assets), so a bare
  # `test -f`/`tar` failure would otherwise fall straight through to the rm+mv and swap an EMPTY dir into place
  # while returning success — silently breaking the buy UI. The activate stays an atomic ln -sfn.
  local staging="$webbase/web-$tag.new"
  rm -rf "${staging:?}" || { rm -rf "$tmp"; return 1; }
  mkdir -p "$staging" || { rm -rf "$tmp"; return 1; }
  tar --no-same-owner -xzf "$tmp/nullsink-ui-${tag}.tar.gz" -C "$staging" --strip-components=1 || {
    rm -rf "$tmp" "$staging"
    return 1
  } # dist/* -> web-$tag.new/*
  normalize_client_ui_permissions "$staging" || { rm -rf "$tmp" "$staging"; return 1; }
  # Prove the release archive is independently complete before retained assets can augment it. Apart from
  # preventing a previous root from papering over a missing hashed module, this rejects staging symlinks before
  # merge_retained_client_assets writes anywhere beneath their paths.
  if ! validate_client_ui_root "$staging" "$tag"; then
    rm -rf "$tmp" "$staging"
    return 1
  fi
  if ! merge_retained_client_assets "$webbase" "$staging"; then
    rm -rf "$tmp" "$staging"
    return 1
  fi
  normalize_client_ui_permissions "$staging" || { rm -rf "$tmp" "$staging"; return 1; }
  # Pin the complete root that will actually be activated as well. The merger only admits regular files, but
  # this keeps activation validation independent of that implementation detail.
  if ! validate_client_ui_root "$staging" "$tag"; then
    rm -rf "$tmp" "$staging"
    return 1
  fi
  rm -rf "$tmp"
  echo "    client UI $tag staged and validated"
}

activate_client_ui() {  # $1=tag $2=webbase $3=retain same-tag predecessor until health gate (0/1)
  local tag="$1" webbase="$2" retain_previous="${3:-0}"
  local staging="$webbase/web-$tag.new" target="$webbase/web-$tag" previous="$webbase/.web-$tag.previous"
  [ -d "$staging" ] || { echo "    !! no validated UI staging tree for $tag" >&2; return 1; }
  normalize_client_ui_permissions "$staging" || return 1
  validate_client_ui_root "$staging" "$tag" || return 1
  rm -rf "$previous" || return 1
  if [ -e "$target" ] || [ -L "$target" ]; then mv "$target" "$previous" || return 1; fi
  if ! mv "$staging" "$target"; then
    [ ! -e "$previous" ] || mv "$previous" "$target" || true
    return 1
  fi
  if ! ln -sfn "web-$tag" "$webbase/current-web"; then
    rm -rf "$target"
    [ ! -e "$previous" ] || mv "$previous" "$target" || true
    return 1
  fi
  [ "$retain_previous" -eq 1 ] || rm -rf "$previous"
  echo "    client UI $tag activated ($webbase/current-web -> web-$tag)"
}

commit_client_ui_activation() { rm -rf "$2/.web-$1.previous"; }

install_client_ui() {  # $1=tag $2=webbase — complete bootstrap convenience path
  stage_client_ui "$1" "$2" || return 1
  activate_client_ui "$1" "$2" 0
}

snapshot_safe_target() {  # $1=relative symlink target
  case "$1" in ""|/*|..|../*|*/../*|*/..) return 1 ;; *) return 0 ;; esac
}

capture_deploy_snapshot() {  # $1=snapshot dir $2=app dir $3=web base — exact pre-mutation recovery state
  local snapshot="$1" appdir="$2" webbase="$3" component target unit relative enabled active
  local deadline state
  check_host_config_ownership "$appdir" || return 1
  mkdir -p "$snapshot/binaries" "$snapshot/units" || return 1

  if [ -d "$appdir/deploy" ]; then
    cp -a "$appdir/deploy" "$snapshot/deploy" || return 1
    : > "$snapshot/deploy.present" || return 1
  fi
  if [ -f "$appdir/REVISION" ]; then
    cp -p "$appdir/REVISION" "$snapshot/REVISION" || return 1
    : > "$snapshot/revision.present" || return 1
  fi
  if [ "$HOST_CONFIG_OWNER" = release ] && [ -f "$CADDYFILE_PATH" ]; then
    cp -p "$CADDYFILE_PATH" "$snapshot/Caddyfile" || return 1
    : > "$snapshot/caddy.present" || return 1
  fi

  for unit in "${APP_UNIT_FILES[@]}"; do
    relative="$unit"
    if [ -f "$SYSTEMD_UNIT_DIR/$relative" ]; then
      mkdir -p "$snapshot/units/$(dirname "$relative")" || return 1
      cp -p "$SYSTEMD_UNIT_DIR/$relative" "$snapshot/units/$relative" || return 1
    fi
  done
  relative="caddy.service.d/nullsink-drain.conf"
  if [ "$HOST_CONFIG_OWNER" = release ] && [ -f "$SYSTEMD_UNIT_DIR/$relative" ]; then
    mkdir -p "$snapshot/units/$(dirname "$relative")" || return 1
    cp -p "$SYSTEMD_UNIT_DIR/$relative" "$snapshot/units/$relative" || return 1
  fi

  for component in ledger proxy payments nsk; do
    target="$(readlink "$NULLSINK_BINARY_DIR/current-$component" 2>/dev/null || true)"
    printf '%s\n' "$target" > "$snapshot/binaries/$component.target" || return 1
    if [ -n "$target" ]; then
      snapshot_safe_target "$target" || {
        echo "    !! unsafe current-$component target: $target" >&2
        return 1
      }
      [ -f "$NULLSINK_BINARY_DIR/$target" ] || return 1
      cp -p "$NULLSINK_BINARY_DIR/$target" "$snapshot/binaries/$component" || return 1
    fi
  done
  if [ -f "$NSK_WRAPPER_PATH" ]; then
    cp -p "$NSK_WRAPPER_PATH" "$snapshot/nsk-wrapper" || return 1
    : > "$snapshot/nsk-wrapper.present" || return 1
  fi

  target="$(readlink "$webbase/current-web" 2>/dev/null || true)"
  printf '%s\n' "$target" > "$snapshot/web.target" || return 1
  if [ -n "$target" ]; then
    snapshot_safe_target "$target" || { echo "    !! unsafe current-web target: $target" >&2; return 1; }
    [ -d "$webbase/$target" ] || return 1
    cp -a "$webbase/$target" "$snapshot/web-current" || return 1
    : > "$snapshot/web.present" || return 1
  fi
  if [ ! -f "$SERVICE_ISOLATION_FINALIZED_MARKER" ]; then
    : > "$snapshot/sidecars-may-mutate" || return 1
  fi

  : > "$snapshot/runtime-state" || return 1
  for unit in "${DEPLOY_RUNTIME_UNITS[@]}"; do
    [ "$HOST_CONFIG_OWNER" != ansible-v1 ] || [ "$unit" != caddy ] || continue
    case "$unit" in
      status-check.timer|backup.timer)
        # Full rollback uses this snapshot, while pre-activation cleanup uses the later admission capture.
        # Neither may turn a failed query into permission to leave a formerly active timer disabled.
        deadline=$((SECONDS + 20))
        state="$(bounded_control_systemctl "$deadline" show "$unit" --property=UnitFileState --value --no-pager)" || return 1
        case "$state" in
          enabled) enabled=1 ;;
          disabled) enabled=0 ;;
          *) echo "!! cannot snapshot $unit with UnitFileState '${state:-<empty>}'" >&2; return 1 ;;
        esac
        state="$(bounded_control_systemctl "$deadline" show "$unit" --property=ActiveState --value --no-pager)" || return 1
        case "$state" in
          active) active=1 ;;
          inactive) active=0 ;;
          *) echo "!! cannot snapshot $unit with ActiveState '${state:-<empty>}'" >&2; return 1 ;;
        esac
        ;;
      *)
        if systemctl is-enabled --quiet "$unit" 2>/dev/null; then enabled=1; else enabled=0; fi
        if systemctl is-active --quiet "$unit" 2>/dev/null; then active=1; else active=0; fi
        ;;
    esac
    printf '%s %s %s\n' "$unit" "$enabled" "$active" >> "$snapshot/runtime-state" || return 1
  done
}

restore_release_snapshot() {  # $1=snapshot $2=webbase $3=attempted tag — binaries, wrapper, and UI first
  local snapshot="$1" webbase="$2" attempted_tag="$3" component target failed=0 web_failed=0 current
  local rollback_staging displaced
  for component in ledger proxy payments nsk; do
    target="$(sed -n '1p' "$snapshot/binaries/$component.target" 2>/dev/null || true)"
    current="$NULLSINK_BINARY_DIR/current-$component"
    if [ -n "$target" ]; then
      if ! snapshot_safe_target "$target"; then failed=1; continue; fi
      if ! install -m755 "$snapshot/binaries/$component" "$NULLSINK_BINARY_DIR/$target"; then failed=1; fi
      if ! ln -sfn "$target" "$current"; then failed=1; fi
    elif [ "$component" = nsk ]; then
      rm -f "$current" || failed=1
    fi
  done
  if [ -f "$snapshot/nsk-wrapper.present" ]; then
    install -m755 "$snapshot/nsk-wrapper" "$NSK_WRAPPER_PATH" || failed=1
  else
    rm -f "$NSK_WRAPPER_PATH" || failed=1
  fi

  target="$(sed -n '1p' "$snapshot/web.target" 2>/dev/null || true)"
  if [ -f "$snapshot/web.present" ] && [ -n "$target" ]; then
    if ! snapshot_safe_target "$target"; then
      web_failed=1
    else
      # Start from the exact old root, then carry forward assets referenced by HTML cached from the failed new
      # release. This is the same immutable merge gate used on forward activation. Build completely before
      # displacing either root; a collision/failure cannot move current-web.
      rollback_staging="$webbase/.web-$attempted_tag.rollback.new"
      displaced="$snapshot/displaced-web"
      rm -rf "$rollback_staging" || web_failed=1
      if ! cp -a "$snapshot/web-current" "$rollback_staging"; then web_failed=1; fi
      if [ "$web_failed" -eq 0 ] && ! merge_retained_client_assets "$webbase" "$rollback_staging"; then web_failed=1; fi
      if [ "$web_failed" -eq 0 ] && ! normalize_client_ui_permissions "$rollback_staging"; then web_failed=1; fi
      if [ "$web_failed" -eq 0 ]; then
        if [ -e "$webbase/$target" ] || [ -L "$webbase/$target" ]; then
          if [ ! -e "$displaced" ] && [ ! -L "$displaced" ]; then
            mv "$webbase/$target" "$displaced" || web_failed=1
          else
            rm -rf "${webbase:?}/$target" || web_failed=1
          fi
        fi
      fi
      if [ "$web_failed" -eq 0 ] && ! mv "$rollback_staging" "$webbase/$target"; then
        web_failed=1
        [ ! -e "$displaced" ] || mv "$displaced" "$webbase/$target" || true
      fi
      if [ "$web_failed" -eq 0 ] && ! ln -sfn "$target" "$webbase/current-web"; then web_failed=1; fi
    fi
  else
    rm -f "$webbase/current-web" || web_failed=1
  fi
  rm -rf "$webbase/web-$attempted_tag.new" || web_failed=1
  [ "$web_failed" -eq 0 ] || failed=1
  return "$failed"
}

restore_deploy_tree_snapshot() {  # $1=snapshot $2=appdir — atomic enough for parsed-in-memory deploy.sh
  local snapshot="$1" appdir="$2" staging="$2/.deploy.rollback.new"
  load_host_config_owner || return 1
  if [ "$HOST_CONFIG_OWNER" = ansible-v1 ]; then
    require_host_config_contract "$snapshot/deploy" || return 1
  fi
  rm -rf "$staging" || return 1
  if [ -f "$snapshot/deploy.present" ]; then
    cp -a "$snapshot/deploy" "$staging" || return 1
    rm -rf "$appdir/deploy" || { rm -rf "$staging"; return 1; }
    mv "$staging" "$appdir/deploy" || return 1
  else
    rm -rf "$appdir/deploy" || return 1
  fi
  if [ -f "$snapshot/revision.present" ]; then
    install -m644 "$snapshot/REVISION" "$appdir/REVISION" || return 1
  else
    rm -f "$appdir/REVISION" || return 1
  fi
}

restore_unit_snapshot() {  # $1=snapshot — exact bytes or exact prior absence, then daemon-reload
  local snapshot="$1" relative failed=0
  load_host_config_owner || return 1
  for relative in "${APP_UNIT_FILES[@]}" caddy.service.d/nullsink-drain.conf; do
    [ "$HOST_CONFIG_OWNER" != ansible-v1 ] || [ "$relative" != caddy.service.d/nullsink-drain.conf ] || continue
    if [ -f "$snapshot/units/$relative" ]; then
      mkdir -p "$SYSTEMD_UNIT_DIR/$(dirname "$relative")" || { failed=1; continue; }
      install -m644 "$snapshot/units/$relative" "$SYSTEMD_UNIT_DIR/$relative" || failed=1
    else
      rm -f "$SYSTEMD_UNIT_DIR/$relative" || failed=1
    fi
  done
  systemctl daemon-reload || failed=1
  return "$failed"
}

restore_caddy_snapshot() {  # $1=snapshot — validate prior bytes before replacing the live edge config
  local snapshot="$1" domain candidate directory failed=0
  load_host_config_owner || return 1
  [ "$HOST_CONFIG_OWNER" = release ] || return 0
  if [ ! -f "$snapshot/caddy.present" ]; then
    rm -f "$CADDYFILE_PATH"
    return
  fi
  directory="$(dirname "$CADDYFILE_PATH")"
  candidate="$(mktemp "$directory/.Caddyfile.rollback.XXXXXX")" || return 1
  install -m644 "$snapshot/Caddyfile" "$candidate" || { rm -f "$candidate"; return 1; }
  domain="$(env_val_from "$MONITOR_ENV_FILE" NULLSINK_DOMAIN)"
  if ! NULLSINK_DOMAIN="$domain" caddy validate --adapter caddyfile --config "$candidate" >/dev/null 2>&1; then
    echo "    !! retained Caddyfile failed validation; live config left untouched" >&2
    rm -f "$candidate"
    return 1
  fi
  mv -f "$candidate" "$CADDYFILE_PATH" || failed=1
  return "$failed"
}

restore_runtime_snapshot() {  # $1=snapshot — Caddy, app services, then timers, preserving enabled+active state
  local snapshot="$1" unit enabled active failed=0
  local active_app=() active_timers=() active_sidecars=() caddy_active=0
  load_host_config_owner || return 1
  while read -r unit enabled active; do
    [ -n "$unit" ] || continue
    [ "$HOST_CONFIG_OWNER" != ansible-v1 ] || [ "$unit" != caddy ] || continue
    if [ "$enabled" -eq 1 ]; then systemctl enable "$unit" || failed=1; else systemctl disable "$unit" || failed=1; fi
    case "$unit" in
      "$LEDGER_UNIT"|"$PROXY_UNIT"|"$PAYMENTS_UNIT") [ "$active" -eq 0 ] || active_app+=("$unit") ;;
      caddy) caddy_active="$active" ;;
      status-check.timer|backup.timer) [ "$active" -eq 0 ] || active_timers+=("$unit") ;;
      monero-wallet-rpc|tinfoil-proxy) [ "$active" -eq 0 ] || active_sidecars+=("$unit") ;;
    esac
  done < "$snapshot/runtime-state"

  if [ "$HOST_CONFIG_OWNER" = release ]; then
    if [ "$caddy_active" -eq 1 ]; then
      if systemctl is-active --quiet caddy 2>/dev/null; then systemctl reload caddy || failed=1; else systemctl start caddy || failed=1; fi
    else
      systemctl stop caddy || failed=1
    fi
  fi
  systemctl stop "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT" || failed=1
  [ "${#active_app[@]}" -eq 0 ] || systemctl start "${active_app[@]}" || failed=1
  if [ -f "$snapshot/sidecars-may-mutate" ]; then
    systemctl stop monero-wallet-rpc tinfoil-proxy || failed=1
    [ "${#active_sidecars[@]}" -eq 0 ] || systemctl start "${active_sidecars[@]}" || failed=1
  fi
  systemctl stop status-check.timer backup.timer || failed=1
  [ "${#active_timers[@]}" -eq 0 ] || systemctl start "${active_timers[@]}" || failed=1
  CONTROL_TIMERS_SUSPENDED=0
  CONTROL_TIMERS_WERE_ACTIVE=()
  return "$failed"
}

quiesce_release_runtime_for_restore() {
  # Stop root one-shots before replacing the deploy tree they execute, and stop the three app processes before
  # restoring their executable bytes and unit definitions. Continue even if one stop fails; the single rollback
  # pipeline still attempts every independent restoration step and reports the aggregate failure.
  local failed=0
  systemctl stop status-check.timer backup.timer || failed=1
  systemctl stop status-check.service backup.service nullsink-bitcoin-label-export.service || failed=1
  systemctl stop "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT" || failed=1
  return "$failed"
}

restore_complete_deploy_snapshot() {  # $1=snapshot $2=appdir $3=webbase $4=attempted tag
  # The sole restoration pipeline. Do not short-circuit: one failed step must not prevent later independent
  # state from being recovered. The caller retains the snapshot regardless of this return value.
  local snapshot="$1" appdir="$2" webbase="$3" attempted_tag="$4" failed=0
  load_host_config_owner || return 1
  if [ "$HOST_CONFIG_OWNER" = ansible-v1 ]; then
    require_running_host_config_contract || return 1
    require_host_config_contract "$snapshot/deploy" || return 1
  fi
  quiesce_release_runtime_for_restore || failed=1
  restore_release_snapshot "$snapshot" "$webbase" "$attempted_tag" || failed=1
  restore_deploy_tree_snapshot "$snapshot" "$appdir" || failed=1
  rm -rf -- "$appdir/.deploy-$attempted_tag.new" || failed=1
  restore_unit_snapshot "$snapshot" || failed=1
  restore_caddy_snapshot "$snapshot" || failed=1
  restore_runtime_snapshot "$snapshot" || failed=1
  health_ok_previous_release "$snapshot" || failed=1
  return "$failed"
}

env_val_from() { grep -E "^$2=" "$1" 2>/dev/null | tail -n1 | cut -d= -f2- || true; }
proxy_port()    { local p; p="$(env_val_from "$PROXY_ENV_FILE" PORT)"; echo "${p:-8080}"; }
payments_port() { local p; p="$(env_val_from "$PAYMENTS_ENV_FILE" PAYMENTS_PORT)"; echo "${p:-8081}"; }

prepare_service_isolation() { "$APP_DIR/deploy/migrate-service-isolation.sh" --prepare; }
prepare_ledger_topology() {
  local group user
  for group in nullsink-ledger-read nullsink-ledger-proxy; do
    getent group "$group" >/dev/null 2>&1 || groupadd --system "$group"
  done
  if ! id nullsink-ledger >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin \
      --gid nullsink-ledger-read nullsink-ledger
  fi
  usermod -g nullsink-ledger-read nullsink-ledger
  usermod -a -G nullsink-ledger-proxy nullsink-proxy
  for user in nullsink nullsink-backup; do
    usermod -a -G nullsink-ledger-read "$user"
  done
  install -d -o nullsink-ledger -g nullsink-ledger-read -m 0750 /var/lib/nullsink-ledger
  if [ ! -f /etc/nullsink-ledger-extraction.finalized ]; then
    install -o root -g root -m 0600 /dev/null /etc/nullsink-ledger-extraction.finalized
    printf '%s\n' 'finalized=1' > /etc/nullsink-ledger-extraction.finalized
  fi
}
activate_isolation_sidecars() {
  [ -f /etc/nullsink-service-isolation.finalized ] && return 0
  if [ -d /var/lib/nullsink-wallet ]; then
    chown -R nullsink-payments:nullsink-payments-read /var/lib/nullsink-wallet
    chmod -R go-rwx /var/lib/nullsink-wallet
  fi
  if [ -f /etc/monero-wallet-rpc.env ]; then
    chown root:root /etc/monero-wallet-rpc.env
    chmod 0600 /etc/monero-wallet-rpc.env
  fi
  if [ -d /var/lib/tinfoil-proxy ]; then
    chown -R nullsink-proxy:nullsink-proxy-read /var/lib/tinfoil-proxy
    chmod -R go-rwx /var/lib/tinfoil-proxy
  fi
}
restart_isolation_sidecars() {
  [ -f /etc/nullsink-service-isolation.finalized ] && return 0
  local unit active_units=()
  for unit in tinfoil-proxy monero-wallet-rpc; do
    systemctl is-active --quiet "$unit" 2>/dev/null && active_units+=("$unit")
  done
  # Stop legacy-uid processes while they still own their state. In particular, monero-wallet-rpc saves its
  # view-only wallet during SIGTERM; chowning first makes that final save fail before the isolated restart.
  [ "${#active_units[@]}" -eq 0 ] || systemctl stop "${active_units[@]}"
  activate_isolation_sidecars
  [ "${#active_units[@]}" -eq 0 ] || systemctl start "${active_units[@]}"
}

health_ok() {  # $1=port $2=optional expected version — poll /healthz for up to HEALTH_TIMEOUT (default 60) s
  # /healthz is localhost-only (Caddy never routes it). Both services serve it on their own port.
  local port="$1" expected="${2:-}" waited=0 response
  while [ "$waited" -lt "${HEALTH_TIMEOUT:-60}" ]; do
    if response="$(curl -fsS --max-time 3 "http://127.0.0.1:$port/healthz" 2>/dev/null)" \
      && { [ -z "$expected" ] || [ "$response" = "ok $expected" ]; }; then
      return 0
    fi
    sleep 2; waited=$((waited + 2))
  done
  return 1
}

health_ok_app() {  # $1=optional expected version — ledger readiness plus both public service health endpoints.
  local expected="${1:-}"
  systemctl is-active --quiet "$LEDGER_UNIT" \
    && [ -S /run/nullsink-ledger/proxy.sock ] \
    && [ -S /run/nullsink-credit/credit.sock ] \
    && health_ok "$(proxy_port)" "$expected" \
    && health_ok "$(payments_port)" "$expected"
}

edge_fetch() {  # $1=origin-relative path $2=output — fetch through Caddy, never directly from the webroot
  local path="$1" output="$2" base domain
  base="${EDGE_HEALTH_BASE_URL:-}"
  if [ -z "$base" ]; then
    # Infrastructure owns only this assignment. Read it as data, never source the secret-bearing file.
    base="$(env_val_from "$MONITOR_ENV_FILE" EDGE_HEALTH_BASE_URL)"
    if [ -n "$base" ] || grep -q '^EDGE_HEALTH_BASE_URL=' "$MONITOR_ENV_FILE" 2>/dev/null; then
      if [ "${base%/}" != http://127.0.0.1:8083 ]; then
        echo "    !! invalid EDGE_HEALTH_BASE_URL in monitor configuration; expected local private-origin probe" >&2
        return 1
      fi
    fi
  fi
  if [ -n "$base" ]; then
    base="${base%/}"
    if [ "$base" = http://127.0.0.1:8083 ]; then
      curl -fsS --max-time 5 --noproxy '*' -o "$output" "$base$path"
    else
      # Preserve ordinary proxy handling for an explicit remote override.
      curl -fsS --max-time 5 -o "$output" "$base$path"
    fi
    return
  fi
  domain="$(env_val_from "$MONITOR_ENV_FILE" NULLSINK_DOMAIN)"
  [ -n "$domain" ] || {
    echo "    !! NULLSINK_DOMAIN is unset; cannot health-check local Caddy" >&2
    return 1
  }
  case "$domain" in
    *://*|*/*)
      echo "    !! NULLSINK_DOMAIN must be a hostname, got $domain" >&2
      return 1
      ;;
  esac
  # Resolve the configured TLS hostname to loopback. This exercises the real Caddy listener, certificate,
  # route, headers, current-web symlink, and file server without depending on DNS hairpin behavior.
  curl -fsS --max-time 5 --noproxy "$domain" --resolve "$domain:443:127.0.0.1" \
    -o "$output" "https://$domain$path"
}

health_ok_rails_once() {
  local tmp result=1
  tmp="$(mktemp)" || return 1
  if edge_fetch /rails "$tmp" >/dev/null 2>&1 && [ -s "$tmp" ]; then
    result=0
  fi
  rm -f -- "$tmp"
  return "$result"
}

health_ok_rails() {  # Poll the local Caddy payment route before exposing its dependent UI.
  local waited=0 timeout="${HEALTH_TIMEOUT:-60}"
  while [ "$waited" -lt "$timeout" ]; do
    health_ok_rails_once && return 0
    waited=$((waited + 2))
    [ "$waited" -ge "$timeout" ] || sleep 2
  done
  return 1
}

health_ok_web_document_once() {  # $1=path $2=require local JS (0/1); always fetch referenced local JS/CSS
  local document_path="$1" require_js="${2:-0}" tmp assignment ref clean request_path base_path found_js=0 failed=0
  tmp="$(mktemp -d)" || return 1
  if ! edge_fetch "$document_path" "$tmp/document.html" >/dev/null 2>&1 || [ ! -s "$tmp/document.html" ]; then
    rm -rf "$tmp"
    return 1
  fi
  base_path="${document_path%/*}/"
  [ "$base_path" != "//" ] || base_path=/
  while IFS= read -r assignment; do
    ref="${assignment#*=}"
    ref="${ref:1:${#ref}-2}"
    case "$ref" in
      //* ) continue ;;
    esac
    if [[ "$ref" =~ ^[A-Za-z][A-Za-z0-9+.-]*: ]]; then continue; fi
    clean="${ref%%\#*}"
    clean="${clean%%\?*}"
    case "$clean" in
      /*.js|/*.css) request_path="$ref" ;;
      *.js|*.css) request_path="$base_path$ref" ;;
      *) continue ;;
    esac
    case "$clean" in *.js) found_js=1 ;; esac
    if ! edge_fetch "$request_path" "$tmp/module.js" >/dev/null 2>&1 || [ ! -s "$tmp/module.js" ]; then
      failed=1
    fi
  done < <(grep -Eo "(src|href)=(\"[^\"]+\"|'[^']+')" "$tmp/document.html" || true)
  rm -rf "$tmp"
  [ "$failed" -eq 0 ] && { [ "$require_js" -eq 0 ] || [ "$found_js" -eq 1 ]; }
}

health_ok_web_document() {  # $1=path $2=require JS — poll like the service probes
  local path="$1" require_js="${2:-0}" waited=0 timeout="${HEALTH_TIMEOUT:-60}"
  while [ "$waited" -lt "$timeout" ]; do
    health_ok_web_document_once "$path" "$require_js" && return 0
    waited=$((waited + 2))
    [ "$waited" -ge "$timeout" ] || sleep 2
  done
  return 1
}

health_ok_release_web() {  # $1=target release tag — gate the UI contract that release actually ships
  local contract
  contract="$(client_ui_contract_for_tag "$1")" || return 1
  case "$contract" in
    canonical) health_ok_web_document /fund/ 1 ;;
    legacy) health_ok_web_document / 0 ;;
    *) return 1 ;;
  esac
}

health_ok_previous_release() {  # $1=snapshot — canonical predecessor or legacy first-cutover root
  health_ok_app || return 1
  # Always use the historical root contract, even when a predecessor happened to expose /fund/. Requiring the
  # new canonical route would make the first canonical cutover impossible to roll back. Local JS/CSS referenced
  # by the restored root are still fetched through its restored Caddyfile.
  health_ok_web_document / 0
}
