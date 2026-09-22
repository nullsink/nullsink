import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const installer = readFileSync(fileURLToPath(new URL("../../.gitlab/scripts/install-linters.sh", import.meta.url)), "utf8");
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nullsink-linter-cache-"));
  temporaryRoots.push(root);
  const project = join(root, "project with spaces");
  const cache = join(project, ".cache", "linters");
  const bin = join(root, "bin");
  const archives = join(root, "archives");
  const installed = join(root, "installed");
  for (const path of [project, bin, archives, installed]) mkdirSync(path, { recursive: true });

  // Use real archives and checksums, replacing only the pinned digests in a copy
  // of the installer. No external downloads or privileged installs are needed.
  const shellcheckVersion = installer.match(/readonly shellcheck_version=(\S+)/)![1];
  const caddyVersion = installer.match(/readonly caddy_version=(\S+)/)![1];
  const names = {
    shellcheck: `shellcheck-v${shellcheckVersion}.linux.x86_64.tar.xz`,
    caddy: `caddy_${caddyVersion}_linux_amd64.tar.gz`,
  };
  const shellcheckDirectory = `shellcheck-v${shellcheckVersion}`;
  mkdirSync(join(root, shellcheckDirectory));
  writeFileSync(join(root, shellcheckDirectory, "shellcheck"), "verified shellcheck\n");
  writeFileSync(join(root, "caddy"), "verified caddy\n");
  for (const [name, entry] of [
    [names.shellcheck, shellcheckDirectory],
    [names.caddy, "caddy"],
  ]) {
    const result = Bun.spawnSync(["tar", "-czf", join(archives, name), "-C", root, entry], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
  const digest = (name: string, algorithm: string) => createHash(algorithm).update(readFileSync(join(archives, name))).digest("hex");
  const script = join(root, "install-linters.sh");
  writeFileSync(script, installer
    .replace(/readonly shellcheck_sha256=\S+/, `readonly shellcheck_sha256=${digest(names.shellcheck, "sha256")}`)
    .replace(/readonly caddy_sha512=\S+/, `readonly caddy_sha512=${digest(names.caddy, "sha512")}`));

  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash
set -euo pipefail
url='' output=''
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    -o) output="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
name="\${url##*/}"
printf '%s\\n' "$name" >> "$FIXTURE_ROOT/downloads"
if [[ "$name" == "\${BROKEN_ARCHIVE:-}" ]]; then
  printf 'invalid or partial download\\n' > "$output"
  exit "\${DOWNLOAD_EXIT:-0}"
fi
cp "$FIXTURE_ROOT/archives/$name" "$output"
`, { mode: 0o755 });

  writeFileSync(join(bin, "install"), `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == -m755 && "$3" == /usr/local/bin/* ]]
cp "$2" "$FIXTURE_ROOT/installed/\${3##*/}"
`, { mode: 0o755 });

  // The fixture uses gzip for both archives so the core test job does not need
  // the xz package used only by lint. Extraction still uses the real tar tool.
  writeFileSync(join(bin, "tar"), `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == -xJf ]]; then
  shift
  exec "$FIXTURE_TAR" -xzf "$@"
fi
exec "$FIXTURE_TAR" "$@"
`, { mode: 0o755 });

  const run = (env: Record<string, string> = {}) => Bun.spawnSync(["bash", script], {
    cwd: project,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI_PROJECT_DIR: project, FIXTURE_ROOT: root, FIXTURE_TAR: Bun.which("tar")!, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const downloads = () => existsSync(join(root, "downloads")) ? readFileSync(join(root, "downloads"), "utf8").trim().split("\n") : [];
  const assertClean = (expectedArchives: string[]) => {
    expect(readdirSync(cache).sort()).toEqual(expectedArchives.sort());
    expect(readdirSync(project)).toEqual([".cache"]);
  };
  return { run, cache, names, downloads, installed, assertClean };
}

test("pinned linter archives download once and install again from a verified cache", () => {
  const f = fixture();
  const cold = f.run();
  expect(cold.exitCode, cold.stderr.toString()).toBe(0);
  expect(f.downloads()).toEqual([f.names.shellcheck, f.names.caddy]);
  rmSync(join(f.installed, "shellcheck"));
  rmSync(join(f.installed, "caddy"));

  const warm = f.run();
  expect(warm.exitCode, warm.stderr.toString()).toBe(0);
  expect(f.downloads()).toEqual([f.names.shellcheck, f.names.caddy]);
  expect(readFileSync(join(f.installed, "shellcheck"), "utf8")).toBe("verified shellcheck\n");
  expect(readFileSync(join(f.installed, "caddy"), "utf8")).toBe("verified caddy\n");
  f.assertClean(Object.values(f.names));
});

test.each(["shellcheck", "caddy"] as const)("a corrupt cached %s archive is replaced before extraction", (tool) => {
  const f = fixture();
  expect(f.run().exitCode).toBe(0);
  writeFileSync(join(f.cache, f.names[tool]), "corrupt cached bytes\n");
  const result = f.run();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(f.downloads()).toEqual([f.names.shellcheck, f.names.caddy, f.names[tool]]);
  expect(readFileSync(join(f.installed, tool), "utf8")).toBe(`verified ${tool}\n`);
  f.assertClean(Object.values(f.names));
});

test.each([0, 28])("a bad download (curl exit %s) fails without caching or installing its bytes", (exitCode) => {
  const f = fixture();
  const result = f.run({ BROKEN_ARCHIVE: f.names.shellcheck, DOWNLOAD_EXIT: String(exitCode) });
  expect(result.exitCode).not.toBe(0);
  expect(f.downloads()).toEqual([f.names.shellcheck]);
  expect(readdirSync(f.installed)).toEqual([]);
  f.assertClean([]);
});
