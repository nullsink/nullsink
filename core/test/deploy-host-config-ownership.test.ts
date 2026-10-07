import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../deploy", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/release-verification.sh", import.meta.url));
const HARNESS = String.raw`
set -euo pipefail
SOURCE="$1"; MODE="$2"
root="$(mktemp -d)"; trap 'rm -rf "$root"' EXIT
source "$3"
fixture_cosign "$root/test-bin"
APP_DIR="$root/app"; WEB_BASE="$root/web"
NULLSINK_BINARY_DIR="$root/binaries"; NSK_WRAPPER_PATH="$root/nsk"
SYSTEMD_UNIT_DIR="$root/systemd"; CADDYFILE_PATH="$root/caddy/Caddyfile"
HOST_CONFIG_OWNER_FILE="$root/owner"; MONITOR_ENV_FILE="$root/monitor.env"
SERVICE_ISOLATION_FINALIZED_MARKER="$root/isolation-finalized"
mkdir -p "$APP_DIR" "$WEB_BASE/web-old" "$NULLSINK_BINARY_DIR" \
  "$SYSTEMD_UNIT_DIR/caddy.service.d" "$root/caddy" "$root/fixtures"
cp -R "$SOURCE" "$root/source"
cp -R "$root/source" "$APP_DIR/deploy"
printf 'ansible-v1\n' > "$HOST_CONFIG_OWNER_FILE"
printf 'NULLSINK_DOMAIN=fixture.invalid\n' > "$MONITOR_ENV_FILE"
touch "$SERVICE_ISOLATION_FINALIZED_MARKER"
printf 'old-deploy\n' > "$APP_DIR/deploy/sentinel"
printf 'old-revision\n' > "$APP_DIR/REVISION"
printf 'old-web\n' > "$WEB_BASE/web-old/index.html"
ln -s web-old "$WEB_BASE/current-web"
for component in ledger proxy payments; do
  printf 'old-%s\n' "$component" > "$NULLSINK_BINARY_DIR/$component-old"
  ln -s "$component-old" "$NULLSINK_BINARY_DIR/current-$component"
done
printf 'managed-caddy\n' > "$CADDYFILE_PATH"
printf 'managed-domain\n' > "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink.conf"
printf 'managed-drain\n' > "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf"
printf 'active enabled\n' > "$root/caddy-state"
: > "$root/systemctl.log"
: > "$root/caddy.log"
: > "$root/fetch.log"

# All configuration paths and service operations are confined to this fixture. No system bus, network or
# privileged directories are used. The timeout mock forwards immediate calls; deadlines have their own tests.
source "$root/source/deploy.sh"
chown() { :; }
timeout() { shift 2; "$@"; }
mktemp() {
  case "$*" in *'/etc/'*) printf 'unexpected privileged temporary path\n' >&2; return 1 ;; esac
  command mktemp "$@"
}
systemctl() {
  local action="$1"; shift
  printf '%s %s\n' "$action" "$*" >> "$root/systemctl.log"
  case "$action" in
    is-enabled|is-active) return 0 ;;
    show)
      case "$2" in
        --property=UnitFileState) printf 'enabled\n' ;;
        --property=ActiveState) printf 'active\n' ;;
        *) return 2 ;;
      esac
      ;;
    start|stop|restart|reload|enable|disable)
      for unit in "$@"; do
        [ "$unit" != caddy ] || printf '%s\n' "$action" > "$root/caddy-state"
      done
      ;;
  esac
}
caddy() { printf '%s\n' "$*" >> "$root/caddy.log"; }
curl() { printf 'network access is forbidden in ownership fixtures\n' >&2; return 99; }
health_ok_previous_release() { printf 'health previous\n' >> "$root/systemctl.log"; }
fixture_fetch_asset() { printf '%s\n' "$2" >> "$root/fetch.log"; cp "$root/fixtures/$2" "$3/$2"; }
fetch_asset() { fixture_fetch_asset "$@"; }
for unit in "${"${"}APP_UNIT_FILES[@]}"; do cp "$APP_DIR/deploy/$unit" "$SYSTEMD_UNIT_DIR/$unit"; done

make_release() {
  local tag="$1" contract="$2"
  rm -rf "$root/package"
  mkdir "$root/package"
  cp -R "$root/source" "$root/package/deploy"
  printf 'candidate-%s\n' "$tag" > "$root/package/deploy/sentinel"
  case "$contract" in
    missing) rm "$root/package/deploy/host-config-contract" ;;
    malformed) printf 'ansible-v1' > "$root/package/deploy/host-config-contract" ;;
  esac
  tar -czf "$root/fixtures/deploy-$tag.tar.gz" -C "$root/package" deploy
  fixture_release_manifest "$root/fixtures" "$tag" "deploy-$tag.tar.gz"
}
print_state() {
  printf 'deploy=%s\n' "$(cat "$APP_DIR/deploy/sentinel")"
  printf 'ledger=%s\n' "$(cat "$NULLSINK_BINARY_DIR/ledger-old")"
  printf 'ledger_target=%s\n' "$(readlink "$NULLSINK_BINARY_DIR/current-ledger")"
  printf 'web_target=%s\n' "$(readlink "$WEB_BASE/current-web")"
  printf 'caddy=%s\n' "$([ ! -f "$CADDYFILE_PATH" ] || cat "$CADDYFILE_PATH")"
  printf 'domain=%s\n' "$([ ! -f "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink.conf" ] || cat "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink.conf")"
  printf 'drain=%s\n' "$([ ! -f "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf" ] || cat "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf")"
  printf 'caddy_state=%s\n' "$(cat "$root/caddy-state")"
  printf 'caddy_calls=%s\n' "$(wc -l < "$root/caddy.log" | tr -d ' ')"
  cat "$root/systemctl.log"
}

case "$MODE" in
  owner-legacy) rm "$HOST_CONFIG_OWNER_FILE" ;;
  owner-empty) : > "$HOST_CONFIG_OWNER_FILE" ;;
  owner-missing-newline) printf 'ansible-v1' > "$HOST_CONFIG_OWNER_FILE" ;;
  owner-unknown) printf 'ansible-v2\n' > "$HOST_CONFIG_OWNER_FILE" ;;
  owner-symlink) mv "$HOST_CONFIG_OWNER_FILE" "$root/real-owner"; ln -s "$root/real-owner" "$HOST_CONFIG_OWNER_FILE" ;;
  source-missing) rm "$root/source/host-config-contract" ;;
  source-malformed) printf 'ansible-v1' > "$root/source/host-config-contract" ;;
  installed-missing) rm "$APP_DIR/deploy/host-config-contract" ;;
  installed-malformed) printf 'unknown\n' > "$APP_DIR/deploy/host-config-contract" ;;
esac
case "$MODE" in
  owner-*|source-*|installed-*)
    if check_host_config_ownership; then printf 'check=accepted owner=%s\n' "$HOST_CONFIG_OWNER"; else printf 'check=refused\n'; fi
    print_state
    exit 0
    ;;
esac
check_host_config_ownership

case "$MODE" in
  launcher-source-gap)
    REF=v1.15.2
    make_release "$REF" valid
    export root APP_DIR WEB_BASE NULLSINK_BINARY_DIR NSK_WRAPPER_PATH SYSTEMD_UNIT_DIR CADDYFILE_PATH \
      HOST_CONFIG_OWNER_FILE MONITOR_ENV_FILE SERVICE_ISOLATION_FINALIZED_MARKER
    printf 'set -euo pipefail\nsource "$APP_DIR/deploy/deploy.sh"\n' > "$root/activation-child.sh"
    declare -f chown timeout mktemp systemctl caddy curl health_ok_previous_release fixture_fetch_asset fetch_asset >> "$root/activation-child.sh"
    cat >> "$root/activation-child.sh" <<'CHILD'
REF=v1.15.2
check_host_config_ownership
begin_deploy_transaction
stage_deploy_tree "$REF" "$APP_DIR"
DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=1
mv() {
  command mv "$@"
  if [ "$1" = "$APP_DIR/deploy" ] && [ "$2" = "$APP_DIR/.deploy.previous" ] && [ ! -f "$root/interrupted" ]; then
    : > "$root/interrupted"
    kill -TERM "$$"
  fi
}
activate_deploy_tree "$REF" "$APP_DIR"
printf unexpected-continuation > "$root/continued"
CHILD
    set +e
    bash "$root/activation-child.sh" > "$root/activation.stdout" 2> "$root/activation.stderr"
    status=$?
    set -e
    cat "$root/activation.stdout" "$root/activation.stderr"
    printf 'transaction_status=%s\n' "$status"
    printf 'interrupted=%s\n' "$([ -e "$root/interrupted" ] && echo yes || echo no)"
    printf 'continued=%s\n' "$([ -e "$root/continued" ] && echo yes || echo no)"
    printf 'deploy_stage=%s\n' "$([ -e "$APP_DIR/.deploy-$REF.new" ] && echo yes || echo no)"
    printf 'restored_deploy=%s\n' "$(cat "$APP_DIR/deploy/sentinel")"
    source "$APP_DIR/deploy/deploy.sh"
    fetch_asset() { fixture_fetch_asset "$@"; }
    check_host_config_ownership
    REF=v1.15.3
    make_release "$REF" valid
    stage_deploy_tree "$REF" "$APP_DIR"
    activate_deploy_tree "$REF" "$APP_DIR"
    install_units
    sync_caddy
    printf 'second_activation=accepted\n'
    print_state
    exit 0
    ;;
  install-present|install-absent)
    if [ "$MODE" = install-absent ]; then
      rm "$CADDYFILE_PATH" "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink.conf" "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf"
    fi
    install_units
    sync_caddy
    printf 'app_unit_matches=%s\n' "$(cmp -s "$APP_DIR/deploy/nullsink-proxy.service" "$SYSTEMD_UNIT_DIR/nullsink-proxy.service" && echo yes || echo no)"
    print_state
    exit 0
    ;;
  stage-valid|stage-missing|stage-malformed|prelive-cleanup)
    REF=v1.15.0; contract=valid
    if [ "$MODE" = stage-missing ]; then REF=v99.0.0; contract=missing; fi
    if [ "$MODE" = stage-malformed ]; then REF=v99.0.1; contract=malformed; fi
    make_release "$REF" "$contract"
    if [ "$MODE" = prelive-cleanup ]; then
      set +e
      (
        set -e
        begin_deploy_transaction
        mkdir -p "$WEB_BASE/web-$REF.new"
        stage_deploy_tree "$REF" "$APP_DIR"
        false
      )
      status=$?
      set -e
      printf 'transaction_status=%s\n' "$status"
      printf 'web_stage=%s\n' "$([ -e "$WEB_BASE/web-$REF.new" ] && echo yes || echo no)"
    elif stage_deploy_tree "$REF" "$APP_DIR"; then
      printf 'stage=accepted\n'
      printf 'before_activation=%s\n' "$(cat "$APP_DIR/deploy/sentinel")"
      activate_deploy_tree "$REF" "$APP_DIR"
    else
      printf 'stage=refused\n'
    fi
    printf 'deploy_stage=%s\n' "$([ -e "$APP_DIR/.deploy-$REF.new" ] && echo yes || echo no)"
    printf 'fetch_count=%s\n' "$(wc -l < "$root/fetch.log" | tr -d ' ')"
    print_state
    exit 0
    ;;
esac

snapshot="$root/snapshot"
capture_deploy_snapshot "$snapshot" "$APP_DIR" "$WEB_BASE"
printf 'snapshot_caddy=%s\n' "$([ -e "$snapshot/Caddyfile" ] || [ -e "$snapshot/caddy.present" ] && echo yes || echo no)"
printf 'snapshot_drain=%s\n' "$([ -e "$snapshot/units/caddy.service.d/nullsink-drain.conf" ] && echo yes || echo no)"
printf 'snapshot_caddy_runtime=%s\n' "$(grep -q '^caddy ' "$snapshot/runtime-state" && echo yes || echo no)"
printf 'new-deploy\n' > "$APP_DIR/deploy/sentinel"
printf 'new-ledger\n' > "$NULLSINK_BINARY_DIR/ledger-old"
printf 'new-managed-caddy\n' > "$CADDYFILE_PATH"
printf 'new-managed-domain\n' > "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink.conf"
printf 'new-managed-drain\n' > "$SYSTEMD_UNIT_DIR/caddy.service.d/nullsink-drain.conf"
printf 'inactive disabled\n' > "$root/caddy-state"
: > "$root/systemctl.log"

case "$MODE" in
  rollback-bad-contract|restore-tree-bad-contract) rm "$snapshot/deploy/host-config-contract" ;;
  rollback-poisoned-caddy)
    printf 'old-release-caddy\n' > "$snapshot/Caddyfile"
    touch "$snapshot/caddy.present"
    mkdir -p "$snapshot/units/caddy.service.d"
    printf 'old-release-drain\n' > "$snapshot/units/caddy.service.d/nullsink-drain.conf"
    printf 'caddy 1 1\n' >> "$snapshot/runtime-state"
    ;;
esac
if [ "$MODE" = restore-tree-bad-contract ]; then
  if restore_deploy_tree_snapshot "$snapshot" "$APP_DIR"; then printf 'rollback=accepted\n'; else printf 'rollback=refused\n'; fi
else
  if restore_complete_deploy_snapshot "$snapshot" "$APP_DIR" "$WEB_BASE" v2; then printf 'rollback=accepted\n'; else printf 'rollback=refused\n'; fi
fi
if [ "$MODE" = second-activation ]; then
  printf 'restored_deploy=%s\n' "$(cat "$APP_DIR/deploy/sentinel")"
  # The next operation loads the restored tool itself, rather than reusing the original launcher's functions.
  source "$APP_DIR/deploy/deploy.sh"
  fetch_asset() { fixture_fetch_asset "$@"; }
  check_host_config_ownership
  REF=v1.15.1
  make_release "$REF" valid
  stage_deploy_tree "$REF" "$APP_DIR"
  activate_deploy_tree "$REF" "$APP_DIR"
  install_units
  sync_caddy
  printf 'second_activation=accepted\n'
fi
print_state
`;

function run(mode: string) {
  const result = Bun.spawnSync({
    cmd: ["bash", "-c", HARNESS, "host-config", SOURCE, mode, FIXTURE], stdout: "pipe", stderr: "pipe",
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  return output;
}

function expectNoCaddyChanges(output: string) {
  expect(output).toContain("caddy_calls=0");
  expect(output).not.toMatch(/^(start|stop|restart|reload|enable|disable) .*\bcaddy\b/m);
}

test("absent ownership remains release-managed and the exact contract selects infrastructure ownership", () => {
  expect(run("owner-legacy")).toContain("check=accepted owner=release");
  expect(run("owner-valid")).toContain("check=accepted owner=ansible-v1");
});

for (const mode of [
  "owner-empty", "owner-missing-newline", "owner-unknown", "owner-symlink",
  "source-missing", "source-malformed", "installed-missing", "installed-malformed",
]) {
  test(`${mode} refuses ownership preflight without changing live state`, () => {
    const output = run(mode);
    expect(output).toContain("check=refused");
    expect(output).toContain("deploy=old-deploy");
    expect(output).toContain("ledger=old-ledger");
    expect(output).not.toMatch(/^(start|stop|restart|reload|enable|disable|daemon-reload) /m);
    expectNoCaddyChanges(output);
  });
}

for (const mode of ["install-present", "install-absent"]) {
  test(`managed unit installation and Caddy sync preserve ${mode} infrastructure files`, () => {
    const output = run(mode);
    const prefix = mode === "install-present" ? "managed-" : "";
    for (const name of ["caddy", "domain", "drain"]) {
      expect(output).toContain(`${name}=${prefix ? `${prefix}${name}` : ""}\n`);
    }
    expect(output).toContain("caddy_state=active enabled");
    expect(output).toContain("app_unit_matches=yes");
    expectNoCaddyChanges(output);
  });
}

test("a compatible target stages without activation and promotion reuses its verified download", () => {
  const output = run("stage-valid");
  expect(output).toContain("stage=accepted");
  expect(output).toContain("before_activation=old-deploy");
  expect(output).toContain("deploy=candidate-v1.15.0");
  expect(output).toContain("fetch_count=3");
  expect(output).toContain("deploy_stage=no");
});

for (const mode of ["stage-missing", "stage-malformed"]) {
  test(`a newer-looking target with ${mode} contract refuses before live activation`, () => {
    const output = run(mode);
    expect(output).toContain("stage=refused");
    expect(output).toContain("deploy=old-deploy");
    expect(output).toContain("ledger=old-ledger");
    expect(output).toContain("deploy_stage=no");
    expectNoCaddyChanges(output);
  });
}

test("a real pre-live exit trap removes verified deploy and UI staging without invoking release rollback", () => {
  const output = run("prelive-cleanup");
  expect(output).toContain("transaction_status=1");
  expect(output).toContain("deploy_stage=no");
  expect(output).toContain("web_stage=no");
  expect(output).toContain("deploy=old-deploy");
  expect(output).toContain("ledger=old-ledger");
  expect(output).not.toMatch(/^(start|stop|restart|reload|enable|disable|daemon-reload) /m);
});

test("an installed launcher interrupted between tree renames restores itself and supports the next activation", () => {
  const output = run("launcher-source-gap");
  for (const expected of [
    "transaction_status=143", "interrupted=yes", "continued=no", "deploy_stage=no",
    "restored_deploy=old-deploy", "second_activation=accepted", "deploy=candidate-v1.15.3",
    "ledger=old-ledger", "caddy=managed-caddy", "domain=managed-domain", "drain=managed-drain",
    "caddy_state=active enabled",
  ]) expect(output).toContain(expected);
  expectNoCaddyChanges(output);
});

for (const mode of ["rollback", "rollback-poisoned-caddy", "second-activation"]) {
  test(`managed ${mode} preserves infrastructure configuration and runtime policy`, () => {
    const output = run(mode);
    for (const expected of [
      "snapshot_caddy=no", "snapshot_drain=no", "snapshot_caddy_runtime=no",
      "rollback=accepted", "ledger=old-ledger", "ledger_target=ledger-old",
      "web_target=web-old", "caddy=new-managed-caddy", "domain=new-managed-domain",
      "drain=new-managed-drain", "caddy_state=inactive disabled",
    ]) expect(output).toContain(expected);
    expectNoCaddyChanges(output);
    if (mode === "second-activation") {
      expect(output).toContain("restored_deploy=old-deploy");
      expect(output).toContain("second_activation=accepted");
      expect(output).toContain("deploy=candidate-v1.15.1");
    } else expect(output).toContain("deploy=old-deploy");
  });
}

for (const mode of ["rollback-bad-contract", "restore-tree-bad-contract"]) {
  test(`${mode} rejects an incompatible retained tool before deleting files or stopping services`, () => {
    const output = run(mode);
    expect(output).toContain("rollback=refused");
    expect(output).toContain("deploy=new-deploy");
    expect(output).toContain("ledger=new-ledger");
    expect(output).not.toMatch(/^(start|stop|restart|reload|enable|disable|daemon-reload) /m);
    expectNoCaddyChanges(output);
  });
}
