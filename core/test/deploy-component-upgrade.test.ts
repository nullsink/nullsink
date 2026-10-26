import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../deploy/lib.sh", import.meta.url));
const NODE_LIB = fileURLToPath(new URL("../deploy/node-box/lib.sh", import.meta.url));
const SETUP = fileURLToPath(new URL("../deploy/setup.sh", import.meta.url));
const UPGRADER = fileURLToPath(new URL("../deploy/upgrade-component.sh", import.meta.url));
const NODE_UPGRADER = fileURLToPath(new URL("../deploy/node-box/upgrade.sh", import.meta.url));

const VERSION_HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# shellcheck source=/dev/null
source "$LIB"
cat > "$work/version-tool" <<'TOOL'
#!/usr/bin/env bash
printf '%s\n' "$FAKE_VERSION"
TOOL
chmod +x "$work/version-tool"

case "$MODE" in
  bitcoin_target)
    export FAKE_VERSION="Bitcoin Core daemon version v${"${"}BITCOIN_VERSION}.0 bitcoind"
    bitcoin_binary_matches_pin "$work/version-tool" ;;
  bitcoin_prefix_collision)
    export FAKE_VERSION="Bitcoin Core daemon version v${"${"}BITCOIN_VERSION}0.0 bitcoind"
    ! bitcoin_binary_matches_pin "$work/version-tool" ;;
  monero_target)
    export FAKE_VERSION="Monero test (v${"${"}MONERO_VERSION}-release)"
    monero_wallet_binary_matches_pin "$work/version-tool" ;;
  monero_prefix_collision)
    export FAKE_VERSION="Monero test (v${"${"}MONERO_VERSION}0-release)"
    ! monero_wallet_binary_matches_pin "$work/version-tool" ;;
esac
`;

for (const [mode, library] of [
  ["bitcoin_target", NODE_LIB],
  ["bitcoin_prefix_collision", NODE_LIB],
  ["monero_target", LIB],
  ["monero_prefix_collision", LIB],
] as const) {
  test(`component pin matcher: ${mode}`, () => {
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", VERSION_HARNESS, "harness", library, mode],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });
}

test("component pins are scoped to their host-role bundles", () => {
  const lib = readFileSync(LIB, "utf8");
  const nodeLib = readFileSync(NODE_LIB, "utf8");
  const setup = readFileSync(SETUP, "utf8");
  for (const name of ["MONERO_VERSION", "TINFOIL_PROXY_VERSION"]) {
    expect(lib).toMatch(new RegExp(`^${name}=`, "m"));
    expect(setup).not.toMatch(new RegExp(`^${name}=`, "m"));
  }
  expect(lib).not.toContain("BITCOIN_VERSION=");
  expect(nodeLib).toMatch(/^BITCOIN_VERSION=/m);
  expect(nodeLib).not.toContain("MONERO_VERSION=");
});

// Execute the real component selection and health loop with a virtual clock. No root, systemd or
// network access is needed, and a several-minute startup is exercised without a real-time wait.
function componentHealthWait(component: string, override: string | undefined, readyAt: number) {
  const source = readFileSync(UPGRADER, "utf8");
  const selection = source.slice(source.indexOf('component="$1"'), source.indexOf("# This is an upgrader"));
  const wait = source.slice(source.indexOf("wait_healthy() {"), source.indexOf("\nlive_is_pinned()"));
  const env = { ...process.env };
  delete env.HEALTH_TIMEOUT;
  if (override !== undefined) env.HEALTH_TIMEOUT = override;
  return Bun.spawnSync({
    cmd: ["bash", "-c", `
set -euo pipefail
source "$1"; shift
systemctl() { [ "$1" = cat ]; }
${selection}
${wait}
printf 'budget=%s\\n' "$HEALTH_TIMEOUT"
SECONDS=0
sleep() { SECONDS=$((SECONDS + $1)); }
component_healthy() { [ "$SECONDS" -ge "$ready_at" ]; }
ready_at="$2"
wait_healthy
`, "harness", LIB, component, String(readyAt)],
    env, stdout: "pipe", stderr: "pipe",
  });
}

test.each([
  ["monero-wallet", undefined, 180, 600, 0],
  ["tinfoil", undefined, 180, 120, 1],
  ["monero-wallet", "", 180, 600, 0],
  ["monero-wallet", "60", 180, 60, 1],
  ["tinfoil", "240", 180, 240, 0],
  ["monero-wallet", undefined, 602, 600, 1],
] as const)("%s health budget with override %s and readiness at %is", (component, override, readyAt, budget, code) => {
  const result = componentHealthWait(component, override, readyAt);
  expect(result.exitCode, result.stderr.toString()).toBe(code);
  expect(result.stdout.toString()).toContain(`budget=${budget}\n`);
});

test.each(["0", "-1", "1.5", "invalid"])("component health budget rejects %s", (override) => {
  const result = componentHealthWait("monero-wallet", override, 0);
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain("HEALTH_TIMEOUT must be a positive integer");
});

test("Bitcoin upgrades exist only in the dedicated node bundle", () => {
  const app = readFileSync(UPGRADER, "utf8");
  const node = readFileSync(NODE_UPGRADER, "utf8");
  expect(app).not.toMatch(/\bbitcoind\b|bitcoin-cli|BITCOIN_VERSION/);
  expect(node).toContain('UNIT="bitcoind"');
  expect(node).toContain("systemctl cat nullsink-proxy.service");
  expect(node).toContain("stage_verified_bitcoind");
  expect(node).toContain("rollback_armed=1");
  expect(node.indexOf('systemctl stop "$UNIT"')).toBeLessThan(
    node.indexOf('install -m755 "$staged/$name"'),
  );
});

test("activation is staged before downtime and remains rollback-armed through its health gate", () => {
  const source = readFileSync(UPGRADER, "utf8");
  expect(source).toContain('flock -n 9 || { echo "another component upgrade is already running"');
  expect(source).toContain(
    'component_healthy ||\n  { echo "refusing: $unit is active but not healthy; recover it before attempting an upgrade"',
  );
  const activation = source.slice(source.indexOf('echo "staging and verifying'));
  const inOrder = [
    'stage_component "$staged"',
    "staged_is_pinned",
    "component_healthy ||",
    'install -m755 "$BIN_DIR/$name" "$rollback_dir/$name"',
    "rollback_armed=1",
    'systemctl stop "$unit"',
    'install -m755 "$staged/$name" "$BIN_DIR/$name"',
    'systemctl start "$unit"',
    "live_is_pinned",
    "wait_healthy",
    "rollback_armed=0",
  ];
  let cursor = -1;
  for (const marker of inOrder) {
    const next = activation.indexOf(marker, cursor + 1);
    expect(next, `missing or out-of-order marker: ${marker}`).toBeGreaterThan(cursor);
    cursor = next;
  }

  const cleanup = source.slice(source.indexOf("cleanup() {"), source.indexOf("trap cleanup EXIT"));
  expect(cleanup).toContain('install -m755 "$rollback_dir/$name" "$BIN_DIR/$name"');
  expect(cleanup.indexOf('install -m755 "$rollback_dir/$name"')).toBeLessThan(
    cleanup.indexOf('systemctl start "$unit"'),
  );
  expect(cleanup).toContain("wait_healthy || rollback_ok=0");
});
