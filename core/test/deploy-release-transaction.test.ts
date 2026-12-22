import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../deploy/lib.sh", import.meta.url));
const DEPLOY = fileURLToPath(new URL("../deploy/deploy.sh", import.meta.url));
const HARNESS = fileURLToPath(new URL("./fixtures/deploy-release-transaction.sh", import.meta.url));

const UNIT_INSTALL_HARNESS = String.raw`
set -euo pipefail
LIB="$1"
APP_DIR=/fixture
SYSTEMD_UNIT_DIR=/units
# shellcheck source=/dev/null
source "$LIB"
calls=0
install() {
  calls=$((calls + 1))
  [ "$calls" -ne 1 ]
}
systemctl() { :; }
apply_like_deploy() { install_units || return 1; }
if apply_like_deploy; then result=accepted; else result=refused; fi
printf 'result=%s\n' "$result"
printf 'calls=%s\n' "$calls"
`;

function run(mode: "same" | "two", inject = "none") {
  return Bun.spawnSync({
    cmd: ["bash", HARNESS, LIB, mode, inject],
    stdout: "pipe",
    stderr: "pipe",
  });
}

function assertExactRollback(mode: "same" | "two") {
  const result = run(mode);
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  for (const expected of [
    "result=restored",
    "ledger_target=nullsink-ledger-v1",
    "ledger_bytes=old-ledger-bytes",
    "nsk_target=nsk-v1",
    "nsk_bytes=old-nsk-bytes",
    "wrapper=old-wrapper",
    "web_target=web-v1",
    "web_bytes=old-web",
    "rollback_assets=preserved",
    "deploy=old-deploy",
    "revision=v1 old revision",
    "unit=old-unit nullsink-proxy.service",
    "caddy=old-caddy-live",
    "snapshot=retained",
    "reload caddy",
    "start nullsink-ledger nullsink-proxy nullsink-payments",
    "health previous",
  ]) expect(output).toContain(expected);
}

for (const [inject, property, diagnostic] of [
  ["timer_enabled_query_failure", "UnitFileState", ""],
  ["timer_activity_query_failure", "ActiveState", ""],
  ["timer_unexpected_enabled", "UnitFileState", "cannot snapshot status-check.timer with UnitFileState 'masked'"],
  ["timer_unexpected_active", "ActiveState", "cannot snapshot status-check.timer with ActiveState 'activating'"],
] as const) {
  test(`initial snapshot refuses ${inject} before any live release mutation`, () => {
    const result = run("two", inject);
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, output).toBe(0);
    for (const expected of [
      "capture=refused",
      "ledger_target=nullsink-ledger-v1",
      "ledger_bytes=old-ledger-bytes",
      "web_target=web-v1",
      "web_bytes=old-web",
      "deploy=old-deploy",
      "revision=v1 old revision",
      "unit=old-unit nullsink-proxy.service",
      "caddy=old-caddy-live",
      `show status-check.timer --property=${property} --value --no-pager`,
    ]) expect(output).toContain(expected);
    if (diagnostic) expect(output).toContain(diagnostic);
    expect(output).not.toContain("capture=accepted");
    expect(output).not.toMatch(/^(stop|start|restart|reload|enable|disable|reset-failed) /m);
  });
}

test("same-tag rollback restores overwritten executable, web, deploy, unit, and Caddy bytes", () => {
  assertExactRollback("same");
});

test("two-tag rollback restores every prior target and configuration byte-for-byte", () => {
  assertExactRollback("two");
});

test("transaction rollback removes permissive modes from the restored webroot", () => {
  const result = run("two", "permissive_web");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("result=restored");
  expect(output).toContain("web_target=web-v1");
  expect(output).toContain("web_root_mode=755");
  expect(output).toContain("web_document_mode=644");
});

test("a rollback-step failure does not short-circuit runtime, timers, or old health verification", () => {
  const result = run("two", "daemon_reload");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("result=failed");
  expect(output).toContain("caddy=old-caddy-live");
  expect(output).toContain("reload caddy");
  expect(output).toContain("start nullsink-ledger nullsink-proxy nullsink-payments");
  expect(output).toContain("start status-check.timer backup.timer");
  expect(output).toContain("health previous");
  expect(output).toContain("snapshot=retained");
});

test("failed old-release health retains the fully restored state and recovery snapshot", () => {
  const result = run("same", "health");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("result=failed");
  expect(output).toContain("ledger_bytes=old-ledger-bytes");
  expect(output).toContain("web_bytes=old-web");
  expect(output).toContain("snapshot=retained");
  expect(output).toContain("health previous");
});

test("rollback asset collisions fail before current-web moves or fingerprint bytes are overwritten", () => {
  const result = run("two", "asset_collision");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("result=failed");
  expect(output).toContain("immutable UI asset collision at /assets/old.hash.js");
  expect(output).toContain("web_target=web-v2");
  expect(output).toContain("active_web_bytes=new-web");
});

test("a failed unit copy propagates even when the deploy caller uses an OR-list", () => {
  const result = Bun.spawnSync({
    cmd: ["bash", "-c", UNIT_INSTALL_HARNESS, "unit-install-harness", LIB],
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("result=refused");
  expect(output).toContain("calls=1");
});

// Bash 5.2 can give a bare return the EXIT trap's status, even after a successful command.
// Keep the real exit handler and exercise only the two affected rollback operations.
const EXIT_STATUS_HARNESS = String.raw`
source "$1"
root="$(mktemp -d)"
HOST_CONFIG_OWNER_FILE="$root/owner"
CADDYFILE_PATH="$root/Caddyfile"
EDGE_HEALTH_BASE_URL=http://127.0.0.1:8083
curl() { return "$fetch_status"; }
rollback_deploy_transaction() {
  for fetch_status in 0 22; do
    edge_fetch / "$root/index.html"
    printf 'fetch=%s\n' "$?"
  done
  # No Caddyfile in the snapshot. Removing the candidate file must succeed, removing a directory must fail.
  : > "$CADDYFILE_PATH"
  restore_caddy_snapshot "$root"
  printf 'remove=%s\n' "$?"
  mkdir "$CADDYFILE_PATH" || exit 99
  restore_caddy_snapshot "$root"
  printf 'refused=%s\n' "$?"
  rm -rf -- "$root"
}
trap deploy_exit_trap EXIT
exit "$2"
`;

for (const status of [1, 143]) {
  test(`rollback helpers preserve their own results during EXIT ${status}`, () => {
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", EXIT_STATUS_HARNESS, "rollback-exit", DEPLOY, String(status)],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(status);
    expect(result.stdout.toString()).toBe("fetch=0\nfetch=22\nremove=0\nrefused=1\n");
  });
}
