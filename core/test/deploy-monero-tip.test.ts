import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const good = { height: 105, busy_syncing: false, target_height: 0, nettype: "mainnet", synchronized: true, untrusted: false, offline: false, status: "OK" };
const rpc = (result: unknown, status = "200") => JSON.stringify({ jsonrpc: "2.0", id: "0", result }) + "\n" + status;

// Run the real monitor against local fixtures. Substitute only the fixed root-owned destination.
function fixture() {
  const dir = mkdtempSync("/tmp/nullsink-tip-");
  const dest = join(dir, "tip");
  const script = readFileSync(fileURLToPath(new URL("../deploy/status-check.sh", import.meta.url)), "utf8");
  writeFileSync(join(dir, "status.sh"), script.replace("/run/nullsink-monero-tip", dest));
  for (const [cmd, body] of Object.entries({
    systemctl: `case "$1:$3" in
      is-enabled:monero-wallet-rpc) exit 0 ;;
      is-active:*) echo active; exit 1 ;;
      *) exit 1 ;;
    esac`,
    curl: `case "$*" in
      *get_height*)
        printf 'wallet %s\\n' "$*" >> "$TRACE"
        echo '{"result":{"height":105}}' ;;
      *get_info*)
        printf 'node %s\\n' "$*" >> "$TRACE"
        printf '%s' "$NODE_REPLY"
        if [ "$(grep -c '^node ' "$TRACE")" -le "$FAILURES" ]; then
          echo private-stderr >&2
          exit "$CURL_CODE"
        fi ;;
      *) exit 1 ;;
    esac`,
    date: 'echo "$NOW"',
    sleep: 'echo "sleep $1" >> "$TRACE"',
    df: "printf 'Use%%\\n1%%\\n'",
  })) writeFileSync(join(dir, cmd), "#!/usr/bin/env bash\n" + body + "\n", { mode: 0o755 });
  const envFile = join(dir, "node.env");
  const trace = join(dir, "trace");
  function run(reply: string, now = 1000, { failures = 0, code = 28, timeout = "" } = {}) {
    writeFileSync(trace, "");
    const result = Bun.spawnSync(["bash", join(dir, "status.sh")], {
      env: {
        PATH: `${dir}:${process.env.PATH}`, PAY_RAILS: "monero", MONERO_NODE: "node.invalid",
        NODE_ENV_FILE: envFile, NODE_REPLY: reply, NOW: String(now), TRACE: trace, STAMP: join(dir, "incident"),
        FAILURES: String(failures), CURL_CODE: String(code), RPC_TIMEOUT: timeout,
        BALANCES_DB_PATH: join(dir, "balances.db"), PENDING_DB_PATH: join(dir, "pending.db"), BACKUP_DIR: join(dir, "backups"),
      },
    });
    const calls = readFileSync(trace, "utf8").trim().split("\n");
    const nodes = calls.filter(call => call.startsWith("node "));
    return { output: result.stdout.toString() + result.stderr.toString(), exit: result.exitCode, calls, nodes };
  }
  return { dir, dest, envFile, run };
}

test("only a synchronized daemon on the configured network can advance the cleanup checkpoint", () => {
  const { dir, dest, envFile, run } = fixture();
  try {
    for (const reply of ["broken\n200", rpc(good, "500"), ...[
      { busy_syncing: true }, { target_height: 106 }, { synchronized: false }, { untrusted: true }, { offline: true }, { status: "BUSY" },
      { nettype: "testnet" }, { height: 0 }, { height: "105" },
    ].map(changes => rpc({ ...good, ...changes }))]) {
      const { output, nodes } = run(reply);
      expect(output).toContain("WARN Monero node");
      expect(nodes).toHaveLength(3);
      expect(nodes.every(call => call.includes("--socks5-hostname"))).toBe(true);
      expect(existsSync(dest)).toBe(false);
    }
    const { output } = run(rpc(good));
    expect(output).toContain("node height 105 synchronized");
    const saved = readFileSync(dest, "utf8");
    expect(JSON.parse(saved)).toEqual({ network: "mainnet", height: 105, observedAt: 1_000_000, cleanupThrough: null });
    for (const changes of [{ height: 106, synchronized: false }, { height: 104 }, { height: 105 }]) {
      run(rpc({ ...good, ...changes }), 1600);
      expect(readFileSync(dest, "utf8")).toBe(saved);
    }
    run(rpc({ ...good, height: 106 }), 1600);
    const advanced = readFileSync(dest, "utf8");
    expect(JSON.parse(advanced)).toEqual({ network: "mainnet", height: 106, observedAt: 1_600_000, cleanupThrough: 1_000_000 });
    writeFileSync(envFile, "MONERO_PROXY_ARG=\nMONERO_NODE=node.onion:18081\n");
    const onion = run(rpc({ ...good, height: 106 }), 2200);
    expect(onion.nodes).toHaveLength(1);
    expect(onion.nodes[0]).toContain("--socks5-hostname");
    writeFileSync(envFile, "MONERO_PROXY_ARG=\nMONERO_NET_ARG=--stagenet\n");
    const direct = rpc({ ...good, nettype: "stagenet", height: 107 });
    run(direct, 2200);
    expect(readFileSync(dest, "utf8")).toBe(advanced);
    rmSync(dest);
    const { nodes } = run(direct, 2200);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toContain("--noproxy *");
    expect(nodes[0]).not.toContain("--proxy-user");
    expect(nodes[0]).not.toContain("--socks5-hostname");
    expect(JSON.parse(readFileSync(dest, "utf8"))).toEqual({ network: "stagenet", height: 107, observedAt: 2_200_000, cleanupThrough: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("Tor retries isolate each attempt across runs and recover without an alert", () => {
  const { dir, dest, run } = fixture();
  try {
    const labels = new Set<string>();
    for (const [now, timeout] of [[1000, ""], [1600, "9"]] as const) {
      const { output, exit, calls, nodes } = run(rpc(good), now, { failures: 2, timeout });
      expect(exit).toBe(0);
      expect(output).toContain("wallet in sync with node");
      expect(output).not.toMatch(/WARN|private-stderr|node\.invalid/);
      expect(calls.map(call => call.split(" ")[0])).toEqual(["wallet", "node", "sleep", "node", "sleep", "node"]);
      for (const request of [calls[0]!, ...nodes]) expect(request).toContain(`--max-time ${timeout || "15"} `);
      for (const node of nodes) {
        const args = node.split(" ");
        expect(args).toContain("--socks5-hostname");
        expect(args[args.indexOf("--noproxy") + 1]).toBe("");
        expect(args[args.indexOf("-w") + 1]).toBe("\\n%{http_code}");
        expect(node).toContain("--max-filesize 65536");
        const label = node.match(/--proxy-user (\S+)/)?.[1];
        expect(label).toBeTruthy();
        expect(output).not.toContain(label!);
        labels.add(label!);
      }
    }
    expect(labels.size).toBe(6);
    expect(JSON.parse(readFileSync(dest, "utf8")).cleanupThrough).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("failed probes preserve the prior checkpoint and report only fixed diagnostics", () => {
  const { dir, dest, run } = fixture();
  try {
    expect(run(rpc(good)).exit).toBe(0);
    const saved = readFileSync(dest, "utf8");
    for (const [reply, code, diagnostic] of [
      [rpc({ ...good, height: 106 }), 28, "transport curl=28 HTTP=200"],
      [rpc({ ...good, height: 106 }).replace("\n", ""), 0, "HTTP curl=0 HTTP=000"],
      ["private-body\n401", 22, "HTTP curl=22 HTTP=401"],
      ["private-body\nprivate-status", 0, "HTTP curl=0 HTTP=000"],
      ["private-body\n200", 0, "checkpoint curl=0 HTTP=200"],
    ] as const) {
      const { output, exit, calls, nodes } = run(reply, 1600, { failures: 3, code });
      expect(exit).toBe(1);
      expect(nodes).toHaveLength(3);
      expect(calls.filter(line => line.startsWith("sleep"))).toEqual(["sleep 5", "sleep 5"]);
      expect(output).toContain(`WARN Monero node check failed after 3 attempts (last=${diagnostic})`);
      expect(output).not.toMatch(/private-|node\.invalid|hc:/);
      expect(readFileSync(dest, "utf8")).toBe(saved);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
