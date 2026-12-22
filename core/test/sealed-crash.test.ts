import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/ledger/db";
import { hashToken } from "../src/ledger/hash";
import { sealedHoldMicros } from "../src/sealed-pricing";

const worker = fileURLToPath(new URL("./support/sealed-chaos-service.ts", import.meta.url));
const token = "crash-test-operator";
const startingBalance = 1_000_000;
const frame = Buffer.concat([Buffer.from([0, 0, 0, 17]), Buffer.alloc(17, 0xab)]);
const report = "prompt=40,completion=10,total=50,model=gpt-oss-120b,cost_usd=0.000012";
const debit = 12;

let dir: string;
const cleanup: Array<() => Promise<void> | void> = [];
beforeEach(() => { dir = mkdtempSync("/tmp/nsk-crash-"); }); // Unix socket paths are limited to ~104 bytes on macOS.
afterEach(async () => {
  try {
    await Promise.all(cleanup.splice(0).map(stop => stop()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function child(role: string, ...args: string[]) {
  const proc = spawn(process.execPath, [worker, role, join(dir, "ledger.sock"), ...args], { env: {}, stdio: "pipe" });
  const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (_code, signal) => resolve(signal));
  });
  async function kill() {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await exited;
  }
  cleanup.push(kill);
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let errors = "";
  proc.stderr.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-4096); });
  async function message() {
    const { done, value } = await lines.next();
    if (done) throw new Error(`${role} exited before its expected message: ${errors}`);
    return JSON.parse(value);
  }
  return { exited, kill, message };
}

async function ledger(seed = "", fault = "") {
  const service = child("ledger", join(dir, "balances.db"), seed, fault);
  expect(await service.message()).toEqual({ ready: true });
  return service;
}

async function relay(providerPort: number, gateway = false) {
  const service = child(gateway ? "gateway" : "relay", String(providerPort), token);
  const ready = await service.message();
  return { ...service, ...ready as { port: number; recoveredHolds: number; recoveredMicros: number } };
}

// Inspect the on-disk WAL-backed database through a separate read-only connection at each checkpoint.
function state() {
  const db = new Database(join(dir, "balances.db"), { readonly: true });
  try {
    return db.query(`SELECT balance, (SELECT count(*) FROM holds) AS holds,
      (SELECT count(*) FROM settled_holds) AS settled FROM tokens WHERE hash = ?`).get(hashToken(token));
  } finally {
    db.close();
  }
}

function provider() {
  const arrived = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    calls++;
    arrived.resolve();
    await reply.promise;
    return new Response(frame, { headers: { "ehbp-response-nonce": "ba".repeat(32), "x-tinfoil-usage-metrics": report } });
  } });
  cleanup.push(async () => { reply.resolve(); await server.stop(true); });
  return { port: server.port!, arrived: arrived.promise, reply: reply.resolve, calls: () => calls };
}

function chat(port: number, gateway = false) {
  const mount = gateway ? "/sealed-gateway" : "/sealed";
  return fetch(`http://127.0.0.1:${port}${mount}/v1/chat/completions`, {
    method: "POST", body: frame, signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, "ehbp-encapsulated-key": "ab".repeat(32),
      "x-tinfoil-enclave-url": gateway ? "https://replica.test" : "https://inference.tinfoil.sh",
      ...(gateway ? { "x-tinfoil-seal": "replica.test", "x-tinfoil-model": "gpt-oss-120b", "x-nullsink-max-output-tokens": "32" } : {}) },
  });
}

test.each(["router", "gateway"])("killing the %s relay refunds once without restoring uncertain capacity", async route => {
  const gateway = route === "gateway";
  if (gateway) {
    const { db } = openDb(join(dir, "balances.db"));
    db.run("INSERT INTO gateway_allowance (singleton, ceiling) VALUES (1, 2)");
    db.close();
  }
  const upstream = provider();
  const firstLedger = await ledger(token);
  const firstRelay = await relay(upstream.port, gateway);
  const status = chat(firstRelay.port, gateway).then(res => res.status, () => 0);
  await upstream.arrived;
  const reserved = { balance: startingBalance - sealedHoldMicros(), holds: 1, settled: 0 };
  expect(state()).toEqual(reserved);

  await firstRelay.kill();
  expect(await firstRelay.exited).toBe("SIGKILL");
  await firstLedger.kill();
  expect(await firstLedger.exited).toBe("SIGKILL");
  expect(await status).toBe(0);
  expect(state()).toEqual(reserved);
  await ledger();
  const secondRelay = await relay(upstream.port, gateway);
  expect([secondRelay.recoveredHolds, secondRelay.recoveredMicros]).toEqual([1, sealedHoldMicros()]);
  expect(state()).toEqual({ balance: startingBalance, holds: 0, settled: 0 });

  await secondRelay.kill();
  const thirdRelay = await relay(upstream.port, gateway);
  expect(thirdRelay.recoveredHolds).toBe(0);
  if (gateway) {
    upstream.reply(); // A mistaken second dispatch should fail the assertion without waiting for timeout.
    const denied = await chat(thirdRelay.port, gateway);
    expect(denied.status).toBe(503);
    expect(denied.headers.get("x-should-retry")).toBe("false");
    const db = new Database(join(dir, "balances.db"), { readonly: true });
    try {
      expect(db.query("SELECT active, unresolved, remaining, fault, rejected FROM gateway_allowance_status").get())
        .toEqual({ active: 0, unresolved: 1, remaining: 1, fault: 1, rejected: 1 });
    } finally {
      db.close();
    }
  }
  expect(state()).toEqual({ balance: startingBalance, holds: 0, settled: 0 });
  expect(upstream.calls()).toBe(1);
}, 15_000);

test("a ledger crash after commit replays the sealed settlement without another charge or generation", async () => {
  const upstream = provider();
  const firstLedger = await ledger(token, "kill-after-settle");
  const firstRelay = await relay(upstream.port);
  const response = chat(firstRelay.port);
  await upstream.arrived;
  upstream.reply();
  expect(await firstLedger.exited).toBe("SIGKILL");
  const committed = { balance: startingBalance - debit, holds: 0, settled: 1 };
  expect(state()).toEqual(committed);

  const secondLedger = await ledger();
  // The production socket client replays the original hold ID and debit. Only a matching tombstone
  // yields already_settled; an inference retry or a fresh hold would take a different path.
  expect(await secondLedger.message()).toEqual({ replayed: "settle_hold" });
  const res = await response;
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(frame);
  expect(state()).toEqual(committed);

  await firstRelay.kill();
  expect((await relay(upstream.port)).recoveredHolds).toBe(0);
  expect(state()).toEqual({ balance: startingBalance - debit, holds: 0, settled: 0 });
  expect(upstream.calls()).toBe(1);
}, 15_000);
