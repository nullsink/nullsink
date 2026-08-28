// Release origin is part of the deployment trust boundary. A missing canonical GitLab asset must never be
// satisfied by same-named bytes from the retired GitHub project; only the closed historical bridge set may
// use that compatibility path.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../deploy/lib.sh", import.meta.url));

const HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"; TAG="$3"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
RELEASE_BASE_URL=https://gitlab.invalid/nullsink/releases
LEGACY_RELEASE_BASE_URL=https://github.invalid/nullsink/releases/download
# shellcheck source=/dev/null
source "$LIB"

curl() {
  local url='' output='' argument
  while [ "$#" -gt 0 ]; do
    argument="$1"; shift
    if [ "$argument" = -o ]; then output="$1"; shift
    elif [[ "$argument" = https://* ]]; then url="$argument"
    fi
  done
  printf 'request=%s\n' "$url" >> "$work/requests"
  case "$url" in
    https://gitlab.invalid/*)
      [ "$MODE" = canonical_hit ] || return 22
      printf 'gitlab bytes\n' > "$output"
      ;;
    https://github.invalid/*)
      printf 'github bytes\n' > "$output"
      ;;
    *) return 22 ;;
  esac
}

if fetch_asset "$TAG" artifact.bin "$work"; then result=success; else result=refused; fi
printf 'result=%s\n' "$result"
printf 'asset=%s\n' "$([ -f "$work/artifact.bin" ] && tr -d '\n' < "$work/artifact.bin" || echo absent)"
[ ! -f "$work/requests" ] || cat "$work/requests"
`;

function run(mode: string, tag: string) {
  return Bun.spawnSync({
    cmd: ["bash", "-c", HARNESS, "release-origin-harness", LIB, mode, tag],
    stdout: "pipe",
    stderr: "pipe",
  });
}

function output(result: ReturnType<typeof run>) {
  return result.stdout.toString() + result.stderr.toString();
}

test("a canonical GitLab miss fails closed without consulting retired GitHub", () => {
  const result = run("canonical_miss", "v1.15.0");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=refused");
  expect(out).toContain("asset=absent");
  expect(out).toContain("request=https://gitlab.invalid/nullsink/releases/v1.15.0/downloads/artifact.bin");
  expect(out).not.toContain("request=https://github.invalid/");
  expect(out).toContain("retired GitHub fallback is disabled");
});

test("a canonical asset is accepted directly from GitLab", () => {
  const result = run("canonical_hit", "v2.0.0");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=success");
  expect(out).toContain("asset=gitlab bytes");
  expect(out).not.toContain("request=https://github.invalid/");
});

test("a release from the retired forge may fall back to its GitHub asset", () => {
  const result = run("legacy_miss", "v1.14.1");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=success");
  expect(out).toContain("asset=github bytes");
  expect(out).toContain("request=https://gitlab.invalid/nullsink/releases/v1.14.1/downloads/artifact.bin");
  expect(out).toContain("request=https://github.invalid/nullsink/releases/download/v1.14.1/artifact.bin");
});

for (const tag of ["v1.14.2", "v1.14.3", "v1.14.4", "v1.14.5", "v1.14.6", "v1.14.7"]) {
  test(`${tag} remains GitLab-only even though it uses the legacy UI layout`, () => {
    const result = run("gitlab_miss", tag);
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out).toContain("result=refused");
    expect(out).toContain("asset=absent");
    expect(out).toContain(`request=https://gitlab.invalid/nullsink/releases/${tag}/downloads/artifact.bin`);
    expect(out).not.toContain("request=https://github.invalid/");
    expect(out).toContain("retired GitHub fallback is disabled");
  });
}

test("an unpublished tag in the cutover gap has no source contract", () => {
  const result = run("unsupported", "v1.14.8");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=refused");
  expect(out).toContain("asset=absent");
  expect(out).toContain("has no supported artifact-source contract");
  expect(out).not.toContain("request=");
});
