import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const DEPLOY = fileURLToPath(new URL("../deploy/deploy.sh", import.meta.url));
const timeoutPath = Bun.which("timeout");

// Exercise behavior rather than an implementation's version banner. Missing timeout skips these process
// tests; an installed command with incompatible semantics must fail the capability test, not silently skip.
const timeoutTest = timeoutPath === null ? test.skip : test;

const CAPABILITY_PROBE = String.raw`
import json
import os
import signal
import subprocess
import sys
import time

timeout = sys.argv[1]
cases = [
    ("child-status", ["sh", "-c", "exit 23"], 23, "", 0),
    ("stdout", ["sh", "-c", "printf probe-ok"], 0, "probe-ok", 0),
    ("deadline", ["sleep", "20"], 124, "", 0.75),
    ("kill-grace", ["sh", "-c", 'trap "" TERM; exec sleep 20'], 137, "", 1.5),
]
failed = False
for name, command, expected_status, expected_stdout, minimum in cases:
    started = time.monotonic()
    process = subprocess.Popen(
        [timeout, "--kill-after=1s", "1s", *command],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
    )
    watchdog = False
    try:
        stdout, stderr = process.communicate(timeout=6)
    except subprocess.TimeoutExpired:
        watchdog = True
        # Supervise the command being qualified independently; only this probe's new process group is killed.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout, stderr = process.communicate(timeout=2)
    elapsed = time.monotonic() - started
    # A timeout implementation may terminate itself with the signal or return its shell-style exit status.
    status = 128 - process.returncode if process.returncode < 0 else process.returncode
    passed = (
        not watchdog and status == expected_status and stdout == expected_stdout
        and minimum <= elapsed < 6
    )
    print(json.dumps({
        "probe": name, "passed": passed, "status": status, "stdout": stdout,
        "elapsed_seconds": round(elapsed, 3), "watchdog": watchdog, "stderr": stderr,
    }), flush=True)
    failed = failed or not passed
raise SystemExit(1 if failed else 0)
`;

// Qualify once under the independent supervisor before registering anything that relies on timeout as its
// watchdog. An incompatible installed command still produces the explicit capability-test failure below.
const capabilityResult = timeoutPath === null ? null : Bun.spawnSync({
  cmd: ["python3", "-c", CAPABILITY_PROBE, timeoutPath],
  stdout: "pipe", stderr: "pipe",
});
const processTest = capabilityResult?.exitCode === 0 ? test : test.skip;

timeoutTest("timeout preserves results and enforces its deadline and kill grace", () => {
  const result = capabilityResult!;
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  const probes = result.stdout.toString().trim().split("\n").map((line) => JSON.parse(line));
  expect(probes.map((probe) => probe.probe)).toEqual(["child-status", "stdout", "deadline", "kill-grace"]);
  for (const probe of probes) expect(probe.passed, output).toBe(true);
}, 35_000);

const HARNESS = String.raw`
set -euo pipefail
DEPLOY="$1"; MODE="$2"
work="$(mktemp -d)"
job_pid=""
cleanup() {
  if [ -n "$job_pid" ]; then kill "$job_pid" 2>/dev/null || true; wait "$job_pid" 2>/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
export TEST_STATE="$work" TEST_MODE="$MODE"
mkdir -p "$work/bin" "$work/app/deploy" "$work/binaries" "$work/web/web-old"
printf 'original deploy tree\n' > "$work/app/deploy/sentinel"
printf 'original binary\n' > "$work/binaries/old"
printf 'original site\n' > "$work/web/web-old/index.html"
ln -s old "$work/binaries/current-proxy"
ln -s web-old "$work/web/current-web"
printf 'status-check.timer\n' > "$work/timers"
: > "$work/systemctl.log"

# This work belongs to a separate process, as an admitted systemd job would. Deployment refusal must leave
# it alive; only after the deploy process exits does the supervisor allow it to publish its successful result.
(
  trap 'printf terminated > "$work/job-result"; exit 9' TERM INT
  printf admitted > "$work/job-state"
  for ((attempt=0; attempt<1000; attempt++)); do
    if [ -f "$work/release-job" ]; then
      printf complete > "$work/job-result"
      exit 0
    fi
    sleep 0.01
  done
  printf expired > "$work/job-result"
  exit 8
) > /dev/null 2>&1 &
job_pid=$!
export TEST_JOB_PID="$job_pid"

cat > "$work/bin/systemctl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$TEST_STATE/systemctl.log"
action="$1"; shift
case "$action" in
  is-active)
    [ "$1" != --quiet ] || shift
    grep -qxF "$1" "$TEST_STATE/timers"
    ;;
  is-enabled) exit 0 ;;
  stop)
    for unit in "$@"; do
      case "$unit" in
        *.timer)
          grep -vxF "$unit" "$TEST_STATE/timers" > "$TEST_STATE/timers.next" || true
          mv "$TEST_STATE/timers.next" "$TEST_STATE/timers"
          ;;
        *)
          printf '%s\n' "$unit" >> "$TEST_STATE/live-service-change"
          kill -TERM "$TEST_JOB_PID"
          ;;
      esac
    done
    ;;
  start)
    [ "$TEST_MODE" != restore-start-failure ] || exit 1
    for unit in "$@"; do
      case "$unit" in
        *.timer) printf '%s\n' "$unit" >> "$TEST_STATE/timers" ;;
        *) printf '%s\n' "$unit" >> "$TEST_STATE/live-service-change" ;;
      esac
    done
    ;;
  show)
    case "$1" in
      *.timer)
        if grep -qxF "$1" "$TEST_STATE/timers"; then printf 'active\n'; else printf 'inactive\n'; fi
        exit 0
        ;;
    esac
    case "$TEST_MODE:$1" in
      timeout-running:status-check.service) printf 'ActiveState=activating\nJob=17\n' ;;
      timeout-hung-query:backup.service|signal-hung-query:backup.service)
        # Model an unresponsive property-query client, not the admitted service. A compatible timeout kills
        # this client after its deadline/grace while the separately supervised job continues unharmed.
        trap '' TERM INT
        : > "$TEST_STATE/query-blocked"
        if [ "$TEST_MODE" = signal-hung-query ]; then kill -TERM "$TEST_DEPLOY_PID"; fi
        while true; do sleep 20; done
        ;;
      *:backup.service)
        if [ "$TEST_MODE" = signal-queued ] && [ ! -f "$TEST_STATE/signal-sent" ]; then
          : > "$TEST_STATE/signal-sent"
          kill -TERM "$TEST_DEPLOY_PID"
        fi
        # Backup has been admitted but waits for its running label-export dependency.
        printf 'ActiveState=inactive\nJob=41\n'
        ;;
      *:nullsink-bitcoin-label-export.service) printf 'ActiveState=activating\nJob=82\n' ;;
      *) printf 'ActiveState=inactive\nJob=0\n' ;;
    esac
    ;;
  *) printf '%s\n' "$action $*" >> "$TEST_STATE/live-service-change" ;;
esac
SH
chmod +x "$work/bin/systemctl"
export PATH="$work/bin:$PATH"

set +e
bash -c '
set -euo pipefail
DEPLOY="$1"
APP_DIR="$TEST_STATE/app"
WEB_BASE="$TEST_STATE/web"
DEPLOY_LOCK_FILE="$TEST_STATE/deploy.lock"
source "$DEPLOY"
REF=v1.15.9
# Bash SECONDS ticks on integer wall-clock boundaries, so a one-second budget can expire
# during timer admission. Leave setup margin while retaining real bounded query termination.
CONTROL_SERVICE_DRAIN_TIMEOUT=3
export TEST_DEPLOY_PID=$$
# Snapshot content is incidental here. Keep capture on test paths while exercising the actual transaction
# arming, suspension and EXIT/TERM traps, rather than manually setting phase flags or calling rollback.
capture_deploy_snapshot() { cp "$APP_DIR/deploy/sentinel" "$1/sentinel"; }
restore_complete_deploy_snapshot() {
  printf full-rollback > "$TEST_STATE/full-rollback"
  systemctl stop status-check.service backup.service nullsink-bitcoin-label-export.service
}
begin_deploy_transaction
mkdir -p "$WEB_BASE/web-$REF.new"
suspend_control_timers
# Any erroneous successful drain is observable even if no external host command was issued.
printf mutated > "$APP_DIR/deploy/sentinel"
printf mutated > "$TEST_STATE/binaries/old"
printf unexpected-success > "$TEST_STATE/continued"
' drain-child "$DEPLOY" > "$work/deploy.stdout" 2> "$work/deploy.stderr"
deploy_status=$?
set -e
printf 'deploy_status=%s\n' "$deploy_status"
cat "$work/deploy.stdout" "$work/deploy.stderr"
cat "$work/systemctl.log"
printf 'timers=%s\n' "$(sort -u "$work/timers" | tr '\n' ',')"
printf 'deploy_tree=%s\n' "$(cat "$work/app/deploy/sentinel")"
printf 'binary=%s\n' "$(cat "$work/binaries/old")"
printf 'binary_target=%s\n' "$(readlink "$work/binaries/current-proxy")"
printf 'web_target=%s\n' "$(readlink "$work/web/current-web")"
printf 'web=%s\n' "$(cat "$work/web/web-old/index.html")"
for marker in full-rollback live-service-change continued query-blocked; do
  printf '%s=%s\n' "$marker" "$([ -e "$work/$marker" ] && echo yes || echo no)"
done
printf 'stage=%s\n' "$([ -e "$work/web/web-v1.15.9.new" ] && echo yes || echo no)"
printf 'snapshot=%s\n' "$(find "$work/app" -maxdepth 1 -name '.deploy-transaction.*' -print | wc -l | tr -d ' ')"
printf 'job_alive_after_refusal=%s\n' "$(kill -0 "$job_pid" 2>/dev/null && echo yes || echo no)"
touch "$work/release-job"
if wait "$job_pid"; then job_status=0; else job_status=$?; fi
job_pid=""
printf 'job_status=%s\n' "$job_status"
printf 'job_result=%s\n' "$(cat "$work/job-result")"
`;

for (const mode of [
  "timeout-running", "timeout-queued", "signal-queued", "timeout-hung-query", "signal-hung-query",
  "restore-start-failure",
] as const) {
  processTest(`the real deploy exit trap preserves admitted work after ${mode}`, () => {
    const started = performance.now();
    const result = Bun.spawnSync({
      cmd: [timeoutPath!, "--kill-after=1s", "12s", "bash", "-c", HARNESS, "drain-exit", DEPLOY, mode],
      stdout: "pipe", stderr: "pipe",
    });
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, output).toBe(0);
    // Includes fixture setup, timeout's one-second kill grace, timer restoration, and successful job exit.
    expect(performance.now() - started, output).toBeLessThan(8_000);
    expect(output).toContain(`deploy_status=${mode.startsWith("signal-") ? 143 : 1}`);
    for (const expected of [
      "deploy_tree=original deploy tree",
      "binary=original binary",
      "binary_target=old",
      "web_target=web-old",
      "web=original site",
      "full-rollback=no",
      "live-service-change=no",
      "continued=no",
      "stage=no",
      "job_alive_after_refusal=yes",
      "job_status=0",
      "job_result=complete",
    ]) expect(output).toContain(expected);
    if (mode === "restore-start-failure") {
      expect(output).toContain("pre-mutation cleanup incomplete; snapshot retained");
      expect(output).toContain("snapshot=1");
      expect(output).toContain("timers=\n");
    } else {
      expect(output).toContain("timers=status-check.timer,");
      expect(output).toContain("snapshot=0");
    }
    expect(output).not.toContain("reset-failed");
    expect(output).not.toContain("stop status-check.service");
    expect(output).not.toContain("stop backup.service");
    expect(output).not.toContain("stop nullsink-bitcoin-label-export.service");
    if (mode !== "timeout-running") expect(output).toContain("show backup.service");
    if (mode.endsWith("hung-query")) expect(output).toContain("query-blocked=yes");
  }, 15_000);
}
