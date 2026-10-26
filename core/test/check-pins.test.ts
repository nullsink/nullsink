import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-pins.sh", import.meta.url));
const workflow = fileURLToPath(new URL("../../.gitlab-ci.yml", import.meta.url));

function pin(name: string, path: string) {
  const value = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
    .match(new RegExp(`${name}="([^"]+)"`))?.[1];
  if (!value) throw new Error(`Missing deployment pin: ${name}`);
  return value;
}

const bitcoin = pin("BITCOIN_VERSION", "../deploy/node-box/lib.sh");
const lnd = pin("LND_VERSION", "../deploy/node-box/lnd-pins.sh");
const monero = pin("MONERO_VERSION", "../deploy/lib.sh");
const tinfoil = pin("TINFOIL_PROXY_VERSION", "../deploy/lib.sh");
const release = (tag: string) => JSON.stringify({ tag_name: tag });

const fakeCurl = `#!/bin/sh
printf '%s\\n' "$*" >> "$CURL_CALLS"
for url do :; done
case "$url" in
  https://api.github.com/repos/bitcoin/bitcoin/releases/latest)
    printf '%s' "$BTC_RESPONSE"; exit "$BTC_EXIT" ;;
  https://api.github.com/repos/lightningnetwork/lnd/releases/latest)
    printf '%s' "$LND_RESPONSE"; exit "$LND_EXIT" ;;
  https://api.github.com/repos/monero-project/monero/releases/latest)
    printf '%s' "$XMR_RESPONSE"; exit "$XMR_EXIT" ;;
  https://api.github.com/repos/tinfoilsh/tinfoil-proxy/releases/latest)
    printf '%s' "$TF_RESPONSE"; exit "$TF_EXIT" ;;
  *) echo "unexpected release URL: $url" >&2; exit 22 ;;
esac
`;

function checkPins(overrides: Record<string, string> = {}, missingCurl = false) {
  const temporary = mkdtempSync(join(tmpdir(), "nullsink-check-pins-"));
  try {
    // Only these tools are reachable: even the missing-curl case cannot fall back to a real network call.
    for (const command of ["dirname", "grep", "head", "cut", "sed"]) {
      const executable = Bun.which(command);
      if (!executable) throw new Error(`Missing test tool: ${command}`);
      symlinkSync(executable, join(temporary, command));
    }
    const bash = Bun.which("bash");
    if (!bash) throw new Error("Missing test tool: bash");
    if (!missingCurl) writeFileSync(join(temporary, "curl"), fakeCurl, { mode: 0o755 });
    const callLog = join(temporary, "curl-calls");
    const result = Bun.spawnSync([bash, script], {
      env: {
        PATH: temporary,
        GH_TOKEN: "",
        CURL_CALLS: callLog,
        BTC_RESPONSE: release(`v${bitcoin}`), BTC_EXIT: "0",
        LND_RESPONSE: release(`v${lnd}`), LND_EXIT: "0",
        XMR_RESPONSE: release(`v${monero}`), XMR_EXIT: "0",
        TF_RESPONSE: release(tinfoil), TF_EXIT: "0",
        ...overrides,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      calls: existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [],
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

describe("external dependency pin checks", () => {
  test("succeeds only when all four release tags match their deployment pins", () => {
    const result = checkPins();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`ok     Bitcoin Core: ${bitcoin}`);
    expect(result.stderr).toContain(`ok     LND: ${lnd}`);
    expect(result.stderr).toContain(`ok     Monero CLI: ${monero}`);
    expect(result.stderr).toContain(`ok     tinfoil-proxy: ${tinfoil}`);
    expect(result.stderr).toContain("all pins current");
    expect(result.calls).toHaveLength(4);
    for (const call of result.calls) {
      expect(call).toContain("--connect-timeout 10");
      expect(call).toContain("--max-time 30");
    }
  });

  test("returns an outdated status with only the markdown report on stdout", () => {
    const latest = `${tinfoil}-newer`;
    const result = checkPins({ TF_RESPONSE: release(latest) });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(`- **tinfoil-proxy** — pinned \`${tinfoil}\`, latest \`${latest}\`\n`);
    expect(result.stderr).toContain(`BEHIND tinfoil-proxy: pinned ${tinfoil}, latest ${latest}`);
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(4);
  });

  test("reports a newer LND release while preserving the beta suffix", () => {
    const result = checkPins({ LND_RESPONSE: release("v0.99.0-beta") });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(`- **LND** — pinned \`${lnd}\`, latest \`0.99.0-beta\`\n`);
    expect(result.stderr).toContain(`BEHIND LND: pinned ${lnd}, latest 0.99.0-beta`);
    expect(result.stderr).toContain(`ok     Monero CLI: ${monero}`);
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(4);
  });

  test.each(["", "Bad Gateway", "{}", '{"tag_name":null}', '{"tag_name":""}'])(
    "fails closed for an unusable LND release response %p", (response) => {
      const result = checkPins({ LND_RESPONSE: response });
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe(`- **LND** — could not read upstream latest; pinned \`${lnd}\` was not checked\n`);
      expect(result.stderr).toContain(`ok     tinfoil-proxy: ${tinfoil}`);
      expect(result.calls).toHaveLength(4);
    },
  );

  test("a failed LND lookup takes priority over another outdated pin", () => {
    const result = checkPins({ LND_RESPONSE: "", LND_EXIT: "28", TF_RESPONSE: release(`${tinfoil}-newer`) });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("**LND** — could not read upstream latest");
    expect(result.stdout).toContain("**tinfoil-proxy** — pinned");
    expect(result.calls).toHaveLength(4);
  });

  test("reports a failed lookup and still checks the remaining dependencies", () => {
    const result = checkPins({ BTC_RESPONSE: "", BTC_EXIT: "22" });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe(`- **Bitcoin Core** — could not read upstream latest; pinned \`${bitcoin}\` was not checked\n`);
    expect(result.stderr).toContain("ERROR  Bitcoin Core: could not read upstream latest");
    expect(result.stderr).toContain(`ok     Monero CLI: ${monero}`);
    expect(result.stderr).toContain(`ok     tinfoil-proxy: ${tinfoil}`);
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(4);
  });

  test("lookup failure takes precedence over an outdated dependency", () => {
    const result = checkPins({ BTC_RESPONSE: "", BTC_EXIT: "28", TF_RESPONSE: release(`${tinfoil}-newer`) });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("**Bitcoin Core** — could not read upstream latest");
    expect(result.stdout).toContain(`**tinfoil-proxy** — pinned \`${tinfoil}\`, latest \`${tinfoil}-newer\``);
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(4);
  });

  test("never reports all pins current when every lookup fails", () => {
    const result = checkPins({
      BTC_RESPONSE: "", BTC_EXIT: "22",
      LND_RESPONSE: "", LND_EXIT: "22",
      XMR_RESPONSE: "", XMR_EXIT: "28",
      TF_RESPONSE: "", TF_EXIT: "6",
    });
    expect(result.exitCode).toBe(2);
    for (const name of ["Bitcoin Core", "LND", "Monero CLI", "tinfoil-proxy"]) {
      expect(result.stdout).toContain(`**${name}** — could not read upstream latest`);
      expect(result.stderr).toContain(`ERROR  ${name}: could not read upstream latest`);
    }
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(4);
  });

  test("fails immediately with a diagnostic when curl is unavailable", () => {
    const result = checkPins({}, true);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("curl is required");
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(0);
  });

  test.each(["", "Bad Gateway", "{}", '{"tag_name":null}', '{"tag_name":""}'])(
    "treats an unusable upstream response %p as a failed check",
    (response) => {
      const result = checkPins({ XMR_RESPONSE: response });
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toContain(`**Monero CLI** — could not read upstream latest; pinned \`${monero}\` was not checked`);
      expect(result.stderr).not.toContain("all pins current");
      expect(result.calls).toHaveLength(4);
    },
  );

  test("does not accept a plausible release tag written by a failed curl request", () => {
    const result = checkPins({ XMR_EXIT: "28" });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("**Monero CLI** — could not read upstream latest");
    expect(result.stderr).not.toContain("ok     Monero CLI");
    expect(result.stderr).not.toContain("all pins current");
    expect(result.calls).toHaveLength(4);
  });

  test("the scheduled GitLab job installs curl and its certificate trust store", () => {
    const configuration = readFileSync(workflow, "utf8");
    const start = configuration.indexOf("\ncheck-pins:\n");
    expect(start).toBeGreaterThan(-1);
    const job = configuration.slice(start + 1).split(/\n(?=[a-z][\w-]*:\n)/)[0];
    expect(job).toContain("apt-get update");
    expect(job).toMatch(/apt-get install[^\n]*\bca-certificates\b/);
    expect(job).toMatch(/apt-get install[^\n]*\bcurl\b/);
    expect(job).toContain("scripts/check-pins.sh");
  });
});
