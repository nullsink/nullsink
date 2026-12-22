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
  for argument in "$@"; do
    printf 'curl-arg=%s\n' "$argument" >> "$work/curl-args"
  done
  while [ "$#" -gt 0 ]; do
    argument="$1"; shift
    if [ "$argument" = -o ]; then output="$1"; shift
    elif [[ "$argument" = https://* ]]; then url="$argument"
    fi
  done
  printf 'curl-called=%s\n' "$url" >&2
  printf 'request=%s\n' "$url" >> "$work/requests"
  case "$url" in
    https://gitlab.invalid/*)
      if [ "$MODE" = canonical_hit ]; then
        printf 'gitlab bytes\n' > "$output"
      elif [ "$MODE" = timeout_partial ]; then
        printf 'partial bytes\n' > "$output"
        return 28
      else
        return 22
      fi
      ;;
    https://github.invalid/*)
      printf 'github bytes\n' > "$output"
      ;;
    *) return 22 ;;
  esac
}

if fetch_asset "$TAG" artifact.bin "$work" > "$work/events" 2>&1; then result=success; else result=refused; fi
printf 'result=%s\n' "$result"
printf 'asset=%s\n' "$([ -f "$work/artifact.bin" ] && tr -d '\n' < "$work/artifact.bin" || echo absent)"
[ ! -f "$work/events" ] || cat "$work/events"
[ ! -f "$work/requests" ] || cat "$work/requests"
[ ! -f "$work/curl-args" ] || cat "$work/curl-args"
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

test("release fetches announce the asset before curl and use bounded non-interactive requests", () => {
  const result = run("canonical_hit", "v2.0.0");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);

  const announcement = out.indexOf("fetching artifact.bin from GitLab");
  const request = out.indexOf(
    "curl-called=https://gitlab.invalid/nullsink/releases/v2.0.0/downloads/artifact.bin",
  );
  expect(announcement).toBeGreaterThanOrEqual(0);
  expect(request).toBeGreaterThan(announcement);
  expect(out).toContain("curl-arg=--fail");
  expect(out).toContain("curl-arg=--location");
  expect(out).toContain("curl-arg=--show-error");
  expect(out).toContain("curl-arg=--connect-timeout\ncurl-arg=10");
  expect(out).toContain("curl-arg=--max-time\ncurl-arg=600");
  expect(out).toContain("curl-arg=--silent");
  expect(out).not.toContain("curl-arg=--progress-bar");
});

test("a timed-out canonical fetch removes partial bytes and does not fall back", () => {
  const result = run("timeout_partial", "v1.15.0");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=refused");
  expect(out).toContain("asset=absent");
  expect(out).toContain("request=https://gitlab.invalid/nullsink/releases/v1.15.0/downloads/artifact.bin");
  expect(out).not.toContain("request=https://github.invalid/");
  expect(out).toContain("retired GitHub fallback is disabled");
});

test("a release from the retired forge may fall back to its GitHub asset", () => {
  const result = run("legacy_miss", "v1.14.1");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=success");
  expect(out).toContain("asset=github bytes");
  expect(out).toContain("request=https://gitlab.invalid/nullsink/releases/v1.14.1/downloads/artifact.bin");
  expect(out).toContain("request=https://github.invalid/nullsink/releases/download/v1.14.1/artifact.bin");

  const gitlabAnnouncement = out.indexOf("fetching artifact.bin from GitLab");
  const gitlabRequest = out.indexOf(
    "curl-called=https://gitlab.invalid/nullsink/releases/v1.14.1/downloads/artifact.bin",
  );
  const githubAnnouncement = out.indexOf("fetching artifact.bin from retired GitHub");
  const githubRequest = out.indexOf(
    "curl-called=https://github.invalid/nullsink/releases/download/v1.14.1/artifact.bin",
  );
  expect(gitlabRequest).toBeGreaterThan(gitlabAnnouncement);
  expect(githubAnnouncement).toBeGreaterThan(gitlabRequest);
  expect(githubRequest).toBeGreaterThan(githubAnnouncement);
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
