import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEPLOY_DIR = fileURLToPath(new URL("../deploy/", import.meta.url));
const deploy = (name: string) => fileURLToPath(new URL(`../deploy/${name}`, import.meta.url));
const read = (name: string) => readFileSync(deploy(name), "utf8");
const workflow = readFileSync(
  fileURLToPath(new URL("../scripts/package-release.sh", import.meta.url)),
  "utf8",
);

test("app deployment has no local Bitcoin Core runtime surface", () => {
  expect(existsSync(deploy("bitcoind.service"))).toBe(false);
  expect(existsSync(deploy("setup-nodes.sh"))).toBe(false);
  expect(existsSync(deploy("regen-bitcoin-rpcauth.sh"))).toBe(false);

  const appLib = read("lib.sh");
  const appSetup = read("setup.sh");
  const appDeploy = read("deploy.sh");
  const appUpgrade = read("upgrade-component.sh");
  for (const source of [appLib, appSetup, appDeploy, appUpgrade]) {
    expect(source).not.toMatch(/\/usr\/local\/bin\/bitcoind|\/var\/lib\/bitcoind|systemctl (?:enable|restart|start|stop) bitcoind/);
  }
  expect(appLib).not.toContain("BITCOIN_VERSION=");
  expect(appLib).not.toContain("stage_verified_bitcoind");
  expect(appSetup).toContain("bitcoin_rpc_is_configured");
  expect(appSetup).toContain("explicit HTTP(S) wallet endpoint");
  expect(appDeploy).toContain("Bitcoin Core lives on the node box");
});

test("app deployment holds one fail-fast lock across the complete release transaction", () => {
  const appDeploy = read("deploy.sh");
  const lock = appDeploy.indexOf('exec 9>"$DEPLOY_LOCK_FILE"');
  const acquire = appDeploy.indexOf("flock -n 9", lock);
  const deploy = appDeploy.lastIndexOf("deploy_binary   # exits within");

  expect(appDeploy).toContain('DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/run/lock/nullsink-deploy.lock}"');
  expect(appDeploy).toContain("another nullsink deployment is already running");
  expect(lock).toBeGreaterThan(-1);
  expect(acquire).toBeGreaterThan(lock);
  expect(deploy).toBeGreaterThan(acquire);
});

test("app unit installation is an allowlist without bitcoind", () => {
  const appLib = read("lib.sh");
  const allowlistBlock = appLib.slice(
    appLib.indexOf("APP_UNIT_FILES=("),
    appLib.indexOf("DEPLOY_RUNTIME_UNITS=("),
  );
  const installUnits = appLib.slice(
    appLib.indexOf("install_units()"),
    appLib.indexOf("enable_app_units()"),
  );
  expect(allowlistBlock).toContain("nullsink-proxy.service");
  expect(allowlistBlock).toContain("nullsink-payments.service");
  expect(allowlistBlock).toContain("backup.timer");
  expect(allowlistBlock + installUnits).not.toContain("bitcoind");
  expect(installUnits).not.toContain("deploy/*.service");
  const committed = readdirSync(DEPLOY_DIR)
    .filter((name) => /\.(?:service|timer)$/.test(name))
    .sort();
  expect(installUnits).toContain('for unit in "${APP_UNIT_FILES[@]}"');
  const allowlisted = [...allowlistBlock.matchAll(/\b[\w@-]+\.(?:service|timer)\b/g)]
    .map((match) => match[0])
    .sort();
  expect(allowlisted).toEqual(committed);
});

test("release artifacts physically separate app and node host roles", () => {
  expect(workflow).toContain("--exclude='deploy/node-box'");
  expect(workflow).toContain('nullsink-node-box-${TAG}.tar.gz');
  expect(workflow).toContain('tar --owner=0 --group=0 --numeric-owner --mode=\'u=rwX,go=rX\' -czf "release-assets/nullsink-node-box-${TAG}.tar.gz"');

  for (const name of [
    "node-box/lib.sh",
    "node-box/upgrade.sh",
    "node-box/regen-rpcauth.sh",
    "node-box/bitcoind.service",
    "node-box/nftables.conf",
    "node-box/lnd.service",
    "node-box/lnd.conf.example",
  ]) {
    expect(existsSync(deploy(name)), name).toBe(true);
  }
  expect(existsSync(deploy("node-box/setup.sh"))).toBe(false);
});

test("LND custody stays on the node host with private RPC and a normal wallet initialization", () => {
  const service = read("node-box/lnd.service");
  expect(service).toContain("User=nullsink-lnd");
  expect(service).toContain("StateDirectoryMode=0700");
  expect(service).toContain("--lnddir=/var/lib/nullsink-lnd");
  expect(service).not.toContain("/opt/nullsink");
  expect(existsSync(deploy("lnd.service"))).toBe(false);
  const config = read("node-box/lnd.conf.example");
  const options = config.split("\n").filter((line) => line && !line.startsWith("#") && !line.startsWith("["));
  expect(options).toContain("bitcoin.signet=true");
  expect(options).toContain("rpclisten=127.0.0.1:10009");
  expect(options).toContain("restlisten=10.55.0.2:8080");
  expect(options).toContain("tlsextraip=10.55.0.2");
  expect(options).toContain("bitcoind.rpcpolling=false");
  expect(options).not.toContain("bitcoind.rpcpolling=true");
  const operations = readFileSync(new URL("../docs/lightning-operations.md", import.meta.url), "utf8");
  const whitelist = operations.match(/^rpcwhitelist=nullsink-lnd:(.+)$/m)![1]!.split(",");
  // LND checks active publishers over RPC even after its ZMQ subscribers connect.
  expect(whitelist).toContain("getzmqnotifications");
  expect(whitelist).not.toContain("listwallets");
  expect(whitelist).not.toContain("getwalletinfo");
  const endpoints = ["rawblock", "rawtx"].map((topic) => {
    const key = `zmqpub${topic}`;
    const publishers = [...operations.matchAll(new RegExp(`^${key}=(.+)$`, "gm"))];
    const subscribers = options.filter((line) => line.startsWith(`bitcoind.${key}=`));
    expect(publishers).toHaveLength(1);
    expect(subscribers).toEqual([`bitcoind.${key}=${publishers[0]![1]}`]);
    const endpoint = new URL(publishers[0]![1]!);
    expect(endpoint.protocol).toBe("tcp:");
    expect(endpoint.hostname).toBe("127.0.0.1");
    expect(endpoint.port).not.toBe("");
    return endpoint.port;
  });
  expect(new Set(endpoints).size).toBe(2);
  expect(options).not.toContain("noseedbackup=1");
  expect(options.join("\n")).not.toMatch(/0\.0\.0\.0|no-macaroons|no-rest-tls|wallet-unlock-password-file/);
  // Copying the shipped firewall must not open the optional receiver before operator configuration.
  expect(read("node-box/nftables.conf").split("\n").filter((line) => !line.trim().startsWith("#")).join("\n"))
    .not.toMatch(new RegExp(`8080|10009|${endpoints.join("|")}`));
});

test("app health monitors the remote Bitcoin rail without managing a local unit", () => {
  const status = read("status-check.sh");
  const unitLoop = status.slice(status.indexOf("for unit in"), status.indexOf("# --- 1b."));
  expect(unitLoop).not.toContain("bitcoind");
  expect(status).toContain("getblockchaininfo");
  expect(status).toContain("BITCOIN_RPC_URL must be an explicit HTTP(S) wallet endpoint");
});

test("node rpcauth rotation rolls back unless the restarted node becomes healthy", () => {
  const rotate = read("node-box/regen-rpcauth.sh");
  expect(rotate.indexOf('cp -a -- "$CONF" "$previous_conf"')).toBeLessThan(
    rotate.indexOf("rollback_armed=1"),
  );
  expect(rotate).toContain('cp -a -- "$previous_conf" "$CONF"');
  expect(rotate).toContain("systemctl is-active --quiet bitcoind");
  expect(rotate.indexOf("getblockchaininfo")).toBeLessThan(
    rotate.indexOf("printf 'BITCOIN_RPC_PASSWORD=%s\\n'"),
  );
  expect(rotate.lastIndexOf("rollback_armed=0")).toBeGreaterThan(
    rotate.indexOf("printf 'BITCOIN_RPC_PASSWORD=%s\\n'"),
  );
  expect(read("node-box/bitcoind.service")).not.toContain("OnFailure=");
});
