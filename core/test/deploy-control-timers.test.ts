// The deploy tree contains scripts executed by root one-shots. A release must drain those one-shots before
// replacing the tree, then either resume exactly the timers that were active or reconcile both after health.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../deploy/lib.sh", import.meta.url));

const HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"; ACTIVE_TIMERS="$3"
STATUS_STATES="$4"; BACKUP_STATES="$5"; LABEL_STATES="$6"; CONTROL_SERVICE_DRAIN_TIMEOUT="$7"
# shellcheck source=/dev/null
source "$LIB"

STATE_DIR="$(mktemp -d)"
LOG="$STATE_DIR/systemctl.log"
: > "$LOG"
trap 'rm -rf "$STATE_DIR"' EXIT
printf '%s\n' "$STATUS_STATES" | tr ',' '\n' > "$STATE_DIR/status.states"
printf '%s\n' "$BACKUP_STATES" | tr ',' '\n' > "$STATE_DIR/backup.states"
printf '%s\n' "$LABEL_STATES" | tr ',' '\n' > "$STATE_DIR/label.states"

next_state() {
  local unit="$1" state_file state
  case "$unit" in
    status-check.service) state_file="$STATE_DIR/status.states" ;;
    backup.service) state_file="$STATE_DIR/backup.states" ;;
    nullsink-bitcoin-label-export.service) state_file="$STATE_DIR/label.states" ;;
    *) return 2 ;;
  esac
  state="$(sed -n '1p' "$state_file")"
  if [ "$(wc -l < "$state_file")" -gt 1 ]; then
    sed '1d' "$state_file" > "$state_file.next"
    mv "$state_file.next" "$state_file"
  fi
  case "$state" in
    introspection-error) return 1 ;;
    missing-job) printf 'ActiveState=inactive\n'; return ;;
    duplicate-state) printf 'ActiveState=inactive\nActiveState=inactive\nJob=0\n'; return ;;
    duplicate-job) printf 'ActiveState=inactive\nJob=0\nJob=0\n'; return ;;
    extra-property) printf 'ActiveState=inactive\nJob=0\nResult=success\n'; return ;;
  esac
  printf 'ActiveState=%s\n' "${"${"}state%%:*}"
  printf 'Job=%s\n' "${"${"}state#*:}"
}

systemctl() {
  local action="$1"
  shift
  if [ "$action" = show ] && [[ "$1" = *.timer ]]; then
    case "$ACTIVE_TIMERS" in
      timer-error) return 1 ;;
      timer-failed) printf 'failed\n'; return ;;
    esac
    case ",$ACTIVE_TIMERS," in
      *",$1,"*) printf 'active\n' ;;
      *) printf 'inactive\n' ;;
    esac
    return
  fi
  printf '%s' "$action" >> "$LOG"
  printf ' %s' "$@" >> "$LOG"
  printf '\n' >> "$LOG"
  if [ "$action" = stop ]; then
    if [ "$MODE" = partial-stop ] && [ ! -f "$STATE_DIR/stop-attempted" ]; then
      : > "$STATE_DIR/stop-attempted"
      return 1
    fi
    if [ "$MODE" = restore-stop-timeout ] && [ -f "$STATE_DIR/stop-attempted" ]; then return 124; fi
    : > "$STATE_DIR/stop-attempted"
  fi
  if [ "$action" = start ] && [ "$MODE" = restore-start-failure ]; then return 1; fi
  if [ "$action" = show ]; then next_state "$1"; fi
}
# These deterministic state-machine tests advance elapsed time without sleeping. Linux execution tests
# in deploy-drain-exit.test.ts exercise the real timeout client and blocked subprocesses.
# Remove Bash's live clock behavior so only the fake sleep advances this fixture.
unset SECONDS
SECONDS=0
sleep() { SECONDS=$((SECONDS + 1)); }
timeout() { shift 2; "$@"; }

if suspend_control_timers; then suspend_status=0; else suspend_status=$?; fi
if [ "$suspend_status" -eq 0 ]; then
  case "$MODE" in
    restore) restore_control_timers ;;
    enable) enable_timers; restore_control_timers ;;
    suspend-only) ;;
    *) exit 2 ;;
  esac
fi
cat "$LOG"
printf 'suspend_status=%s ' "$suspend_status"
printf 'suspended=%s active_count=%s\n' \
  "$CONTROL_TIMERS_SUSPENDED" "${"${"}#CONTROL_TIMERS_WERE_ACTIVE[@]}"
`;

function run(
  mode: "restore" | "enable" | "suspend-only" | "partial-stop" | "restore-stop-timeout" | "restore-start-failure",
  active: string,
  statusStates = "inactive:0",
  backupStates = "inactive:0",
  labelStates = "inactive:0",
  timeout = "10",
) {
  return Bun.spawnSync({
    cmd: [
      "bash",
      "-c",
      HARNESS,
      "timer-harness",
      LIB,
      mode,
      active,
      statusStates,
      backupStates,
      labelStates,
      timeout,
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("an admitted one-shot finishes naturally before exact timer restoration", () => {
  const result = run(
    "restore",
    "status-check.timer",
    "activating:17,active:17,reloading:17,deactivating:17,inactive:0",
    "inactive:41,inactive:0",
    "active:82,inactive:0",
  );
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toBe(
    [
      "stop status-check.timer backup.timer",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "show backup.service --property=ActiveState --property=Job --all --no-pager",
      "show backup.service --property=ActiveState --property=Job --all --no-pager",
      "show nullsink-bitcoin-label-export.service --property=ActiveState --property=Job --all --no-pager",
      "show nullsink-bitcoin-label-export.service --property=ActiveState --property=Job --all --no-pager",
      "stop status-check.timer backup.timer",
      "start status-check.timer",
      "suspend_status=0 suspended=0 active_count=0",
      "",
    ].join("\n"),
  );
  expect(output).not.toContain("stop status-check.service");
  expect(output).not.toContain("stop backup.service");
  expect(output).not.toContain("stop nullsink-bitcoin-label-export.service");
});

test("introspection, unexpected states, and the drain deadline fail closed", () => {
  for (const [states, timeout, diagnostic] of [
    ["introspection-error", "3", "could not inspect status-check.service"],
    ["maintenance:0", "3", "reported unexpected ActiveState 'maintenance'"],
    ["active:0", "1", "could not inspect status-check.service within the control drain deadline"],
    ["missing-job", "3", "incomplete state snapshot"],
    ["duplicate-state", "3", "duplicate ActiveState"],
    ["duplicate-job", "3", "duplicate Job"],
    ["extra-property", "3", "unexpected property"],
  ]) {
    const result = run(
      "suspend-only",
      "status-check.timer",
      states,
      "inactive:0",
      "inactive:0",
      timeout,
    );
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain(diagnostic);
    expect(output).toContain("start status-check.timer");
    expect(output).toContain("suspend_status=1 suspended=0 active_count=0");
    expect(output).not.toContain("reset-failed");
  }
});

test("successful reconciliation enables both timers without a duplicate restoration", () => {
  const result = run("enable", "status-check.timer,backup.timer");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toBe(
    [
      "stop status-check.timer backup.timer",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "show backup.service --property=ActiveState --property=Job --all --no-pager",
      "show nullsink-bitcoin-label-export.service --property=ActiveState --property=Job --all --no-pager",
      "enable --now status-check.timer backup.timer",
      "suspend_status=0 suspended=0 active_count=0",
      "",
    ].join("\n"),
  );
});

test("a naturally failed one-shot aborts suspension without clearing its failure", () => {
  const result = run("suspend-only", "backup.timer", "failed:0");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("!! status-check.service failed while suspending control timers");
  expect(output).toContain(
    [
      "stop status-check.timer backup.timer",
      "show status-check.service --property=ActiveState --property=Job --all --no-pager",
      "stop status-check.timer backup.timer",
      "start backup.timer",
      "suspend_status=1 suspended=0 active_count=0",
    ].join("\n"),
  );
  expect(output).not.toContain("reset-failed");
  expect(output).not.toContain("stop status-check.service");
  expect(output).not.toContain("stop backup.service");
  expect(output).not.toContain("stop nullsink-bitcoin-label-export.service");
});


test("invalid deadlines and unknown timer state refuse before changing timer admission", () => {
  for (const [active, deadline, message] of [
    ["backup.timer", "0", "must be an integer"],
    ["backup.timer", "-1", "must be an integer"],
    ["backup.timer", "1.5", "must be an integer"],
    ["backup.timer", "999999999999999999999999999999", "must be an integer"],
    ["backup.timer", "86401", "must be an integer"],
    ["timer-error", "5", "could not inspect status-check.timer"],
    ["timer-failed", "5", "unexpected ActiveState 'failed'"],
  ]) {
    const result = run("suspend-only", active, "inactive:0", "inactive:0", "inactive:0", deadline);
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain(message);
    expect(output).toContain("suspend_status=1 suspended=0");
    expect(output).not.toContain("stop ");
    expect(output).not.toContain("start ");
  }
});

test("all three jobs share one drain deadline", () => {
  const result = run("suspend-only", "backup.timer", "active:7,inactive:0", "active:8,inactive:0", "active:9,inactive:0", "2");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain("could not inspect backup.service within the control drain deadline");
  expect(output).not.toContain("show nullsink-bitcoin-label-export.service");
  expect(output).toContain("start backup.timer");
  expect(output).toContain("suspend_status=1 suspended=0 active_count=0");
});


test("a partial timer stop restores admission without stopping admitted services", () => {
  const result = run("partial-stop", "backup.timer");
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output.match(/stop status-check.timer backup.timer/g)?.length).toBe(2);
  expect(output).toContain("start backup.timer");
  expect(output).not.toContain("start status-check.timer");
  expect(output).not.toContain("show status-check.service");
  expect(output).toContain("suspend_status=1 suspended=0 active_count=0");
});

for (const mode of ["restore-stop-timeout", "restore-start-failure"] as const) {
  test(`${mode} preserves recovery state for the deploy exit path`, () => {
    const result = run(mode, "backup.timer", "active:17", "inactive:0", "inactive:0", "1");
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("suspend_status=1 suspended=1 active_count=1");
    expect(output).not.toContain("stop status-check.service");
    expect(output).not.toContain("stop backup.service");
    expect(output).not.toContain("reset-failed");
    if (mode === "restore-stop-timeout") expect(output).not.toContain("start backup.timer");
    else expect(output).toContain("start backup.timer");
  });
}
