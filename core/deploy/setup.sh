#!/usr/bin/env bash
# Bootstrap nullsink on a fresh Ubuntu box. Run as root: `bash setup.sh`.
# Broad host setup for the configured release; use deploy.sh for routine application releases.
set -euo pipefail

# Quiet, non-interactive apt: skip needrestart's repeated "Scanning processes…" blocks + any prompts.
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1

# Runs AS ROOT. The box runs compiled services, optional read-only nsk, and deploy scripts; setup fetches
# verified release assets via plain curl — no gh, auth, source tree, or Bun.
APP_DIR="/opt/nullsink"
PROXY_ENV_FILE="/etc/nullsink-proxy.env"
PAYMENTS_ENV_FILE="/etc/nullsink-payments.env"
BACKUP_ENV_FILE="/etc/nullsink-backup.env"
MONITOR_ENV_FILE="/etc/nullsink-monitor.env"
LEGACY_ENV_FILE="/etc/nullsink.env"
WEB_BASE="/var/www/nullsink"   # base for the versioned client UI ($WEB_BASE/web-<tag> + current-web symlink)
DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/run/lock/nullsink-deploy.lock}"

# Shared "apply repo config" library (install_units + health_ok + the three app-unit names), also sourced by
# deploy.sh so the unit-install allowlist is one source of truth across bootstrap + redeploy.
# shellcheck source=deploy/lib.sh
source "$(dirname "$0")/lib.sh"

# Read ownership under the same lock as releases and infrastructure adoption, before changing host state.
command -v flock >/dev/null 2>&1 || {
  echo "!! flock is required (normally provided by util-linux)" >&2
  exit 2
}
exec 9>"$DEPLOY_LOCK_FILE"
flock -n 9 || { echo "!! another nullsink deployment or configuration operation is already running" >&2; exit 2; }
load_host_config_owner || exit 1
if [ "$HOST_CONFIG_OWNER" != release ]; then
  echo "!! host configuration is owned by $HOST_CONFIG_OWNER; use the infrastructure owner instead of setup.sh" >&2
  exit 1
fi

# --- Output: numbered, colorized (tty only) section headers + a collected "next steps" checklist ---
if [ -t 1 ]; then _b=$'\e[1m'; _c=$'\e[1;36m'; _g=$'\e[1;32m'; _y=$'\e[1;33m'; _z=$'\e[0m'; else _b=''; _c=''; _g=''; _y=''; _z=''; fi
_step=0
step() { _step=$((_step + 1)); printf '\n%s>>> [%d] %s%s\n' "$_c" "$_step" "$1" "$_z"; }
note() { printf '%s    !! %s%s\n' "$_y" "$1" "$_z"; }   # an inline warning / info line
PENDING=()
todo() { PENDING+=("$1"); note "$1"; }                  # inline warning AND add to the end-of-run checklist

# --- Pinned external toolchain (bump deliberately) ---
# nullsink app release: the GitLab Release tag whose self-contained binary the box runs (signature- and
# checksum-verified + activated by install_binary). AUTO-BUMPED in the generated release MR by
# .gitlab/scripts/prepare-release.ts so a fresh bootstrap installs the current release without a manual edit.
# deploy/deploy.sh <tag> rolls an existing box to any tag. Env-overridable so a re-run can pin a specific
# release WITHOUT editing this file (and without downgrading a box already past the default):
# `sudo env RELEASE_TAG=vX.Y.Z deploy/setup.sh` — e.g. adding a setup-only component (the tinfoil-proxy
# attestation sidecar) onto a newer box, or staging an RC.
RELEASE_TAG="${RELEASE_TAG:-v1.32.0}"
# All external dependency pins and verified installers live in lib.sh. setup.sh uses them for bootstrap;
# upgrade-component.sh uses the same definitions for narrow day-two upgrades, so the two paths cannot drift.
# --- Env/rail helpers. ---
rail_active() {  # $1=rail — true if listed in PAY_RAILS (or legacy PAY_RAIL) in the payments env
  [ -f "$PAYMENTS_ENV_FILE" ] || return 1
  local rails
  rails="$(grep -E '^(PAY_RAILS|PAY_RAIL)=' "$PAYMENTS_ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
  case ",${rails// /}," in *",$1,"*) return 0 ;; *) return 1 ;; esac
}
proxy_disabled() {  # true if the env sets MONERO_PROXY_ARG empty (direct/clearnet node, no Tor — e.g. staging)
  [ -f /etc/monero-wallet-rpc.env ] && grep -qE '^MONERO_PROXY_ARG=[[:space:]]*$' /etc/monero-wallet-rpc.env
}
tinfoil_active() {  # true if a REAL TINFOIL_API_KEY is set in the proxy env
  [ -f "$PROXY_ENV_FILE" ] || return 1
  local k
  k="$(grep -E '^TINFOIL_API_KEY=' "$PROXY_ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
  [ -n "$k" ] && [ "$k" != "tk_..." ] && [ "$k" != "replace-me" ]
}
bitcoin_rpc_is_configured() {  # the Bitcoin rail requires an explicit HTTP(S) wallet endpoint
  local url
  url="$(grep -E '^BITCOIN_RPC_URL=' "$PAYMENTS_ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  case "$url" in
    http://*|https://*) return 0 ;;
    *) return 1 ;;
  esac
}
# Establish verification prerequisites before package or host configuration changes. The helper and
# cosign must come from the operator's reviewed bootstrap procedure, not this release download.
require_release_verifier || exit 1

step "Installing system packages"
apt-get update -qq
# sqlite3 CLI: required by deploy/backup.sh, restore.sh and the status-check integrity probe (the APP uses
# bun:sqlite, an embedded engine — the CLI is a separate package). age: encrypted off-box backups.
# bzip2: the Monero CLI .tar.bz2 bundle. curl: fetches the public Release assets (binaries + tarballs).
apt-get install -y -qq curl bzip2 sqlite3 age python3

step "Configuring unattended SECURITY upgrades (no auto-reboot)"
# Deterministic patching instead of inheriting whatever the base image enables. Ubuntu's shipped
# 50unattended-upgrades is already security-pocket-only; we add the package, turn on the daily
# update+upgrade timers, and FORCE no automatic reboot (payment box — reboots are operator-scheduled).
apt-get install -y -qq unattended-upgrades
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
cat > /etc/apt/apt.conf.d/51nullsink-no-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "false";
EOF

step "Installing the deploy tree to $APP_DIR (release tarball)"
# Fetch+verify+extract the release's deploy tarball instead of git-cloning source (source-free box).
# SELF-OVERWRITE GUARD: setup.sh is itself run from $APP_DIR/deploy (per the bootstrap procedure),
# so re-extracting over it mid-run could splice the executing script. When already running from $APP_DIR the
# operator just extracted the tree, so skip the re-fetch. (deploy.sh re-fetches inside its terminal
# deploy_binary function, which is already parsed into memory + exits, so it has no such hazard.)
if [ "$(realpath "$(dirname "$0")/.." 2>/dev/null)" = "$APP_DIR" ]; then
  note "running from $APP_DIR/deploy — using the already-extracted deploy tree (no re-fetch)"
elif install_deploy_tree "$RELEASE_TAG" "$APP_DIR"; then
  :
else
  todo "deploy tree not installed (check network/tag + re-run) — backup/status-check/alert units can't run until $APP_DIR/deploy exists"
fi
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"
chmod +x "$APP_DIR"/deploy/*.sh   # status-check.sh + alert.sh + backup.sh are run by systemd; keep the exec bit

step "Preparing isolated service identities, environments, and state"
FRESH_ENV=0
[ -f "$PROXY_ENV_FILE" ] || [ -f "$LEGACY_ENV_FILE" ] || FRESH_ENV=1
if [ ! -f /etc/nullsink-service-isolation.prepared ] \
  && { [ -f /var/lib/nullsink/balances.db ] || [ -f /var/lib/nullsink/pending.db ]; }; then
  echo "    Existing billing state requires an explicit, quiet-window migration. No units were changed."
  echo "    Review and run: $APP_DIR/deploy/migrate-service-isolation.sh --prepare"
  echo "    Then rerun setup.sh."
  exit 1
fi
# Fresh boxes provision the steady ledger identity directly. An existing payments database without its ledger
# peer is an older topology; v1.14.0 is the permanent migration bridge and must be finalized first.
if [ -f /var/lib/nullsink-payments/pending.db ] \
  && [ ! -f /var/lib/nullsink-ledger/balances.db ]; then
  echo "    Existing billing state does not use the supported three-service layout; ledger provisioning was not started." >&2
  echo "    Complete and finalize the v1.14.0 ledger extraction before installing a newer release." >&2
  exit 1
fi
prepare_service_isolation
prepare_ledger_topology

if rail_active bitcoin && ! bitcoin_rpc_is_configured; then
  echo "    Bitcoin rail requires BITCOIN_RPC_URL to be an explicit HTTP(S) wallet endpoint." >&2
  exit 1
fi

# Attestation: when the Tinfoil rail is active and TINFOIL_BASE_URL is UNSET, default it to the local verifying proxy
# (the real upgrade path — the earlier template never wrote this line). Any EXPLICIT value is respected and
# survives re-runs — there's no self-reverting flip of a value the operator can see: http://127.0.0.1:3301 routes
# through the attesting proxy; the public endpoint forwards directly (unverified) and is flagged each run. Done
# here, BEFORE the app (re)start below, so the app reads the value; the proxy itself is installed + started in its
# own step further down (also before the app restart). Root may append; service identities cannot modify the
# root-owned environment files that systemd reads before dropping privileges.
if tinfoil_active; then
  _tbu="$(grep -E '^TINFOIL_BASE_URL=' "$PROXY_ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
  if [ -z "$_tbu" ]; then
    { echo "# Tinfoil enclave attestation: the local verifying proxy (tinfoil-proxy.service). Set to"
      echo "# https://inference.tinfoil.sh to forward directly, WITHOUT attestation (respected on re-runs)."
      echo "TINFOIL_BASE_URL=http://127.0.0.1:3301"
    } >> "$PROXY_ENV_FILE"
    chmod 0600 "$PROXY_ENV_FILE"
    note "TINFOIL_BASE_URL defaulted to the local attesting proxy (http://127.0.0.1:3301)"
  elif [ "$_tbu" = "http://127.0.0.1:3301" ]; then
    : # already routing through the local proxy — nothing to do
  else
    note "TINFOIL_BASE_URL=$_tbu — Tinfoil is forwarding UNVERIFIED (not via the attesting proxy); set it to http://127.0.0.1:3301 to enable attestation"
  fi
fi

step "Installing systemd units"
# Install only the explicit app-box unit allowlist shared with deploy.sh. Other host roles are separate
# release artifacts and cannot enter this box through a broad unit glob.
install_units
# Fresh boxes have no sidecar state; migrations transition any existing wallet/verifier state only now, when
# the isolated units are about to activate. The reversible preparation phase never changes these permissions.
activate_isolation_sidecars

step "Installing the app binaries (pinned release)"
# Fetch+verify+activate the pinned ledger, proxy, and payments binaries (one release, deployed in lockstep).
# Guarded: a failure here (network down, or the release missing) must NOT abort the rest of the
# bootstrap — the box still gets units/edge/firewall; finish the binary install after. The units won't start
# until the binaries are in place (next step warns/continues).
if install_binary "$RELEASE_TAG"; then
  :
else
  todo "app binaries not installed (re-run, or run: sudo deploy/deploy.sh $RELEASE_TAG) — $LEDGER_UNIT/$PROXY_UNIT/$PAYMENTS_UNIT won't start until they're in place"
fi

step "Installing the client UI (pinned release)"
# Fetch+verify+activate the pinned release's UI into the versioned webroot ($WEB_BASE/web-<tag> + a current-web
# symlink); the Caddyfile serves {$NULLSINK_WEBROOT:/var/www/nullsink/current-web}. Guarded like the binary above.
if install_client_ui "$RELEASE_TAG" "$WEB_BASE"; then
  :
else
  todo "client UI not installed (re-run, or run: sudo deploy/deploy.sh $RELEASE_TAG) — Caddy 404s the site until $WEB_BASE/current-web exists"
fi

step "Configuring tinfoil-proxy (enclave attestation sidecar)"
# Install + enable the local verifying proxy when the Tinfoil rail is active, BEFORE the app (re)start below so
# the app's first Tinfoil request reaches a ready proxy (and the flipped TINFOIL_BASE_URL resolves). The unit
# was refreshed by install_units above. GUARDED like the binary install: a transient Tinfoil release fetch
# failure must NOT abort the bootstrap — Tinfoil simply fails closed until it's installed; OpenAI/Anthropic are
# unaffected. For an already installed, healthy proxy, review the pin in the installed lib.sh and run
# upgrade-component.sh tinfoil. deploy.sh refreshes the unit but does not upgrade the sidecar binary.
if tinfoil_active; then
  if install_verified_tinfoil_proxy; then
    systemctl enable tinfoil-proxy
    systemctl restart tinfoil-proxy   # restart so a unit/binary change takes effect
  else
    todo "tinfoil-proxy not installed (network/release issue; re-run setup.sh) — Tinfoil requests fail closed until it's up; OpenAI/Anthropic unaffected"
  fi
else
  echo "    skip tinfoil-proxy (TINFOIL_API_KEY not set — Tinfoil rail inactive)"
fi

step "Installing systemd services"
# Each unit's ExecStart points at its versioned binary through current-{ledger,proxy,payments}.
enable_app_units
# The proxy env EXISTING isn't the same as it being CONFIGURED. On a re-run we (re)start so the
# buy-rail poller runs — but if ANTHROPIC_API_KEY is still the placeholder, WARN: the box boots and the rails
# work, yet /v1/messages will 401 until a real Anthropic key is set (or run OpenAI-only via OPENAI_API_KEY —
# at least one provider key is required for nullsink-proxy to boot). A freshly templated env is left for the
# operator to fill; nullsink-payments would start fine, but there's no reason to run half the app.
if [ "$FRESH_ENV" -eq 0 ]; then
  restart_app
  if ! health_ok_app; then
    echo "    Ledger readiness or app health failed." >&2
    exit 1
  fi
  _akey="$(grep -E '^ANTHROPIC_API_KEY=' "$PROXY_ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  if [ -z "$_akey" ] || [ "$_akey" = replace-me ]; then
    todo "ANTHROPIC_API_KEY is still the placeholder in $PROXY_ENV_FILE — the app runs (buy rails OK) but /v1/messages will 401 until you set a real Anthropic key (or use OPENAI_API_KEY for OpenAI-only), then restart all three app units together"
  fi
else
  todo "Edit $PROXY_ENV_FILE (set at least one provider key), then start $LEDGER_UNIT $PROXY_UNIT $PAYMENTS_UNIT"
fi

step "Configuring monero-wallet-rpc (XMR buy-rail watcher)"
# The unit was refreshed by install_units above. Only enable/start it once its view-only wallet AND
# node env exist — without them it would crash-loop.
# Install the wallet binaries (rpc watcher + cli) when the XMR rail is active, BEFORE the
# wallet-exists check below — creating the view-only wallet needs monero-wallet-cli.
if rail_active monero; then
  install_verified_monero_wallet
  # Tor is only needed when the watcher proxies node traffic through it (the default, for an .onion node).
  # Skip it when the operator disabled the proxy (MONERO_PROXY_ARG= → a direct/clearnet node, e.g. staging).
  # Installed here (not gated on the wallet existing) so a manual `enable --now monero-wallet-rpc` works too.
  xmr_dropin="/etc/systemd/system/monero-wallet-rpc.service.d/staging-clearnet.conf"
  if proxy_disabled; then
    note "MONERO_PROXY_ARG is empty — direct node connection, skipping Tor"
    # The unit hardens egress to localhost only (IPAddressDeny=any) — correct for the Tor default (the node is
    # reached via the LOCAL SOCKS proxy), but that filter BLOCKS a direct clearnet node (non-localhost), so the
    # watcher would loop on "no connection to daemon". Reset the filter via a drop-in; the base unit stays
    # prod-hardened and PROD (Tor + .onion node) never reaches this branch.
    install -d -m 755 "$(dirname "$xmr_dropin")"
    cat > "$xmr_dropin" <<'EOF'
[Service]
# Written by setup.sh because MONERO_PROXY_ARG is empty (direct/clearnet node, no Tor). The base unit's
# localhost-only IP filter would block a non-localhost node; reset both lists here.
IPAddressDeny=
IPAddressAllow=
EOF
    systemctl daemon-reload
  else
    if ! command -v tor &>/dev/null; then apt-get install -y -qq tor; fi
    systemctl enable --now tor
    # Re-lock egress to localhost-only when running with Tor: drop any stale clearnet override (idempotent).
    if [ -f "$xmr_dropin" ]; then rm -f "$xmr_dropin"; systemctl daemon-reload; fi
  fi
fi
if [ -f /etc/monero-wallet-rpc.env ] && [ -f /var/lib/nullsink-wallet/prview ]; then
  systemctl enable monero-wallet-rpc
  systemctl restart monero-wallet-rpc        # restart so a unit/env change takes effect
elif rail_active monero; then
  todo "XMR rail: create the view-only wallet + /etc/monero-wallet-rpc.env, then: systemctl enable --now monero-wallet-rpc"
else
  todo "XMR rail (optional): add 'monero' to PAY_RAILS in $PAYMENTS_ENV_FILE + re-run setup.sh to install the wallet binaries"
fi

step "Enabling timers (health check, four-hour backup)"
# One shared reconcile (lib.sh enable_timers, also run by deploy.sh): enables the always-on timers. Units were
# refreshed by install_units above. Both always-on timers are safe with their creds unset:
#   - status-check.timer runs status-check.sh every 10 min; a failure pages Telegram via status-alert@.service
#     (a NO-OP until TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are set — still logs to journald).
#   - backup.timer runs deploy/backup.sh every four hours AS the service user: sqlite3 .backup of the explicit
#     balance + payment DB paths, matched-pair validation, an aggregate-only report, optional age-encryption
#     (BACKUP_AGE_RECIPIENT), configured in $BACKUP_ENV_FILE. Off-box transfer uses a separate optional role
#     (see backup-upload/README.md).
#     Unset = local-only plaintext snapshots in /var/lib/nullsink-backup (status-check warns if the newest goes
#     stale). Restore or TEST a backup with deploy/restore.sh (dry-run by default).
enable_timers
# Seed the first backup artifact now, so the freshness check doesn't warn until the four-hour timer first fires AND
# so any backup misconfig surfaces immediately. Non-fatal (e.g. before the app has created balances.db).
systemctl start backup.service || note "initial backup run failed — check: journalctl -u backup.service"

step "Installing Caddy (public edge: TLS + reverse proxy)"
# The app binds 127.0.0.1 (HOST default); Caddy is the only thing that faces the internet.
if ! command -v caddy &>/dev/null; then
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https gnupg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy
fi
# The committed Caddyfile is a host-agnostic TEMPLATE: the served domain comes from {$NULLSINK_DOMAIN},
# which Caddy reads from a systemd drop-in we write here from NULLSINK_DOMAIN in $MONITOR_ENV_FILE. So per-box
# edge config lives in the monitor file, never in the published Caddyfile. Without a domain set, skip the edge so the
# rest of the (idempotent) bootstrap still completes; re-run after setting it.
_domain="$(grep -E '^NULLSINK_DOMAIN=' "$MONITOR_ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
_webroot="$(grep -E '^NULLSINK_WEBROOT=' "$MONITOR_ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
if [ -z "$_domain" ]; then
  todo "Public edge: set NULLSINK_DOMAIN in $MONITOR_ENV_FILE + re-run setup.sh (Caddy needs the domain)"
else
  # A drop-in (not an EnvironmentFile) so Caddy gets only the domain and webroot.
  install -d -m755 /etc/systemd/system/caddy.service.d
  cat > /etc/systemd/system/caddy.service.d/nullsink.conf <<EOF
[Service]
Environment=NULLSINK_DOMAIN=$_domain
Environment=NULLSINK_WEBROOT=${_webroot:-/var/www/nullsink/current-web}
EOF
  systemctl daemon-reload
  # Refresh the edge config from the repo template, replacing the stock default the caddy package ships.
  # Safe to overwrite: nothing is box-specific in it now (per-box config is the drop-in above), matching
  # deploy.sh's unconditional redeploy refresh. We deliberately do NOT start/restart Caddy here — ACME needs
  # DNS pointed at this box AND 80/443 open first, or it burns Let's Encrypt rate limits.
  install -D -m 644 "$APP_DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
  note "Caddyfile installed; serves NULLSINK_DOMAIN=$_domain (via a caddy.service.d drop-in)"
  # restart (NOT reload): a systemd Environment= drop-in is only picked up by a process (re)start, and the
  # caddy package already started Caddy (with its stock config) before this drop-in existed.
  todo "Public edge: point DNS at this box + open 80/443, then: systemctl restart caddy"
fi

step "Installing the edge firewall (nftables)"
# Default-deny inbound except SSH (22) + HTTP(S) (80/443). The app is on 127.0.0.1 and the crypto nodes
# work outbound-only, so nothing else needs opening. SSH is allowed BEFORE the ruleset applies and
# established connections are kept, so this won't drop the session you're running setup from. A syntax
# error in the ruleset makes `nft -f` fail here (set -e) rather than half-applying.
if ! command -v nft &>/dev/null; then apt-get install -y -qq nftables; fi
install -m644 "$APP_DIR/deploy/nftables.conf" /etc/nftables.conf
systemctl enable --now nftables
nft -f /etc/nftables.conf   # apply now (idempotent — the file starts with `flush ruleset`)

step "Done"
for _unit in "$LEDGER_UNIT" "$PROXY_UNIT" "$PAYMENTS_UNIT"; do
  _state="$(systemctl is-active "$_unit" 2>/dev/null || true)"
  if [ "$_state" = active ]; then _sc="$_g"; else _sc="$_y"; fi
  printf '    %s.service: %s%s%s   (detail: systemctl status %s)\n' "$_unit" "$_sc" "${_state:-unknown}" "$_z" "$_unit"
done
# Extra, non-fatal confirmation that the ledger sockets and both HTTP services are ready.
if health_ok_app; then note "ledger sockets ready and both /healthz probes returned 200"; else note "app is not fully ready yet (fine on an unconfigured fresh box)"; fi
if [ ! -f /etc/nullsink-service-isolation.finalized ]; then
  todo "After all app units are healthy, create an encrypted backup, prove its offline dry-run restore, then run: $APP_DIR/deploy/migrate-service-isolation.sh --finalize"
fi
printf '\n%sAccess%s — the app is PRIVATE on %s127.0.0.1:%s (proxy) + :%s (payments)%s; Caddy is the only public edge:\n' \
  "$_c" "$_z" "$_b" "$(proxy_port)" "$(payments_port)" "$_z"
echo "  • Direct (SSH tunnel):  ssh -L 8080:localhost:8080 root@<box>   then  curl http://localhost:8080/healthz"
echo "  • Go public:            point DNS at this box + open 80/443, then: systemctl restart caddy"
echo "  • Read-only ops CLI:     sudo deploy/install-nsk.sh   then  sudo -u nullsink nsk balances"
echo "  • Financial reports:    copy report-*.json locally; run: bun run financial-report -- REPORT.json"
if [ "${#PENDING[@]}" -gt 0 ]; then
  printf '\n%s>>> Next steps (%d)%s\n' "$_c" "${#PENDING[@]}" "$_z"
  _i=1; for _item in "${PENDING[@]}"; do printf '  %d. %s\n' "$_i" "$_item"; _i=$((_i + 1)); done
fi
