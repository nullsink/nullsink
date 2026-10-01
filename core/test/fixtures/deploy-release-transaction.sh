#!/usr/bin/env bash
set -euo pipefail
LIB="$1"
MODE="$2"
INJECT="$3"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
APP_DIR="$root/app"
WEB_BASE="$root/web"
NULLSINK_BINARY_DIR="$root/bin"
NSK_WRAPPER_PATH="$root/usr-bin/nsk"
SYSTEMD_UNIT_DIR="$root/systemd"
CADDYFILE_PATH="$root/caddy/Caddyfile"
MONITOR_ENV_FILE="$root/monitor.env"
mkdir -p "$APP_DIR/deploy" "$WEB_BASE/web-v1" "$NULLSINK_BINARY_DIR" \
  "$(dirname "$NSK_WRAPPER_PATH")" "$SYSTEMD_UNIT_DIR/caddy.service.d" "$(dirname "$CADDYFILE_PATH")"
printf 'NULLSINK_DOMAIN=rollback.example\n' > "$MONITOR_ENV_FILE"

# shellcheck source=/dev/null
source "$LIB"
chown() { :; }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

SYSTEMCTL_LOG="$root/systemctl.log"
# These fixture calls return immediately; exercise the real query/rollback logic without requiring timeout
# on the developer machine. Real subprocess deadlines/signals have separate capability-gated tests.
timeout() { shift 2; "$@"; }
systemctl() {
  local action="$1"
  shift
  case "$action" in
    is-enabled|is-active) [ "$1" != --quiet ] || shift; return 0 ;;
  esac
  printf '%s %s\n' "$action" "$*" >> "$SYSTEMCTL_LOG"
  if [ "$action" = show ]; then
    case "$1:$2" in
      *.timer:--property=UnitFileState)
        case "$INJECT" in
          timer_enabled_query_failure) return 3 ;;
          timer_unexpected_enabled) printf 'masked\n' ;;
          *) printf 'enabled\n' ;;
        esac
        return 0
        ;;
      *.timer:--property=ActiveState)
        case "$INJECT" in
          timer_activity_query_failure) return 3 ;;
          timer_unexpected_active) printf 'activating\n' ;;
          *) printf 'active\n' ;;
        esac
        return 0
        ;;
    esac
  fi
  if [ "$INJECT" = daemon_reload ] && [ "$action" = daemon-reload ]; then return 1; fi
  return 0
}
caddy() { printf 'caddy %s\n' "$*" >> "$SYSTEMCTL_LOG"; return 0; }
health_ok_previous_release() {
  printf 'health previous\n' >> "$SYSTEMCTL_LOG"
  [ "$INJECT" != health ]
}

for component in ledger proxy payments; do
  printf 'old-%s-bytes\n' "$component" > "$NULLSINK_BINARY_DIR/nullsink-$component-v1"
  ln -s "nullsink-$component-v1" "$NULLSINK_BINARY_DIR/current-$component"
done
printf 'old-nsk-bytes\n' > "$NULLSINK_BINARY_DIR/nsk-v1"
ln -s nsk-v1 "$NULLSINK_BINARY_DIR/current-nsk"
printf 'old-wrapper\n' > "$NSK_WRAPPER_PATH"
chmod +x "$NSK_WRAPPER_PATH"
printf 'old-deploy\n' > "$APP_DIR/deploy/sentinel"
printf 'old-caddy-template\n' > "$APP_DIR/deploy/Caddyfile"
printf 'v1 old revision\n' > "$APP_DIR/REVISION"
printf 'old-web\n' > "$WEB_BASE/web-v1/index.html"
mkdir -p "$WEB_BASE/web-v1/assets" "$WEB_BASE/web-v1/_assets"
printf 'old-public-asset\n' > "$WEB_BASE/web-v1/assets/old.hash.js"
printf 'old-astro-asset\n' > "$WEB_BASE/web-v1/_assets/old.hash.css"
if [ "$INJECT" = permissive_web ]; then
  find "$WEB_BASE/web-v1" -type d -exec chmod 0777 {} +
  find "$WEB_BASE/web-v1" -type f -exec chmod 0666 {} +
fi
ln -s web-v1 "$WEB_BASE/current-web"
printf 'old-caddy-live\n' > "$CADDYFILE_PATH"
printf 'old-unit nullsink-proxy.service\n' > "$SYSTEMD_UNIT_DIR/nullsink-proxy.service"
printf 'old-drain\n' > "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf"

snapshot="$root/snapshot"
if ! capture_deploy_snapshot "$snapshot" "$APP_DIR" "$WEB_BASE"; then
  printf 'capture=refused\n'
  printf 'ledger_target=%s\n' "$(readlink "$NULLSINK_BINARY_DIR/current-ledger")"
  printf 'ledger_bytes=%s\n' "$(tr -d '\n' < "$NULLSINK_BINARY_DIR/nullsink-ledger-v1")"
  printf 'web_target=%s\n' "$(readlink "$WEB_BASE/current-web")"
  printf 'web_bytes=%s\n' "$(tr -d '\n' < "$WEB_BASE/web-v1/index.html")"
  printf 'deploy=%s\n' "$(tr -d '\n' < "$APP_DIR/deploy/sentinel")"
  printf 'revision=%s\n' "$(tr -d '\n' < "$APP_DIR/REVISION")"
  printf 'unit=%s\n' "$(tr -d '\n' < "$SYSTEMD_UNIT_DIR/nullsink-proxy.service")"
  printf 'caddy=%s\n' "$(tr -d '\n' < "$CADDYFILE_PATH")"
  cat "$SYSTEMCTL_LOG"
  exit 0
fi
printf 'capture=accepted\n'

if [ "$MODE" = same ]; then new_tag=v1; else new_tag=v2; fi
for component in ledger proxy payments; do
  printf 'new-%s-bytes\n' "$component" > "$NULLSINK_BINARY_DIR/nullsink-$component-$new_tag"
  ln -sfn "nullsink-$component-$new_tag" "$NULLSINK_BINARY_DIR/current-$component"
done
printf 'new-nsk-bytes\n' > "$NULLSINK_BINARY_DIR/nsk-$new_tag"
ln -sfn "nsk-$new_tag" "$NULLSINK_BINARY_DIR/current-nsk"
printf 'new-wrapper\n' > "$NSK_WRAPPER_PATH"
rm -rf "$WEB_BASE/web-$new_tag"
mkdir -p "$WEB_BASE/web-$new_tag"
printf 'new-web\n' > "$WEB_BASE/web-$new_tag/index.html"
mkdir -p "$WEB_BASE/web-$new_tag/assets" "$WEB_BASE/web-$new_tag/_assets"
printf 'failed-new-public-asset\n' > "$WEB_BASE/web-$new_tag/assets/new.hash.css"
printf 'failed-new-astro-asset\n' > "$WEB_BASE/web-$new_tag/_assets/new.hash.js"
if [ "$INJECT" = asset_collision ]; then
  printf 'different bytes for old fingerprint\n' > "$WEB_BASE/web-$new_tag/assets/old.hash.js"
fi
ln -sfn "web-$new_tag" "$WEB_BASE/current-web"
printf 'new-deploy\n' > "$APP_DIR/deploy/sentinel"
printf 'new revision\n' > "$APP_DIR/REVISION"
printf 'new-caddy-live\n' > "$CADDYFILE_PATH"
printf 'new-unit nullsink-proxy.service\n' > "$SYSTEMD_UNIT_DIR/nullsink-proxy.service"
printf 'new-drain\n' > "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf"

if restore_complete_deploy_snapshot "$snapshot" "$APP_DIR" "$WEB_BASE" "$new_tag"; then
  result=restored
else
  result=failed
fi
printf 'result=%s\n' "$result"
printf 'ledger_target=%s\n' "$(readlink "$NULLSINK_BINARY_DIR/current-ledger")"
printf 'ledger_bytes=%s\n' "$(tr -d '\n' < "$NULLSINK_BINARY_DIR/nullsink-ledger-v1")"
printf 'nsk_target=%s\n' "$(readlink "$NULLSINK_BINARY_DIR/current-nsk")"
printf 'nsk_bytes=%s\n' "$(tr -d '\n' < "$NULLSINK_BINARY_DIR/nsk-v1")"
printf 'wrapper=%s\n' "$(tr -d '\n' < "$NSK_WRAPPER_PATH")"
printf 'web_target=%s\n' "$(readlink "$WEB_BASE/current-web")"
active_web="$(readlink "$WEB_BASE/current-web")"
printf 'active_web_bytes=%s\n' "$(tr -d '\n' < "$WEB_BASE/$active_web/index.html")"
printf 'web_bytes=%s\n' "$(tr -d '\n' < "$WEB_BASE/web-v1/index.html")"
printf 'web_root_mode=%s\n' "$(mode_of "$WEB_BASE/web-v1")"
printf 'web_document_mode=%s\n' "$(mode_of "$WEB_BASE/web-v1/index.html")"
printf 'rollback_assets=%s\n' "$([ -f "$WEB_BASE/web-v1/assets/new.hash.css" ] && [ -f "$WEB_BASE/web-v1/_assets/new.hash.js" ] && echo preserved || echo missing)"
printf 'deploy=%s\n' "$(tr -d '\n' < "$APP_DIR/deploy/sentinel")"
printf 'revision=%s\n' "$(tr -d '\n' < "$APP_DIR/REVISION")"
printf 'unit=%s\n' "$(tr -d '\n' < "$SYSTEMD_UNIT_DIR/nullsink-proxy.service")"
printf 'caddy=%s\n' "$(tr -d '\n' < "$CADDYFILE_PATH")"
printf 'snapshot=%s\n' "$([ -d "$snapshot" ] && echo retained || echo missing)"
cat "$SYSTEMCTL_LOG"
