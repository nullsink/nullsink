// Execute the production backup path against real SQLite files. These tests pin the Step 2 boundary that
// static shell-shape assertions cannot: only a validated pair gets a final artifact name, routine reports are
// aggregate-only, and a report failure does not erase a usable recovery artifact.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BACKUP = fileURLToPath(new URL("../deploy/backup.sh", import.meta.url));
const LABEL_EXPORT = fileURLToPath(
  new URL("../deploy/backup-bitcoin-labels.sh", import.meta.url),
);
const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const ADDRESS = "bc1q-private-open-order-address";
const ORDER_ID = "private-payment-txid:7";
const workdirs: string[] = [];

afterEach(() => {
  for (const dir of workdirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): { root: string; db: string; backups: string; bin: string; ageMarker: string } {
  const root = mkdtempSync(join(tmpdir(), "nullsink-backup-test-"));
  workdirs.push(root);
  const db = join(root, "db");
  const backups = join(root, "backups");
  const bin = join(root, "bin");
  mkdirSync(db);
  mkdirSync(backups);
  mkdirSync(bin);
  const ageMarker = join(root, "age-called");
  const fakeAge = join(bin, "age");
  writeFileSync(fakeAge, '#!/bin/sh\n[ -z "${FAKE_AGE_MARKER:-}" ] || : > "$FAKE_AGE_MARKER"\ncp "$5" "$4"\n');
  chmodSync(fakeAge, 0o755);
  return { root, db, backups, bin, ageMarker };
}

function seedDatabases(
  balancesDir: string,
  options: { tokensTable?: boolean; missingTombstoneMarker?: boolean } = {},
  pendingDir = balancesDir,
): void {
  const balances = new Database(join(balancesDir, "balances.db"));
  if (options.tokensTable !== false) {
    balances.run("CREATE TABLE tokens (hash TEXT PRIMARY KEY, balance INTEGER NOT NULL)");
    balances.run("INSERT INTO tokens VALUES (?, ?), (?, ?)", [HASH, 7_500_000, OTHER_HASH, 2_500_000]);
  }
  balances.run("CREATE TABLE applied_orders (order_id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  if (!options.missingTombstoneMarker) balances.run("INSERT INTO applied_orders VALUES ('delivered-order', 1000)");
  balances.close();

  const pending = new Database(join(pendingDir, "pending.db"));
  pending.run(`CREATE TABLE pending_orders (
    rail TEXT NOT NULL, order_index INTEGER NOT NULL, address TEXT NOT NULL, hash TEXT NOT NULL,
    expected_atomic INTEGER NOT NULL, credit_micros INTEGER NOT NULL, received_atomic INTEGER NOT NULL,
    created_at INTEGER NOT NULL, rate_usd REAL NOT NULL, seen_at INTEGER,
    PRIMARY KEY (rail, order_index)
  )`);
  pending.run("INSERT INTO pending_orders VALUES ('bitcoin', 7, ?, ?, 1000, 20000000, 0, 1000, 1, 2000)", [ADDRESS, HASH]);
  pending.run(`CREATE TABLE credit_outbox (
    idempotency_key TEXT PRIMARY KEY, hash TEXT NOT NULL, micros INTEGER NOT NULL,
    created_at INTEGER NOT NULL, acked_at INTEGER
  )`);
  pending.run("INSERT INTO credit_outbox VALUES (?, ?, 10000000, 3000, NULL)", [ORDER_ID, HASH]);
  pending.run("INSERT INTO credit_outbox VALUES ('delivered-order', '', 0, 500, 1000)");
  pending.run(`CREATE TABLE revenue (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, asset TEXT NOT NULL, asset_atomic INTEGER NOT NULL,
    scale INTEGER NOT NULL, usd_micros INTEGER NOT NULL, gross_micros INTEGER NOT NULL
  )`);
  pending.run("INSERT INTO revenue VALUES (1, 1784505600000, 'monero', 1, 1000000000000, 10000000, 11000000)");
  pending.run("INSERT INTO revenue VALUES (2, 1784509200000, 'monero', 2, 1000000000000, 5000000, 5500000)");
  pending.run("INSERT INTO revenue VALUES (3, 1784505600000, 'bitcoin', 3, 100000000, 20000000, 22000000)");
  pending.close();
}

function runBackup(env: Record<string, string>) {
  const inheritedEnv = { ...process.env };
  delete inheritedEnv.BALANCES_DB_PATH;
  delete inheritedEnv.PENDING_DB_PATH;

  return Bun.spawnSync({
    cmd: ["bash", BACKUP],
    env: { ...inheritedEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("backup publishes a validated encrypted artifact and an aggregate-only report", () => {
  const w = workspace();
  seedDatabases(w.db);
  const oldArtifact = join(w.backups, "backup-20000101T000000Z.tar.age");
  const oldReport = join(w.backups, "report-20000101T000000Z.json");
  writeFileSync(oldArtifact, "old");
  writeFileSync(oldReport, "old");

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_KEEP: "1",
    BACKUP_AGE_RECIPIENT: "age1test",
    FAKE_AGE_MARKER: w.ageMarker,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);

  const names = readdirSync(w.backups).sort();
  const artifactName = names.find((name) => /^backup-.*\.tar\.age$/.test(name));
  const reportName = names.find((name) => /^report-.*\.json$/.test(name));
  expect(artifactName).toBeDefined();
  expect(reportName).toBeDefined();
  expect(names.some((name) => name.includes(".partial."))).toBe(false);
  expect(names).not.toContain("backup-20000101T000000Z.tar.age");
  expect(names).not.toContain("report-20000101T000000Z.json");
  expect(statSync(join(w.backups, artifactName!)).mode & 0o777).toBe(0o600);
  expect(statSync(join(w.backups, reportName!)).mode & 0o777).toBe(0o600);

  const raw = readFileSync(join(w.backups, reportName!), "utf8");
  const report = JSON.parse(raw);
  expect(Object.keys(report)).toEqual(["schema_version", "snapshot", "finance", "operations"]);
  expect(report.schema_version).toBe(1);
  expect(report.snapshot.artifact).toBe(artifactName);
  expect(report.snapshot.validation).toBe("restore-dry-run-ok");
  expect(report.finance.liability).toEqual({ outstanding_micros: "10000000" });
  expect(report.finance.revenue_by_day_asset).toEqual([
    { date: "2026-07-20", asset: "bitcoin", sales: 1, credited_micros: "20000000", gross_micros: "22000000" },
    { date: "2026-07-20", asset: "monero", sales: 2, credited_micros: "15000000", gross_micros: "16500000" },
  ]);
  expect(report.operations.open_orders).toEqual({ count: 1, credit_micros: "20000000", payment_seen: 1 });
  expect(report.operations.undelivered_credits.count).toBe(1);
  expect(report.operations.undelivered_credits.micros).toBe("10000000");
  expect(report.operations.undelivered_credits.oldest_age_seconds).toBeGreaterThan(0);

  for (const forbidden of [HASH, OTHER_HASH, ADDRESS, ORDER_ID, "delivered-order"]) expect(raw).not.toContain(forbidden);
});

test("retired inline transfer settings cannot execute commands or interrupt pair publication", () => {
  const w = workspace();
  seedDatabases(w.db);
  const pushMarker = join(w.root, "push-called");
  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_AGE_RECIPIENT: "age1test",
    BACKUP_PUSH_CMD: ': > "$FAKE_PUSH_MARKER"; exit 9',
    BACKUP_PUSH_ALLOW_PLAINTEXT: "1",
    FAKE_PUSH_MARKER: pushMarker,
  });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  expect(existsSync(pushMarker)).toBe(false);
  const names = readdirSync(w.backups);
  const reportName = names.find((name) => /^report-.*\.json$/.test(name));
  expect(reportName).toBeDefined();
  const report = JSON.parse(readFileSync(join(w.backups, reportName!), "utf8"));
  expect(names).toContain(report.snapshot.artifact);
  expect(names).toHaveLength(2);
});

test("backup snapshots a matched pair from explicit, separate state directories", () => {
  const w = workspace();
  const balancesDir = join(w.root, "proxy-state");
  const pendingDir = join(w.root, "payments-state");
  mkdirSync(balancesDir);
  mkdirSync(pendingDir);
  seedDatabases(balancesDir, {}, pendingDir);
  const labelsPath = join(pendingDir, "bitcoin-wallet-labels.json");
  const fakeCurl = join(w.bin, "curl");
  writeFileSync(
    fakeCurl,
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then out="$2"; shift 2; else shift; fi
done
printf '%s' '{"result":[{"address":"bc1qtest","label":"order:7"}],"error":null}' > "$out"
`,
  );
  chmodSync(fakeCurl, 0o755);
  const exported = Bun.spawnSync(["bash", LABEL_EXPORT], {
    env: {
      ...process.env,
      PATH: `${w.bin}:${process.env.PATH}`,
      PAY_RAILS: "bitcoin,monero",
      BITCOIN_RPC_URL: "http://node.test/wallet/nullsink",
      BITCOIN_LABELS_PATH: labelsPath,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(exported.exitCode, exported.stderr.toString()).toBe(0);

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    BALANCES_DB_PATH: join(balancesDir, "balances.db"),
    PENDING_DB_PATH: join(pendingDir, "pending.db"),
    BITCOIN_LABELS_PATH: labelsPath,
    BACKUP_DIR: w.backups,
    BACKUP_AGE_RECIPIENT: "age1test",
    FAKE_AGE_MARKER: w.ageMarker,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);

  const names = readdirSync(w.backups);
  const artifactName = names.find((name) => /^backup-.*\.tar\.age$/.test(name));
  const reportName = names.find((name) => /^report-.*\.json$/.test(name));
  expect(artifactName).toBeDefined();
  expect(reportName).toBeDefined();

  const members = Bun.spawnSync(["tar", "-tf", join(w.backups, artifactName!)]);
  expect(members.exitCode, members.stderr.toString()).toBe(0);
  expect(members.stdout.toString().trim().split("\n").sort()).toEqual([
    "balances.db",
    "bitcoin-wallet-labels.json",
    "pending.db",
  ]);

  const report = JSON.parse(readFileSync(join(w.backups, reportName!), "utf8"));
  expect(report.finance.liability).toEqual({ outstanding_micros: "10000000" });
  expect(report.finance.revenue_by_day_asset).toHaveLength(2);
  expect(report.operations.open_orders.count).toBe(1);
});

test("backup can publish finalized files to one dedicated export group", () => {
  const w = workspace();
  seedDatabases(w.db);
  const group = Bun.spawnSync(["id", "-gn"], { stdout: "pipe" }).stdout.toString().trim();

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_AGE_RECIPIENT: "age1test",
    BACKUP_EXPORT_GROUP: group,
    FAKE_AGE_MARKER: w.ageMarker,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);

  const names = readdirSync(w.backups);
  const artifactName = names.find((name) => /^backup-.*\.tar\.age$/.test(name));
  const reportName = names.find((name) => /^report-.*\.json$/.test(name));
  expect(statSync(join(w.backups, artifactName!)).mode & 0o777).toBe(0o640);
  expect(statSync(join(w.backups, reportName!)).mode & 0o777).toBe(0o640);
});

test("backup refuses to expose a plaintext archive through the collector group", () => {
  const w = workspace();
  seedDatabases(w.db);
  const group = Bun.spawnSync(["id", "-gn"], { stdout: "pipe" }).stdout.toString().trim();

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_EXPORT_GROUP: group,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode).not.toBe(0);
  expect(output).toContain("plaintext archives must not enter the export boundary");
  expect(readdirSync(w.backups)).toEqual([]);
});

test("backup validates the matched pair before invoking encryption or publishing a final name", () => {
  const w = workspace();
  seedDatabases(w.db, { missingTombstoneMarker: true });

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_AGE_RECIPIENT: "age1test",
    FAKE_AGE_MARKER: w.ageMarker,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode).not.toBe(0);
  expect(output).toContain("scrubbed credit tombstone(s) have no matching ledger marker");
  expect(readdirSync(w.backups)).toEqual([]);
});

test("a report-schema failure leaves the already validated recovery artifact intact", () => {
  const w = workspace();
  seedDatabases(w.db, { tokensTable: false });

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_AGE_RECIPIENT: "age1test",
    FAKE_AGE_MARKER: w.ageMarker,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode).not.toBe(0);
  expect(output).toContain("no such table: tokens");
  expect(readdirSync(w.backups).filter((name) => /^backup-.*\.tar\.age$/.test(name))).toHaveLength(1);
  expect(readdirSync(w.backups).filter((name) => /^report-.*\.json$/.test(name))).toHaveLength(0);
});

test("a provider-only box without pending.db still emits a valid liability report", () => {
  const w = workspace();
  seedDatabases(w.db);
  rmSync(join(w.db, "pending.db"));

  const result = runBackup({
    PATH: `${w.bin}:${process.env.PATH}`,
    DB_DIR: w.db,
    BACKUP_DIR: w.backups,
    BACKUP_AGE_RECIPIENT: "age1test",
    FAKE_AGE_MARKER: w.ageMarker,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  const reportName = readdirSync(w.backups).find((name) => /^report-.*\.json$/.test(name));
  const report = JSON.parse(readFileSync(join(w.backups, reportName!), "utf8"));
  expect(report.finance.revenue_by_day_asset).toEqual([]);
  expect(report.finance.liability).toEqual({ outstanding_micros: "10000000" });
  expect(report.operations.open_orders).toEqual({ count: 0, credit_micros: "0", payment_seen: 0 });
  expect(report.operations.undelivered_credits).toEqual({ count: 0, micros: "0", oldest_age_seconds: null });
});
