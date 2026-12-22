import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SETUP = fileURLToPath(new URL("../deploy/setup.sh", import.meta.url));
const DEPLOY = fileURLToPath(new URL("../deploy/deploy.sh", import.meta.url));

type Operation = "setup" | "deploy";

function runGuard(operation: Operation, options: {
  marker?: string;
  lock?: "acquire" | "contended" | "adopt";
  installedContract?: boolean;
  cosign?: boolean;
  tag?: string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "nullsink-setup-ownership-"));
  try {
    const bin = join(root, "bin");
    const app = join(root, "app");
    const owner = join(root, "owner");
    const log = join(root, "operations.log");
    const lockFile = join(root, "deploy.lock");
    mkdirSync(bin);
    for (const command of ["bash", "dirname", "cmp"]) {
      const executable = Bun.which(command);
      if (executable === null) throw new Error(`${command} is required for ownership guard tests`);
      symlinkSync(executable, join(bin, command));
    }
    // This guard fixture stops at the first package command. It only needs prerequisite availability;
    // any attempt to actually verify with this sentinel is an unexpected operation and fails.
    if (options.cosign !== false) {
      writeFileSync(join(bin, "cosign"), '#!/bin/sh\nprintf "unexpected cosign execution\\n" >&2\nexit 78\n', { mode: 0o755 });
    }
    mkdirSync(join(app, "deploy"), { recursive: true });
    writeFileSync(log, "");
    if (options.marker !== undefined) writeFileSync(owner, options.marker);
    if (options.installedContract !== false) {
      writeFileSync(join(app, "deploy", "host-config-contract"), "ansible-v1\n");
    }

    // Exercise the real setup/library and deployment guard. The package sentinel stops the legacy setup
    // path at its first host operation; no package manager or service command can run in these fixtures.
    writeFileSync(join(bin, "apt-get"), `#!/bin/sh
printf 'apt-get %s\n' "$*" >> "$GUARD_LOG"
exit 77
`, { mode: 0o755 });
    writeFileSync(join(bin, "flock"), `#!/bin/sh
printf 'flock %s\n' "$*" >> "$GUARD_LOG"
[ "$1" = -n ] && [ "$2" = 9 ] || exit 78
[ "$GUARD_LOCK" != contended ] || exit 1
printf 'held\n' >&9
if [ "$GUARD_LOCK" = adopt ]; then printf 'ansible-v1\n' > "$HOST_CONFIG_OWNER_FILE"; fi
`, { mode: 0o755 });

    const command = operation === "setup" ? ["bash", SETUP] : ["bash", "-c", String.raw`
set -euo pipefail
source "$1"
REF=v1.24.0
deploy_binary() {
  printf 'deploy:%s\n' "$HOST_CONFIG_OWNER" >> "$GUARD_LOG"
  return 77
}
deploy_main
`, "ownership-guard", DEPLOY];
    const result = Bun.spawnSync({
      cmd: command,
      env: {
        ...process.env,
        PATH: bin,
        APP_DIR: app,
        HOST_CONFIG_OWNER_FILE: owner,
        DEPLOY_LOCK_FILE: lockFile,
        RELEASE_TAG: options.tag,
        GUARD_LOG: log,
        GUARD_LOCK: options.lock ?? "acquire",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      status: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
      operations: readFileSync(log, "utf8").trim().split("\n"),
      lockContents: readFileSync(lockFile, "utf8"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("setup refuses managed ownership before package operations", () => {
  const result = runGuard("setup", { marker: "ansible-v1\n" });
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("use the infrastructure owner instead of setup.sh");
  expect(result.operations).toEqual(["flock -n 9"]);
  expect(result.lockContents).toBe("held\n");
});

test("setup requires trusted Cosign before its first package operation", () => {
  const result = runGuard("setup", { cosign: false });
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("trusted cosign is required");
  expect(result.operations).toEqual(["flock -n 9"]);
});

test("setup rejects an unsupported release before changing packages", () => {
  const result = runGuard("setup", { tag: "v1.14.8" });
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("unsupported release tag");
  expect(result.operations).toEqual(["flock -n 9"]);
});

for (const operation of ["setup", "deploy"] as const) {
  test(`${operation} refuses an invalid marker before its first operation`, () => {
    const result = runGuard(operation, { marker: "ansible-v1\nextra\n" });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("invalid host configuration ownership");
    expect(result.operations).toEqual(["flock -n 9"]);
  });

  test(`${operation} refuses lock contention before reading an invalid marker`, () => {
    const result = runGuard(operation, { marker: "invalid\n", lock: "contended" });
    expect(result.status, result.output).toBe(2);
    expect(result.output).toContain("already running");
    expect(result.output).not.toContain("invalid host configuration ownership");
    expect(result.operations).toEqual(["flock -n 9"]);
    expect(result.lockContents).toBe("");
  });

  test(`${operation} keeps the legacy path when the ownership marker is absent`, () => {
    const result = runGuard(operation, { installedContract: false });
    expect(result.status, result.output).toBe(77);
    expect(result.operations).toEqual([
      "flock -n 9",
      operation === "setup" ? "apt-get update -qq" : "deploy:release",
    ]);
    expect(result.lockContents).toBe("held\n");
  });

  test(`${operation} reads ownership established during lock acquisition`, () => {
    const result = runGuard(operation, { lock: "adopt" });
    expect(result.status, result.output).toBe(operation === "setup" ? 1 : 77);
    expect(result.operations).toEqual(operation === "setup"
      ? ["flock -n 9"]
      : ["flock -n 9", "deploy:ansible-v1"]);
  });
}

test("managed deploy refuses an incompatible installed tool tree before activation", () => {
  const result = runGuard("deploy", { marker: "ansible-v1\n", installedContract: false });
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("deploy tree lacks the ansible-v1 host configuration contract");
  expect(result.operations).toEqual(["flock -n 9"]);
});
