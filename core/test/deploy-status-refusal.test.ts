// Run the status script against a fake proxy journal; never contact systemd, networks, or production DBs.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const STATUS_CHECK = fileURLToPath(new URL("../deploy/status-check.sh", import.meta.url));
const workdirs: string[] = [];

afterEach(() => {
  for (const dir of workdirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function proxyJournalStatus(journal: string | { minutesAgo: number; message: string }[], refusalLogWindow = "") {
  const root = mkdtempSync(join(tmpdir(), "nullsink-refusal-status-"));
  workdirs.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, script] of Object.entries({
    systemctl: `#!/usr/bin/env bash
case "$1" in
  is-active) [ "\${!#}" = nullsink-proxy ] ;;
  show) echo 0 ;;
  *) exit 1 ;;
esac
`,
    journalctl: `#!/usr/bin/env bash
window=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = --since ]; then shift; window="$1"; fi
  shift
done
minutes="\${window%% *}"
while IFS=$'\\t' read -r age entry; do
  [ "$age" -le "$minutes" ] && printf '%s\\n' "$entry"
done <<<"$TEST_PROXY_JOURNAL"
exit 0
`,
    df: '#!/bin/sh\nprintf "Use%%\\n1%%\\n"\n',
    curl: '#!/bin/sh\nprintf 200\n',
  })) {
    const path = join(bin, name);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }
  const entries = typeof journal === "string" ? journal.split("\n").map(message => ({ minutesAgo: 0, message })) : journal;
  const result = Bun.spawnSync(["bash", STATUS_CHECK], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
      TEST_PROXY_JOURNAL: entries.map(({ minutesAgo, message }) => `${minutesAgo}\t${message}`).join("\n"),
      LOG_WINDOW: "15 min ago", REFUSAL_LOG_WINDOW: refusalLogWindow,
      BALANCES_DB_PATH: join(root, "balances.db"), PENDING_DB_PATH: join(root, "pending.db"),
      BACKUP_DIR: join(root, "absent-backups"), PAY_RAILS: "none", STAMP: join(root, "incident"),
      HEARTBEAT_URL: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" },
    stdout: "pipe", stderr: "pipe",
  });
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

test.each([1, 12])("status check pages on %i refusal metadata warnings without forwarding journal content", (count) => {
  const result = proxyJournalStatus(`[metrics] refusal:free=5 refusal:policy-warning=${count}\nprivate prompt must stay on box`);
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("WARN Anthropic refusal metadata needs review");
  expect(result.output).not.toContain("private prompt");
  expect(result.output).not.toContain("refusal:free=5");
  expect(result.output).not.toContain("BILLING anomaly");
});

test.each([
  "[metrics] refusal:policy-warning=0 refusal:free=100",
  "[metrics] refusal:free=100 refusal:billed=20",
  "[metrics] unrelated:refusal:policy-warning=2",
])("status check ignores ordinary refusal counters and zero warnings: %s", (journal) => {
  const result = proxyJournalStatus(journal);
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain("WARN ");
});

test("refusal warnings span hourly flushes without extending unrelated billing checks", () => {
  const result = proxyJournalStatus([
    { minutesAgo: 40, message: "[metrics] refusal:policy-warning=2" },
    { minutesAgo: 50, message: "[bill] refunded in full" },
  ]);
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("WARN Anthropic refusal metadata needs review (65 min)");
  expect(result.output).not.toContain("WARN BILLING anomaly");
});

test("refusal warning lookback stays bounded", () => {
  const result = proxyJournalStatus([{ minutesAgo: 66, message: "[metrics] refusal:policy-warning=1" }]);
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain("WARN ");
});

test("refusal warning lookback supports a longer configured metrics interval", () => {
  const result = proxyJournalStatus([{ minutesAgo: 100, message: "[metrics] refusal:policy-warning=1" }], "125 min ago");
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("WARN Anthropic refusal metadata needs review (125 min)");
});
