// Real receiver contract; never connects to an existing node. See docs/testing/lightning-receiver.md.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

process.umask(0o077);
const work = mkdtempSync(join(tmpdir(), "nullsink-lightning-regtest-"));
const bitcoinDir = join(work, "bitcoin");
mkdirSync(bitcoinDir);
const bitcoinBin = process.env.BITCOIN_BIN_DIR;
const lightningBin = process.env.LND_BIN_DIR;
if (!bitcoinBin || !lightningBin) throw new Error("BITCOIN_BIN_DIR and LND_BIN_DIR must contain the verified pinned binaries");
const bitcoind = resolve(bitcoinBin, "bitcoind");
const bitcoinCli = resolve(bitcoinBin, "bitcoin-cli");
const lnd = resolve(lightningBin, "lnd");
const lncli = resolve(lightningBin, "lncli");
const children: Bun.Subprocess[] = [];
const passes: string[] = [];
type Json = Record<string, any>;
type Node = { name: string; dir: string; p2p: number; rpc: number; rest: number; child?: Bun.Subprocess };

function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label);
}
function pass(label: string) {
  passes.push(label);
  console.log(`PASS ${label}`);
}
async function run(args: string[], timeoutMs = 30_000): Promise<string> {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    check(code === 0, `${args[0]?.split("/").at(-1)} failed (${code}): ${stderr.trim()}`);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}
async function waitFor(label: string, test: () => Promise<boolean>, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try { if (await test()) return; } catch (error) { last = error; }
    await Bun.sleep(250);
  }
  throw new Error(`${label} timed out${last ? `: ${last}` : ""}`);
}
async function allocatePorts(count: number): Promise<number[]> {
  const reservations = [];
  const ports = [];
  for (let i = 0; i < count; i++) {
    const server = createServer();
    await new Promise<void>((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
    const address = server.address();
    check(address && typeof address !== "string", "port allocation failed");
    reservations.push(server);
    ports.push(address.port);
  }
  await Promise.all(reservations.map((server) => new Promise<void>((done) => server.close(() => done()))));
  return ports;
}
function start(args: string[], label: string) {
  const log = Bun.file(join(work, `${label}.log`));
  const child = Bun.spawn(args, { stdout: log, stderr: log });
  children.push(child);
  return child;
}
async function stop(child: Bun.Subprocess) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try { await child.exited; } finally { clearTimeout(timer); }
}
const btc = (...args: string[]) => run([bitcoinCli, `-datadir=${bitcoinDir}`, "-regtest", ...args]);
const admin = async (node: Node, ...args: string[]): Promise<Json> => {
  const output = await run([lncli, `--lnddir=${node.dir}`, "--network=regtest", `--rpcserver=127.0.0.1:${node.rpc}`, ...args]);
  if (args[0] === "bakemacaroon" && output.startsWith("Macaroon saved to")) return {};
  return output ? JSON.parse(output) : {};
};
function launchNode(node: Node, suffix = "") {
  node.child = start([lnd, `--lnddir=${node.dir}`], node.name + suffix);
}
async function ready(node: Node) {
  await waitFor(`${node.name} synced startup`, async () => {
    check(node.child?.exitCode === null, `${node.name} exited; see its private log`);
    return (await admin(node, "getinfo")).synced_to_chain === true;
  }, 120_000);
}

async function main() {
  check((await run([bitcoind, `-datadir=${bitcoinDir}`, "-version"])).startsWith("Bitcoin Core daemon version v31.1.0"), "requires Bitcoin Core 31.1");
  check((await run([lnd, "--version"])).startsWith("lnd version 0.21.3-beta "), "requires LND 0.21.3-beta");
  const ports = await allocatePorts(9);
  const [rpc, zmqBlock, zmqTx] = ports as [number, number, number];
  writeFileSync(join(bitcoinDir, "bitcoin.conf"), [
    "regtest=1", "server=1", "listen=0", "networkactive=0", "dnsseed=0", "discover=0", "fallbackfee=0.0002",
    `rpcuser=regtest`, `rpcpassword=${crypto.randomUUID()}`, "[regtest]", `rpcport=${rpc}`, "rpcbind=127.0.0.1", "rpcallowip=127.0.0.1",
    `zmqpubrawblock=tcp://127.0.0.1:${zmqBlock}`, `zmqpubrawtx=tcp://127.0.0.1:${zmqTx}`, "",
  ].join("\n"));
  const bitcoin = start([bitcoind, `-datadir=${bitcoinDir}`, "-regtest", "-daemon=0"], "bitcoin");
  await waitFor("Bitcoin regtest startup", async () => {
    check(bitcoin.exitCode === null, "Bitcoin exited; see its private log");
    return JSON.parse(await btc("getblockchaininfo")).chain === "regtest";
  });
  await btc("createwallet", "miner");
  const mineAddress = await btc("getnewaddress");
  const mine = (count: number) => btc("generatetoaddress", String(count), mineAddress);
  await mine(101);
  const makeNode = (name: string, offset: number): Node => {
    const node = { name, dir: join(work, name), p2p: ports[offset]!, rpc: ports[offset + 1]!, rest: ports[offset + 2]! };
    mkdirSync(node.dir);
    const rpcPassword = readFileSync(join(bitcoinDir, "bitcoin.conf"), "utf8").match(/^rpcpassword=(.+)$/m)![1];
    writeFileSync(join(node.dir, "lnd.conf"), [
      "[Application Options]", "noseedbackup=1", `alias=${name}`, `listen=127.0.0.1:${node.p2p}`,
      `rpclisten=127.0.0.1:${node.rpc}`, `restlisten=127.0.0.1:${node.rest}`, "tlsextraip=127.0.0.1",
      "[Bitcoin]", "bitcoin.active=1", "bitcoin.regtest=1", "bitcoin.node=bitcoind",
      "[Bitcoind]", `bitcoind.rpchost=127.0.0.1:${rpc}`, "bitcoind.rpcuser=regtest", `bitcoind.rpcpass=${rpcPassword}`,
      `bitcoind.zmqpubrawblock=tcp://127.0.0.1:${zmqBlock}`, `bitcoind.zmqpubrawtx=tcp://127.0.0.1:${zmqTx}`, "",
    ].join("\n"));
    launchNode(node);
    return node;
  };
  const receiver = makeNode("receiver", 3);
  const payer = makeNode("payer", 6);
  await Promise.all([ready(receiver), ready(payer)]);
  const receiverKey = (await admin(receiver, "getinfo")).identity_pubkey;
  const macaroonPath = join(receiver.dir, "receiver.macaroon");
  await admin(receiver, "bakemacaroon", `--save_to=${macaroonPath}`,
    ...["AddInvoice", "LookupInvoice", "GetInfo", "ListChannels"].map((method) => `uri:/lnrpc.Lightning/${method}`));
  const macaroon = readFileSync(macaroonPath).toString("hex");
  const ca = readFileSync(join(receiver.dir, "tls.cert"), "utf8");
  async function request(path: string, body?: Json): Promise<{ status: number; body: Json }> {
    const result = await fetch(`https://127.0.0.1:${receiver.rest}${path}`, {
      method: body ? "POST" : "GET", headers: { "Grpc-Metadata-macaroon": macaroon, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}), tls: { ca, rejectUnauthorized: true }, signal: AbortSignal.timeout(10_000),
    });
    return { status: result.status, body: await result.json() as Json };
  }
  async function api(path: string, body?: Json): Promise<Json> {
    const result = await request(path, body);
    check(result.status === 200, `${path} HTTP ${result.status}: ${JSON.stringify(result.body)}`);
    return result.body;
  }
  const info = await api("/v1/getinfo");
  check(info.identity_pubkey === receiverKey && info.chains[0]?.network === "regtest", "receiver identity/network binding");
  check(Array.isArray((await api("/v1/channels")).channels), "ListChannels schema");
  for (const [path, body] of [
    ["/v1/transactions", { addr: mineAddress, amount: "1" }], ["/v1/stop", {}],
  ] as const) {
    const result = await request(path, body);
    // This LND version maps macaroon authorization errors to gRPC Unknown (2), HTTP 500.
    check(result.status === 500 && result.body.code === 2 && result.body.message === "permission denied", `${path} must deny spend/admin; got ${result.status} ${JSON.stringify(result.body)}`);
  }
  pass("verified TLS; exact four-RPC macaroon allows GetInfo/ListChannels and denies SendCoins/StopDaemon");
  const fundingAddress = (await admin(payer, "newaddress", "p2wkh")).address;
  await btc("sendtoaddress", fundingAddress, "0.05");
  await mine(6);
  await waitFor("payer confirmed funds", async () => BigInt((await admin(payer, "walletbalance")).confirmed_balance) >= 5_000_000n);
  await ready(payer);
  await admin(payer, "connect", `${receiverKey}@127.0.0.1:${receiver.p2p}`);
  await admin(payer, "openchannel", `--node_key=${receiverKey}`, "--local_amt=2000000", "--private", "--sat_per_vbyte=2");
  await mine(6);
  await waitFor("active private channel", async () => (await api("/v1/channels")).channels.some((channel: Json) => channel.active && channel.private));
  await ready(payer);
  // LND omits hints for unadvertised peers. A public channel makes this test peer eligible.
  await admin(payer, "openchannel", `--node_key=${receiverKey}`, "--local_amt=1000000", "--sat_per_vbyte=2");
  await mine(6);
  await waitFor("advertised peer", async () => (await admin(receiver, "describegraph")).edges.some((edge: Json) => edge.capacity === "1000000"));
  const channels = (await api("/v1/channels")).channels;
  check(channels.some((channel: Json) => BigInt(channel.remote_balance) > 0n), "receiver has inbound balance");
  pass("ListChannels exposes active private-channel inbound balance");

  async function invoice(expiry: number, amountMsat = "1000000") {
    const created = await api("/v1/invoices", { value_msat: amountMsat, expiry: String(expiry), private: true });
    const hash = Buffer.from(created.r_hash, "base64").toString("hex");
    check(/^[0-9a-f]{64}$/.test(hash) && /^lnbcrt/.test(created.payment_request), "normal regtest BOLT11/hash encoding");
    check(/^[1-9][0-9]*$/.test(created.add_index) && Number.isSafeInteger(Number(created.add_index)), "safe decimal add_index");
    const lookup = () => api(`/v1/invoice/${hash}`);
    const initial = await lookup();
    check(initial.state === "OPEN" && initial.add_index === created.add_index && initial.r_hash === created.r_hash && initial.payment_request === created.payment_request && initial.value_msat === amountMsat && initial.expiry === String(expiry), "AddInvoice immediate LookupInvoice binding");
    check(Array.isArray(initial.route_hints) && initial.route_hints.length > 0, "private=true includes private-channel route hints");
    return { created, hash, lookup, initial };
  }
  const paid = await invoice(120);
  const payment = await admin(payer, "payinvoice", "--force", "--json", paid.created.payment_request);
  check(payment.status === "SUCCEEDED", "payer payment succeeded");
  const settled = await paid.lookup();
  check(settled.state === "SETTLED" && settled.amt_paid_msat === "1000000" && settled.r_hash === paid.created.r_hash && settled.add_index === paid.created.add_index, "receiver authoritative SETTLED/hash/index/actual msat");
  check(settled.htlcs.length > 0 && settled.htlcs.every((htlc: Json) => htlc.state === "SETTLED"), "settled HTLC evidence");
  pass("normal AddInvoice/private route hints -> immediate hash lookup -> real payment -> SETTLED with exact msat");
  const multipart = await invoice(120);
  const multipartPayment = await admin(payer, "payinvoice", "--force", "--json", "--max_parts=2", "--max_shard_size_msat=500000", multipart.created.payment_request);
  const multipartSettled = await multipart.lookup();
  check(multipartPayment.status === "SUCCEEDED" && multipartSettled.state === "SETTLED" && multipartSettled.amt_paid_msat === "1000000", "MPP settlement amount");
  check(multipartSettled.htlcs.filter((htlc: Json) => htlc.state === "SETTLED").length === 2, "exactly two settled MPP parts");
  pass("two-part ordinary MPP settles once with exact total msat");
  const overpaid = await invoice(120);
  const overpayment = await admin(payer, "sendpayment", "--force", "--json", `--dest=${receiverKey}`, "--amt=1100",
    `--payment_hash=${overpaid.hash}`, `--pay_addr=${Buffer.from(overpaid.initial.payment_addr, "base64").toString("hex")}`, `--final_cltv_delta=${overpaid.initial.cltv_expiry}`);
  const overpaidSettled = await overpaid.lookup();
  check(overpayment.status === "SUCCEEDED" && overpaidSettled.state === "SETTLED" && overpaidSettled.value_msat === "1000000" && overpaidSettled.amt_paid_msat === "1100000", "authoritative overpayment retains quote and actual msat separately");
  pass("overpayment records quoted 1000000 msat separately from actual 1100000 msat");
  writeFileSync(join(work, "observed-fields.json"), JSON.stringify({
    invoice: Object.fromEntries(["state", "value", "value_msat", "amt_paid_sat", "amt_paid_msat", "add_index", "settle_index", "creation_date", "settle_date", "expiry", "cltv_expiry", "private", "is_keysend", "is_amp"].map((key) => [key, settled[key]])),
    channel: Object.fromEntries(["active", "private", "capacity", "local_balance", "remote_balance", "unsettled_balance", "local_constraints", "remote_constraints", "initiator", "chan_status_flags"].map((key) => [key, channels[0][key]])),
  }, null, 2) + "\n");
  const expired = await invoice(2);
  await waitFor("ordinary invoice CANCELED", async () => (await expired.lookup()).state === "CANCELED");
  pass("ordinary unpaid invoice becomes authoritative CANCELED after expiry");
  const acrossRestart = await invoice(5);
  check(receiver.child, "receiver process exists");
  await stop(receiver.child);
  await Bun.sleep(5_500);
  launchNode(receiver, "-restart");
  await ready(receiver);
  check((await api("/v1/getinfo")).identity_pubkey === receiverKey, "identity survives same-data restart");
  await waitFor("restored expiry watcher", async () => (await acrossRestart.lookup()).state === "CANCELED");
  const restored = await paid.lookup();
  check(restored.state === "SETTLED" && restored.add_index === settled.add_index && restored.amt_paid_msat === settled.amt_paid_msat, "settlement survives restart");
  pass("same-data restart preserves identity, credential, settled evidence and restores unpaid expiry watcher");
  console.log("UNPROVEN partial MPP/ACCEPTED past expiry, unclean crash/channel-backup recovery, node replacement, mainnet routing/capacity");
}

let stopping = false;
async function cleanup() {
  if (stopping) return;
  stopping = true;
  for (const child of [...children].reverse()) await stop(child);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void cleanup().then(() => process.exit(1)); });
console.log(`Isolated regtest files: ${work}`);
try {
  await main();
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await cleanup();
  writeFileSync(join(work, "result.json"), JSON.stringify({ passed: passes, complete: process.exitCode !== 1 }, null, 2) + "\n");
}
