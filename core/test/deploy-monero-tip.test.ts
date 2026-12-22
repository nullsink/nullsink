import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Run the real monitor against local fixtures. Substitute only the fixed root-owned destination.
test("only a synchronized daemon on the configured network can advance the cleanup checkpoint", () => {
  const dir = mkdtempSync("/tmp/nullsink-tip-");
  const dest = join(dir, "tip");
  const script = readFileSync(fileURLToPath(new URL("../deploy/status-check.sh", import.meta.url)), "utf8");
  writeFileSync(join(dir, "status.sh"), script.replace("/run/nullsink-monero-tip", dest));
  const good = { height: 105, busy_syncing: false, target_height: 0, nettype: "mainnet", synchronized: true, untrusted: false, offline: false, status: "OK" };
  const rpc = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: "0", result });
  for (const [cmd, body] of Object.entries({
    systemctl: `case "$1:$3" in
      is-enabled:monero-wallet-rpc) exit 0 ;;
      is-active:*) echo active; exit 1 ;;
      *) exit 1 ;;
    esac`,
    curl: `case "$*" in
      *get_height*) echo '{"result":{"height":105}}' ;;
      *get_info*)
        case "$*" in
          *--socks5-hostname*) echo tor >> "$CALLS" ;;
          *) echo direct >> "$CALLS" ;;
        esac
        printf '%s' "$NODE_REPLY" ;;
      *) exit 1 ;;
    esac`,
    date: 'echo "$NOW"',
    sleep: "exit 0",
    df: "printf 'Use%%\\n1%%\\n'",
  })) writeFileSync(join(dir, cmd), "#!/usr/bin/env bash\n" + body + "\n", { mode: 0o755 });
  const envFile = join(dir, "node.env");
  const calls = join(dir, "calls");
  function run(reply: string, now = 1000) {
    const result = Bun.spawnSync(["bash", join(dir, "status.sh")], {
      env: {
        PATH: `${dir}:${process.env.PATH}`, PAY_RAILS: "monero", MONERO_NODE: "node.invalid",
        NODE_ENV_FILE: envFile, NODE_REPLY: reply, NOW: String(now), CALLS: calls, STAMP: join(dir, "incident"),
        BALANCES_DB_PATH: join(dir, "balances.db"), PENDING_DB_PATH: join(dir, "pending.db"), BACKUP_DIR: join(dir, "backups"),
      },
    });
    return result.stdout.toString() + result.stderr.toString();
  }
  try {
    for (const reply of ["broken200", rpc(good) + "500", ...[
      { busy_syncing: true }, { target_height: 106 }, { synchronized: false }, { untrusted: true }, { offline: true }, { status: "BUSY" },
      { nettype: "testnet" }, { height: 0 }, { height: "105" },
    ].map(changes => rpc({ ...good, ...changes }) + "200")]) {
      expect(run(reply)).toContain("WARN Monero node");
      expect(existsSync(dest)).toBe(false);
    }
    const output = run(rpc(good) + "200");
    expect(output).toContain("node height 105 synchronized");
    const saved = readFileSync(dest, "utf8");
    expect(JSON.parse(saved)).toEqual({ network: "mainnet", height: 105, observedAt: 1_000_000, cleanupThrough: null });
    for (const changes of [{ height: 106, synchronized: false }, { height: 104 }, { height: 105 }]) {
      run(rpc({ ...good, ...changes }) + "200", 1600);
      expect(readFileSync(dest, "utf8")).toBe(saved);
    }
    expect(new Set(readFileSync(calls, "utf8").trim().split("\n"))).toEqual(new Set(["tor"]));
    run(rpc({ ...good, height: 106 }) + "200", 1600);
    const advanced = readFileSync(dest, "utf8");
    expect(JSON.parse(advanced)).toEqual({ network: "mainnet", height: 106, observedAt: 1_600_000, cleanupThrough: 1_000_000 });
    writeFileSync(envFile, "MONERO_PROXY_ARG=\nMONERO_NODE=node.onion:18081\n");
    writeFileSync(calls, "");
    run(rpc({ ...good, height: 106 }) + "200", 2200);
    expect(readFileSync(calls, "utf8").trim()).toBe("tor");
    writeFileSync(envFile, "MONERO_PROXY_ARG=\nMONERO_NET_ARG=--stagenet\n");
    const direct = rpc({ ...good, nettype: "stagenet", height: 107 }) + "200";
    run(direct, 2200);
    expect(readFileSync(dest, "utf8")).toBe(advanced);
    rmSync(dest);
    run(direct, 2200);
    expect(readFileSync(calls, "utf8").trim().endsWith("direct")).toBe(true);
    expect(JSON.parse(readFileSync(dest, "utf8"))).toEqual({ network: "stagenet", height: 107, observedAt: 2_200_000, cleanupThrough: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
