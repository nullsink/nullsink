// Disposable child processes used by the sealed fault tests. The relay's only provider destination is loopback.
import * as http from "node:http";
import { Database } from "bun:sqlite";
import { openDb } from "../../src/ledger/db";
import { hashToken } from "../../src/ledger/hash";
import { makeLedgerSocketClient } from "../../src/ledger/client";
import { serveLedgerSocket } from "../../src/ledger/server";
import { makeSealedChat } from "../../src/sealed-tinfoil";

const [role, path, ...args] = process.argv.slice(2);
if (!path) throw new Error("expected ledger socket or database path");

if (role === "state") {
  const [token] = args;
  if (!token) throw new Error("expected fixture token");
  const db = new Database(path, { readonly: true });
  const row = db.query(`SELECT balance, (SELECT count(*) FROM holds) AS holds,
    (SELECT count(*) FROM settled_holds) AS settlements,
    (SELECT coalesce(sum(charged_micros), 0) FROM settled_holds) AS charged
    FROM tokens WHERE hash = ?`).get(hashToken(token));
  db.close();
  console.log(JSON.stringify(row));
} else if (role === "ledger") {
  const [dbPath, seedToken, fault] = args;
  if (!dbPath) throw new Error("expected disposable ledger database path");
  const balances = openDb(dbPath);
  if (seedToken) balances.credit(hashToken(seedToken), 1_000_000);
  serveLedgerSocket({
    path,
    balances: {
      ...balances,
      settleSessionHold(...args) {
        const result = balances.settleSessionHold(...args);
        if (result === "already_settled") console.log(JSON.stringify({ replayed: "settle_hold" }));
        return result;
      },
    },
    hooks: { afterCommit(mutation) {
      if (fault === "kill-after-settle" && mutation === "settle_hold") process.kill(process.pid, "SIGKILL");
    } },
  });
  console.log(JSON.stringify({ ready: true }));
} else if (role === "relay" || role === "gateway") {
  const gateway = role === "gateway";
  const mount = gateway ? "/sealed-gateway" : "/sealed";
  const [providerPort, operatorKey, listenPort = "0", providerKey = "sealed-chaos-provider"] = args;
  if (!operatorKey) throw new Error("expected funded operator key");
  const balances = makeLedgerSocketClient({ path, sessionId: crypto.randomUUID(), gateway });
  const { recoveredHolds, recoveredMicros } = await balances.startSession();
  const chat = makeSealedChat({
    ...(gateway
      ? { route: "gateway" as const, isReplica: async (host: string) => host === "replica.test", prepareReroute: async () => undefined }
      : { route: "router" as const }),
    apiKey: providerKey, operatorKeyHash: hashToken(operatorKey), balances, inflight: new Set(),
    maxBodyBytes: 32 * 1024 * 1024, timeoutMs: 30_000,
  }, (url, options, callback) => http.request({
    ...options, protocol: "http:", hostname: "127.0.0.1", port: Number(providerPort), path: url.pathname, agent: false,
  }, callback));
  const server = Bun.serve({
    hostname: "127.0.0.1", port: Number(listenPort),
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === mount + "/v1/chat/completions") return chat(req);
      if (req.method === "GET" && path === "/healthz") return new Response("ok");
      return new Response(null, { status: 404 });
    },
  });
  console.log(JSON.stringify({ port: server.port, recoveredHolds, recoveredMicros }));
} else {
  throw new Error("expected state, ledger or relay");
}
