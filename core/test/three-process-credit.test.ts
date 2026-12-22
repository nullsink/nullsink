// Boot all THREE composition roots as REAL processes and drive both financial crossings
// end-to-end: payments credits the ledger, then the proxy opens and settles a metered request. The roots are
// side-effectful wiring, no unit test imports them, and mutation testing skips them for that reason. A swapped port, a mismatched
// CREDIT_SOCK default, or a store wired to the wrong side would pass every unit test, trust-domain-isolation, and
// assert-trust-domains, and only surface at runtime. This catches exactly that class.
//
// Flow: boot all three services and hold a wallet poll open, then queue one credit in pending.db.
// Assert the credit crosses while the wallet is blocked, and one proxy request settles to its exact usage.
import { test, expect, afterEach } from "bun:test";
import { openOrderStore } from "../src/ledger/orders";
import { hashToken } from "../src/ledger/hash";
import { openDb } from "../src/ledger/db";
import { makeLedgerSocketClient } from "../src/ledger/client";
import { serveLedgerSocket } from "../src/ledger/server";
import { priceUsage } from "../src/cost";
import { Database } from "bun:sqlite";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import type { Subprocess } from "bun";

const PROXY = fileURLToPath(new URL("../src/proxy.ts", import.meta.url));
const LEDGER = fileURLToPath(new URL("../src/ledger-service.ts", import.meta.url));
const PAYMENTS = fileURLToPath(new URL("../src/payments.ts", import.meta.url));

// Two DISTINCT free localhost ports. Each :0 bind is held open until both are captured, then both released, so
// the two can never resolve to the same number (a plain "bind/read/release" twice can hand back one port twice,
// and the two HTTP services would then collide on bind). Small TOCTOU window remains — standard practice, and far
// safer than hardcoded ports that would collide when bun runs test files in parallel.
function freePortPair(): [number, number] {
  const a = Bun.serve({ port: 0, fetch: () => new Response("") });
  const b = Bun.serve({ port: 0, fetch: () => new Response("") });
  const pa = a.port;
  const pb = b.port;
  a.stop(true);
  b.stop(true);
  if (pa == null || pb == null || pa === pb) throw new Error(`bad port pair: ${pa}, ${pb}`);
  return [pa, pb];
}

const procs: Subprocess[] = [];
const servers: Array<{ stop(force?: boolean): void | Promise<void> }> = [];
let dir = "";
let releaseWallet = () => {};
afterEach(() => {
  releaseWallet();
  for (const p of procs.splice(0)) p.kill();
  for (const server of servers.splice(0)) server.stop(true);
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    dir = "";
  }
});

const spawn = (path: string, env: Record<string, string | undefined>) => {
  const p = Bun.spawn({ cmd: [process.execPath, path], env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  procs.push(p);
  return p;
};

test("an invalid payments replacement cannot pin legacy quotes to its timing", async () => {
  dir = mkdtempSync("/tmp/nullsink-order-boot-");
  const path = `${dir}/pending.db`;
  const orders = openOrderStore(path);
  try {
    orders.tryAddOrder({ rail: "monero", order_index: 1, address: "8waiting", hash: hashToken("waiting"),
      expected_atomic: 1, credit_micros: 1, received_atomic: 0, created_at: Date.now(), rate_usd: 150 }, 10);
    const p = spawn(PAYMENTS, { PAY_RAILS: "unknown", PENDING_DB_PATH: path, ORDER_TTL_MS: "3600000" });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toContain("unknown rail");
    expect(orders.openOrders()[0]!.expires_at).toBeNull();
  } finally {
    orders.db.close();
  }
});

test("sealed startup validates before ledger takeover and ordinary Tinfoil can boot with the pilot disabled", async () => {
  dir = mkdtempSync("/tmp/nullsink-sealed-boot-");
  const socket = `${dir}/ledger.sock`;
  const store = openDb(":memory:");
  const ledger = serveLedgerSocket({ path: socket, balances: store });
  const port = freePortPair()[0];
  const env = {
    PORT: String(port), HOST: "127.0.0.1", LEDGER_SOCK: socket, HOLD_ESTIMATOR: "byte",
    TINFOIL_API_KEY: "synthetic-provider-key", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
    TINFOIL_SEALED_OPERATOR_KEY_HASH: undefined, TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH: undefined,
  };
  try {
    const serving = makeLedgerSocketClient({ path: socket, sessionId: crypto.randomUUID() });
    await serving.startSession();
    const hash = hashToken("serving-token");
    const holdId = crypto.randomUUID();
    store.credit(hash, 1_000);
    expect(await serving.openHold(hash, 400, holdId)).toBe(true);
    for (const invalid of [
      { TINFOIL_SEALED_OPERATOR_KEY_HASH: "invalid-hash" },
      { TINFOIL_SEALED_OPERATOR_KEY_HASH: hash, TINFOIL_API_KEY: "", OPENAI_API_KEY: "synthetic-provider-key" },
      { TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH: "invalid-hash" },
      { TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH: hash, TINFOIL_API_KEY: "", OPENAI_API_KEY: "synthetic-provider-key" },
    ]) {
      const candidate = spawn(PROXY, { ...env, ...invalid });
      expect(await candidate.exited).toBe(1);
      expect(await new Response(candidate.stderr).text()).toContain("Sealed chat requires");
      expect(await serving.getBalance(hash)).toBe(600);
    }
    for (const [name, value] of [["METRICS_FLUSH_MS", "59999"], ["SHUTDOWN_GRACE_MS", "50001"]] as const) {
      const candidate = spawn(PROXY, { ...env, [name]: value });
      expect(await candidate.exited).toBe(1);
      expect(await new Response(candidate.stderr).text()).toContain(`invalid ${name}=`);
      expect(await serving.getBalance(hash)).toBe(600);
    }
    // Valid credentials alone do not authorize taking over a ledger without an allowance.
    const uninitialized = spawn(PROXY, { ...env, TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH: hash });
    expect(await uninitialized.exited).toBe(1);
    expect(await serving.getBalance(hash)).toBe(600);
    expect(await serving.settleHold(holdId, 125)).toBe(true);
    expect(await serving.getBalance(hash)).toBe(875);

    const ordinary = spawn(PROXY, env);
    const ready = await ordinary.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("listening on");
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(base + "/sealed/v1/chat/completions", { method: "POST" })).status).toBe(404);
    for (const [method, path] of [["GET", "catalog"], ["GET", ".well-known/tinfoil-attestation"],
      ["GET", "replica-attestation"], ["POST", "v1/chat/completions"]] as const) {
      expect((await fetch(base + "/sealed-gateway/" + path, { method })).status).toBe(404);
    }
    const models = await fetch(base + "/v1/models");
    expect(models.status).toBe(200);
    expect(await models.json()).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ id: "gpt-oss-120b" })]) });
  } finally {
    ledger.stop();
    store.db.close();
  }
}, 10_000);

test.each(["disabled", "exhausted", "exhausted with replica selection"])("payments and metering work with the gateway %s", async mode => {
  const enabled = mode !== "disabled";
  const pick = mode === "exhausted with replica selection";
  dir = mkdtempSync("/tmp/nullsink-3proc-");
  const balancesDb = `${dir}/balances.db`;
  const pendingDb = `${dir}/pending.db`;
  const creditSock = `${dir}/credit.sock`;
  const ledgerSock = `${dir}/ledger.sock`;
  const token = "smoke-token-three-process";
  const model = "claude-opus-4-8";
  const usage = { input_tokens: 10, output_tokens: 2 };
  const upstreamRequests: Array<{ path: string; apiKey: string | null; model?: string }> = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as { model?: string };
      upstreamRequests.push({
        path: new URL(req.url).pathname,
        apiKey: req.headers.get("x-api-key"),
        model: body.model,
      });
      return Response.json({
        id: "msg_three_process",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage,
      });
    },
  });
  servers.push(upstream);

  let walletRequested = false, walletReturned = false;
  const heldWallet = new Promise<void>((resolve) => { releaseWallet = resolve; });
  const wallet = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if ((await req.json() as { method?: string }).method === "get_transfers") {
      walletRequested = true;
      await heldWallet;
      walletReturned = true;
    }
    return Response.json({ jsonrpc: "2.0", id: "0", result: { in: [] } });
  } });
  servers.push(wallet);

  // A separate pending order makes the on-chain poll call the held wallet. Credit is queued after it blocks.
  const seed = openOrderStore(pendingDb);
  expect(seed.tryAddOrder({ rail: "monero", order_index: 1, address: "8waiting", hash: hashToken("waiting-order"),
    expected_atomic: 1_000_000, credit_micros: 2_000_000, received_atomic: 0, created_at: Date.now(), rate_usd: 150 }, 1_000)).toBe(true);
  seed.db.close();

  if (enabled) {
    const pilot = openDb(balancesDb);
    pilot.db.run("INSERT INTO gateway_allowance (singleton, ceiling, used) VALUES (1, 2, 2)");
    pilot.db.close();
  }

  const [proxyPort, paymentsPort] = freePortPair();

  // Ledger starts first and publishes both capabilities. This mirrors systemd's Before= readiness contract;
  // the proxy's startSession is deliberately fail-closed and must not race an absent socket in this harness.
  spawn(LEDGER, { DB_PATH: balancesDb, LEDGER_SOCK: ledgerSock, CREDIT_SOCK: creditSock });
  for (let i = 0; i < 50; i++) {
    if (existsSync(ledgerSock) && existsSync(creditSock)
      && statSync(ledgerSock).isSocket() && statSync(creditSock).isSocket()) break;
    await Bun.sleep(100);
  }
  expect(existsSync(ledgerSock) && existsSync(creditSock)).toBe(true);

  // Proxy has no DB and no credit capability. Its upstream is deterministic, local, and records the forwarded
  // path/auth/model so this test proves the public metering path as well as the ledger socket round-trips.
  spawn(PROXY, {
    PORT: String(proxyPort), HOST: "127.0.0.1", ANTHROPIC_API_KEY: "upstream-secret",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}`, HOLD_ESTIMATOR: "byte", LEDGER_SOCK: ledgerSock,
    TINFOIL_API_KEY: "synthetic-provider-key",
    TINFOIL_SEALED_OPERATOR_KEY_HASH: enabled ? hashToken("sealed-operator") : undefined,
    TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH: enabled ? hashToken("gateway-operator") : undefined,
    TINFOIL_SEALED_GATEWAY_PICK: pick ? "1" : undefined,
  });
  // The independent sender must keep delivering even while the on-chain poll is unresolved.
  spawn(PAYMENTS, {
    PAYMENTS_PORT: String(paymentsPort), HOST: "127.0.0.1", PAY_RAILS: "monero",
    MONERO_WALLET_RPC_URL: `http://127.0.0.1:${wallet.port}/json_rpc`, MONERO_TIMEOUT_MS: "600000", PENDING_DB_PATH: pendingDb, CREDIT_SOCK: creditSock, POLL_INTERVAL_MS: "1000",
  });

  for (let i = 0; i < 50 && !walletRequested; i++) await Bun.sleep(100);
  expect(walletRequested).toBe(true);
  const queued = openOrderStore(pendingDb);
  expect(queued.openOrders("monero")[0]!.expires_at).toBeGreaterThan(0);
  expect(queued.enqueueCredit("smoke-tx-1", hashToken(token), 5_000_000, Date.now())).toBe(true);
  queued.db.close();

  // Poll /balance on the proxy until the credit has crossed (or time out). Connection-refused early just retries.
  const balUrl = `http://127.0.0.1:${proxyPort}/balance`;
  let crossed = false;
  for (let i = 0; i < 40 && !crossed; i++) {
    await Bun.sleep(500);
    try {
      const r = await fetch(balUrl, { headers: { "x-api-key": token } });
      if (r.ok) {
        const body = (await r.json()) as { balance_usd?: number };
        if (body.balance_usd === 5) crossed = true;
      }
    } catch {
      /* proxy not up yet — retry */
    }
  }
  expect(crossed).toBe(true); // the credit crossed the socket and is visible through the metered read path
  expect(walletReturned).toBe(false); // no wallet result was needed to deliver this already-queued credit
  releaseWallet();

  // The funded caller cannot access either pilot, even if the gateway is enabled.
  const request = (method: string, path: string, key: string) => fetch(`http://127.0.0.1:${proxyPort}/${path}`, {
    method, headers: { authorization: `Bearer ${key}` },
  });
  const routerChat = "sealed/v1/chat/completions";
  const gatewayChat = "sealed-gateway/v1/chat/completions";
  const evidence = "sealed-gateway/.well-known/tinfoil-attestation";
  const selection = "sealed-gateway/replica-attestation";
  expect((await request("GET", selection, token)).status).toBe(pick ? 401 : 404);
  expect((await request("GET", selection, "gateway-operator")).status).toBe(pick ? 400 : 404);
  expect((await request("POST", selection, "gateway-operator")).status).toBe(404);
  expect((await request("GET", selection + "/timestamped", "gateway-operator")).status).toBe(404);
  for (const [method, path] of [["POST", routerChat], ["GET", "sealed-gateway/catalog"], ["GET", evidence], ["POST", gatewayChat]] as const) {
    expect((await request(method, path, token)).status).toBe(enabled ? 401 : 404);
    if (enabled) {
      const other = path === routerChat ? "gateway-operator" : "sealed-operator";
      expect((await request(method, path, other)).status).toBe(401);
    }
  }
  if (enabled) {
    // Each operator reaches validation only on its own route. No provider dispatch.
    expect((await request("POST", routerChat, "sealed-operator")).status).toBe(400);
    expect((await request("GET", evidence, "gateway-operator")).status).toBe(400);
    expect((await request("POST", gatewayChat, "gateway-operator")).status).toBe(400);
    expect((await request("GET", gatewayChat, "gateway-operator")).status).toBe(404);
  }

  const metered = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token },
    body: JSON.stringify({
      model,
      max_tokens: 2,
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  expect(metered.status).toBe(200);
  expect((await metered.json()) as object).toMatchObject({ model, usage });
  expect(upstreamRequests).toEqual([
    { path: "/v1/messages", apiKey: "upstream-secret", model },
  ]);

  const expectedBalance = 5_000_000 - priceUsage(model, usage);
  const ledger = new Database(balancesDb, { readonly: true });
  try {
    expect(
      ledger.query<{ balance: number }, [string]>("SELECT balance FROM tokens WHERE hash = ?").get(hashToken(token)),
    ).toEqual({ balance: expectedBalance });
    expect(ledger.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM holds").get()).toEqual({ n: 0 });
    expect(ledger.query("SELECT used, rejected FROM gateway_allowance").get()).toEqual(enabled ? { used: 2, rejected: 0 } : null);
  } finally {
    ledger.close();
  }

  // Exactly once + no loss: the outbox row acks, scrubs, and drains right after the credit lands. The ack is a WRITE in the
  // PAYMENTS process, so across our separate reader connection it can lag the /balance visibility by a WAL tick
  // (more so under load) — poll briefly for the drained state instead of reading once and racing it. The balance
  // being exactly 5 (not 10) across the poll ticks that ran already proves creditOnce's idempotency held.
  let drained = false;
  for (let i = 0; i < 25 && !drained; i++) {
    const check = openOrderStore(pendingDb);
    drained = check.listUnackedCredits().length === 0;
    check.db.close();
    if (!drained) await Bun.sleep(200);
  }
  expect(drained).toBe(true); // no credit stuck unacked — delivery completed exactly once
}, 45_000);
