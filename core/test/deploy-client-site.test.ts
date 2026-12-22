// The release-site installer runs on a source-free box, so exercise the real release-verification and shell gates with
// local release fixtures. A malformed but correctly checksummed archive must never move current-web.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../deploy/lib.sh", import.meta.url));
const DEPLOY = fileURLToPath(new URL("../deploy/deploy.sh", import.meta.url));
const RELEASE_FIXTURES = fileURLToPath(new URL("./fixtures/release-verification.sh", import.meta.url));

const INSTALL_HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"; RELEASE_FIXTURES="$3"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# shellcheck source=/dev/null
source "$RELEASE_FIXTURES"
fixture_cosign "$work/test-bin"
fixture="$work/fixture"; build="$work/build"; web="$work/web"
tag=v1.15.0
mkdir -p "$fixture" "$build/dist" "$web/web-vold"
printf 'old site\n' > "$web/web-vold/index.html"
mkdir -p "$web/web-vold/assets" "$web/web-vold/_assets"
printf 'legacy public asset\n' > "$web/web-vold/assets/legacy.hash.js"
printf 'legacy astro asset\n' > "$web/web-vold/_assets/legacy.hash.css"
ln -s web-vold "$web/current-web"

# shellcheck source=/dev/null
source "$LIB"
chown() { :; }
fetch_asset() { cp "$fixture/$2" "$3/$2"; }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

for page in '' fund models api privacy terms; do
  if [ -n "$page" ]; then page_dir="$build/dist/$page"; else page_dir="$build/dist"; fi
  mkdir -p "$page_dir"
  printf '<!doctype html><a href="/terms/">Terms</a>\n' > "$page_dir/index.html"
done
printf '<!doctype html><a href="/">Home</a><link rel="icon" href="/favicon.svg"><script type="module" src="/_assets/fund.hash.js"></script>\n' > "$build/dist/fund/index.html"
printf '<!doctype html><a href="/fund/">Fund</a>\n' > "$build/dist/404.html"
mkdir -p "$build/dist/.well-known" "$build/dist/_assets"
printf 'Contact: mailto:security@example.invalid\n' > "$build/dist/.well-known/security.txt"
printf 'public key\n' > "$build/dist/.well-known/security-pgp.asc"
printf 'module\n' > "$build/dist/_assets/fund.hash.js"
for asset in favicon.ico favicon.svg apple-touch-icon.png og.png; do printf '%s\n' "$asset" > "$build/dist/$asset"; done
printf 'User-agent: *\nAllow: /\n' > "$build/dist/robots.txt"
printf '<sitemapindex/>\n' > "$build/dist/sitemap-index.xml"
printf '<urlset/>\n' > "$build/dist/sitemap-0.xml"
printf 'canonical-static-site-v1\n' > "$build/dist/.nullsink-site-contract-v1"

case "$MODE" in
  missing_marker) rm "$build/dist/.nullsink-site-contract-v1" ;;
  malformed_marker) printf 'not-the-declared-contract\n' > "$build/dist/.nullsink-site-contract-v1" ;;
  missing_fund) rm "$build/dist/fund/index.html" ;;
  missing_document) rm "$build/dist/privacy/index.html" ;;
  missing_security) rm "$build/dist/.well-known/security-pgp.asc" ;;
  missing_brand) rm "$build/dist/og.png" ;;
  missing_reference) rm "$build/dist/_assets/fund.hash.js" ;;
  retained_missing_reference)
    cp "$build/dist/_assets/fund.hash.js" "$web/web-vold/_assets/fund.hash.js"
    rm "$build/dist/_assets/fund.hash.js"
    ;;
  asset_collision) printf 'different bytes\n' > "$web/web-vold/_assets/fund.hash.js" ;;
  permissive)
    find "$build/dist" -type d -exec chmod 0777 {} +
    find "$build/dist" -type f -exec chmod 0666 {} +
    chmod 0777 "$web/web-vold/assets" "$web/web-vold/_assets"
    chmod 0666 "$web/web-vold/assets/legacy.hash.js" "$web/web-vold/_assets/legacy.hash.css"
    ;;
esac

tar -czf "$fixture/nullsink-ui-$tag.tar.gz" -C "$build" dist
fixture_release_manifest "$fixture" "$tag" "nullsink-ui-$tag.tar.gz"

if install_client_ui "$tag" "$web"; then result=installed; else result=refused; fi
printf 'result=%s\n' "$result"
printf 'current=%s\n' "$(readlink "$web/current-web")"
printf 'old_present=%s\n' "$([ -f "$web/web-vold/index.html" ] && echo yes || echo no)"
printf 'new_present=%s\n' "$([ -f "$web/web-$tag/index.html" ] && echo yes || echo no)"
printf 'legacy_assets=%s\n' "$([ -f "$web/web-$tag/assets/legacy.hash.js" ] && [ -f "$web/web-$tag/_assets/legacy.hash.css" ] && echo yes || echo no)"
printf 'stage_present=%s\n' "$([ -e "$web/web-$tag.new" ] && echo yes || echo no)"
if [ -d "$web/web-$tag" ]; then
  printf 'root_mode=%s\n' "$(mode_of "$web/web-$tag")"
  printf 'document_mode=%s\n' "$(mode_of "$web/web-$tag/index.html")"
  printf 'retained_mode=%s\n' "$(mode_of "$web/web-$tag/assets/legacy.hash.js")"
fi
`;

function runInstall(mode: string) {
  const result = Bun.spawnSync({
    cmd: ["bash", "-c", INSTALL_HARNESS, "client-site-harness", LIB, mode, RELEASE_FIXTURES],
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = output(result);
  expect(out).toContain("test-only cosign boundary accepted");
  expect(out).toContain("nullsink-ui-v1.15.0.tar.gz: OK");
  return result;
}

function output(result: ReturnType<typeof runInstall>) {
  return result.stdout.toString() + result.stderr.toString();
}

test("a complete canonical site activates only after all local references resolve", () => {
  const result = runInstall("good");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=installed");
  expect(out).toContain("current=web-v1.15.0");
  expect(out).toContain("new_present=yes");
  expect(out).toContain("legacy_assets=yes");
  expect(out).toContain("stage_present=no");
});

test("canonical site activation removes permissive archive and retained-asset modes", () => {
  const result = runInstall("permissive");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=installed");
  expect(out).toContain("current=web-v1.15.0");
  expect(out).toContain("root_mode=755");
  expect(out).toContain("document_mode=644");
  expect(out).toContain("retained_mode=644");
});

for (const [mode, diagnostic] of [
  ["missing_marker", ".nullsink-site-contract-v1"],
  ["malformed_marker", "malformed .nullsink-site-contract-v1"],
  ["missing_fund", "fund/index.html"],
  ["missing_document", "privacy/index.html"],
  ["missing_security", ".well-known/security-pgp.asc"],
  ["missing_brand", "og.png"],
  ["missing_reference", "/_assets/fund.hash.js"],
  ["retained_missing_reference", "/_assets/fund.hash.js"],
  ["asset_collision", "immutable UI asset collision at /_assets/fund.hash.js"],
] as const) {
  test(`a checksummed site with ${mode.replaceAll("_", " ")} leaves current-web untouched`, () => {
    const result = runInstall(mode);
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out).toContain(diagnostic);
    expect(out).toContain("result=refused");
    expect(out).toContain("current=web-vold");
    expect(out).toContain("old_present=yes");
    expect(out).toContain("new_present=no");
    expect(out).toContain("stage_present=no");
  });
}

const LEGACY_INSTALL_HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"; TAG="$3"; RELEASE_FIXTURES="$4"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# shellcheck source=/dev/null
source "$RELEASE_FIXTURES"
fixture_cosign "$work/test-bin"
fixture="$work/fixture"; build="$work/build"; web="$work/web"
tag="$TAG"
mkdir -p "$fixture" "$build/dist/assets" "$build/dist/_assets" "$web"
printf '<!doctype html><link rel="stylesheet" href="/assets/legacy.hash.css"><script src="/_assets/legacy.hash.js"></script>\n' > "$build/dist/index.html"
printf 'legacy css\n' > "$build/dist/assets/legacy.hash.css"
printf 'legacy js\n' > "$build/dist/_assets/legacy.hash.js"
[ "$MODE" != missing_reference ] || rm "$build/dist/_assets/legacy.hash.js"

# shellcheck source=/dev/null
source "$LIB"
chown() { :; }
fetch_asset() { cp "$fixture/$2" "$3/$2"; }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

if [ "$MODE" = permissive ]; then
  find "$build/dist" -type d -exec chmod 0777 {} +
  find "$build/dist" -type f -exec chmod 0666 {} +
fi

tar -czf "$fixture/nullsink-ui-$tag.tar.gz" -C "$build" dist
fixture_release_manifest "$fixture" "$tag" "nullsink-ui-$tag.tar.gz"
if install_client_ui "$tag" "$web"; then result=installed; else result=refused; fi
printf 'result=%s\n' "$result"
printf 'current=%s\n' "$(readlink "$web/current-web" 2>/dev/null || true)"
printf 'root=%s\n' "$([ -f "$web/web-$tag/index.html" ] && echo yes || echo no)"
printf 'stage_present=%s\n' "$([ -e "$web/web-$tag.new" ] && echo yes || echo no)"
if [ -d "$web/web-$tag" ]; then
  printf 'root_mode=%s\n' "$(mode_of "$web/web-$tag")"
  printf 'document_mode=%s\n' "$(mode_of "$web/web-$tag/index.html")"
fi
`;

function runLegacyInstall(mode: string, tag = "v1.14.7") {
  const result = Bun.spawnSync({
    cmd: ["bash", "-c", LEGACY_INSTALL_HARNESS, "legacy-client-site-harness", LIB, mode, tag, RELEASE_FIXTURES],
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = output(result);
  if (mode !== "unsupported") {
    expect(out).toContain("test-only cosign boundary accepted");
    expect(out).toContain(`nullsink-ui-${tag}.tar.gz: OK`);
  }
  return result;
}

for (const tag of ["v1.14.4", "v1.14.5", "v1.14.6", "v1.14.7"]) {
  test(`${tag} installs with the bounded legacy root and reference-closure contract`, () => {
    const result = runLegacyInstall("good", tag);
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out).toContain("result=installed");
    expect(out).toContain(`current=web-${tag}`);
    expect(out).toContain("root=yes");
    expect(out).toContain("stage_present=no");
  });
}

test("an explicit legacy install also removes permissive archive modes", () => {
  const result = runLegacyInstall("permissive");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=installed");
  expect(out).toContain("root_mode=755");
  expect(out).toContain("document_mode=644");
});

test("a bounded historical release with an incomplete reference closure is refused", () => {
  const result = runLegacyInstall("missing_reference");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("references missing local asset /_assets/legacy.hash.js");
  expect(out).toContain("result=refused");
  expect(out).toContain("current=");
  expect(out).toContain("root=no");
  expect(out).toContain("stage_present=no");
});

test("an unpublished legacy tag is refused even before checking the site signature", () => {
  const result = runLegacyInstall("unsupported", "v1.14.8");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("unsupported release tag: v1.14.8");
  expect(out).not.toContain("test-only cosign boundary accepted");
  expect(out).toContain("result=refused");
  expect(out).toContain("current=");
  expect(out).toContain("root=no");
  expect(out).toContain("stage_present=no");
});

const HEALTH_HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"; TAG="$3"; HEALTH_TIMEOUT=1
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
MONITOR_ENV_FILE="$work/monitor.env"
printf 'NULLSINK_DOMAIN=nullsink.example\n' > "$MONITOR_ENV_FILE"
case "$MODE" in
  local) ;;
  private) printf 'EDGE_HEALTH_BASE_URL=http://127.0.0.1:8083\n' >> "$MONITOR_ENV_FILE" ;;
  private_override)
    printf 'EDGE_HEALTH_BASE_URL=http://wrong.invalid\n' >> "$MONITOR_ENV_FILE"
    EDGE_HEALTH_BASE_URL=http://edge.invalid
    ;;
  *) EDGE_HEALTH_BASE_URL=http://edge.invalid ;;
esac
# shellcheck source=/dev/null
source "$LIB"
curl() {
  local output='' url='' arg
  printf 'ARGS:' >> "$work/requests"
  printf '%s|' "$@" >> "$work/requests"
  printf '\n' >> "$work/requests"
  while [ "$#" -gt 0 ]; do
    arg="$1"; shift
    if [ "$arg" = -o ]; then output="$1"; shift; else url="$arg"; fi
  done
  case "$url" in
    */fund/)
      if [ "$MODE" = no_script ]; then
        printf '<!doctype html><h1>Fund</h1>\n' > "$output"
      else
        printf '<!doctype html><script type="module" src="/_assets/fund.hash.js"></script>\n' > "$output"
      fi
      ;;
    */)
      printf '<!doctype html><link rel="stylesheet" href="/assets/legacy.hash.css"><script src="/_assets/legacy.hash.js"></script>\n' > "$output"
      ;;
    */_assets/fund.hash.js)
      [ "$MODE" != missing_js ] || return 22
      printf 'export {};\n' > "$output"
      ;;
    */assets/legacy.hash.css|*/_assets/legacy.hash.js)
      printf 'legacy asset\n' > "$output"
      ;;
    *) return 22 ;;
  esac
}
if health_ok_release_web "$TAG"; then result=healthy; else result=unhealthy; fi
printf 'result=%s\n' "$result"
cat "$work/requests" 2>/dev/null || true
`;

function runHealth(mode: string, tag = "v1.15.0") {
  return Bun.spawnSync({
    cmd: ["bash", "-c", HEALTH_HARNESS, "client-site-health", LIB, mode, tag],
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("the site health gate fetches Fund and its referenced module through the configured edge", () => {
  const result = runHealth("good");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=healthy");
  expect(out).toContain("http://edge.invalid/fund/");
  expect(out).toContain("http://edge.invalid/_assets/fund.hash.js");
});

for (const [mode, base] of [["private", "http://127.0.0.1:8083"], ["private_override", "http://edge.invalid"]] as const) {
  test(`${mode} probe uses the selected Caddy endpoint for the website and assets`, () => {
    const result = runHealth(mode);
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out).toContain("result=healthy");
    expect(out).toContain(`${base}/fund/`);
    expect(out).toContain(`${base}/_assets/fund.hash.js`);
    if (mode === "private") expect(out).toContain("--noproxy|*|");
    else expect(out).not.toContain("--noproxy|");
    expect(out).not.toContain("--resolve|");
  });
}

const PRIVATE_PROBE_HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
MONITOR_ENV_FILE="$work/monitor.env"
unset EDGE_HEALTH_BASE_URL
printf 'NULLSINK_DOMAIN=fixture.invalid\nUNRELATED=$(touch "%s/executed")\n' "$work" > "$MONITOR_ENV_FILE"
case "$MODE" in
  good) printf 'EDGE_HEALTH_BASE_URL=http://127.0.0.1:8083/\n' >> "$MONITOR_ENV_FILE" ;;
  blank) printf 'EDGE_HEALTH_BASE_URL=\n' >> "$MONITOR_ENV_FILE" ;;
  remote) printf 'EDGE_HEALTH_BASE_URL=https://remote.invalid\n' >> "$MONITOR_ENV_FILE" ;;
  command) printf 'EDGE_HEALTH_BASE_URL=$(touch "%s/executed")\n' "$work" >> "$MONITOR_ENV_FILE" ;;
  wrong_port) printf 'EDGE_HEALTH_BASE_URL=http://127.0.0.1:8080\n' >> "$MONITOR_ENV_FILE" ;;
esac
# shellcheck source=/dev/null
source "$LIB"
curl() { printf 'FETCH:'; printf '%s|' "$@"; printf '\n'; }
if edge_fetch /rails /dev/null; then printf 'healthy\n'; else printf 'refused\n'; fi
[ ! -e "$work/executed" ] || { echo 'monitor file was executed'; exit 1; }
`;

for (const mode of ["good", "blank", "remote", "command", "wrong_port"] as const) {
  test(`persisted private probe ${mode} is treated as data and fails closed when invalid`, () => {
    const result = Bun.spawnSync({cmd: ["bash", "-c", PRIVATE_PROBE_HARNESS, "private-probe", LIB, mode], stdout: "pipe", stderr: "pipe"});
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    if (mode === "good") {
      expect(out).toContain("healthy");
      expect(out).toContain("--noproxy|*|");
      expect(out).toContain("http://127.0.0.1:8083/rails");
    } else {
      expect(out).toContain("refused");
      expect(out).toContain("invalid EDGE_HEALTH_BASE_URL");
      expect(out).not.toContain("FETCH:");
    }
  });
}

test("the default edge probe preserves TLS hostname while resolving Caddy to loopback", () => {
  const result = runHealth("local");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=healthy");
  expect(out).toContain("--noproxy|nullsink.example|");
  expect(out).toContain("--resolve|nullsink.example:443:127.0.0.1|");
  expect(out).toContain("https://nullsink.example/fund/");
});

for (const tag of ["v1.14.6", "v1.14.7"]) {
  test(`an explicit rollback to ${tag} gates the activated legacy root and assets`, () => {
    const result = runHealth("legacy", tag);
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out).toContain("result=healthy");
    expect(out).toContain("http://edge.invalid/");
    expect(out).toContain("http://edge.invalid/assets/legacy.hash.css");
    expect(out).toContain("http://edge.invalid/_assets/legacy.hash.js");
    expect(out).not.toContain("http://edge.invalid/fund/");
  });
}

test("an unsupported rollback target has no web health contract", () => {
  const result = runHealth("legacy", "v1.14.8");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("result=unhealthy");
  expect(out).not.toContain("ARGS:");
});

for (const mode of ["missing_js", "no_script"] as const) {
  test(`the site health gate rejects ${mode.replaceAll("_", " ")}`, () => {
    const result = runHealth(mode);
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out).toContain("result=unhealthy");
  });
}

const VERSION_HEALTH_HARNESS = String.raw`
set -euo pipefail
LIB="$1"; MODE="$2"; HEALTH_TIMEOUT=1
# shellcheck source=/dev/null
source "$LIB"
sleep() { :; }
curl() {
  if [ "$MODE" = matching ]; then printf 'ok v1.15.0'; else printf 'ok v1.14.4'; fi
}
if health_ok 8080 v1.15.0; then printf 'healthy\n'; else printf 'unhealthy\n'; fi
`;

for (const [mode, expected] of [["matching", "healthy"], ["stale", "unhealthy"]] as const) {
  test(`version-aware health reports a ${mode} service as ${expected}`, () => {
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", VERSION_HEALTH_HARNESS, "version-health", LIB, mode],
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = output(result);
    expect(result.exitCode, out).toBe(0);
    expect(out.trim()).toBe(expected);
  });
}

const TRANSACTION_PHASE_HARNESS = String.raw`
set -euo pipefail
DEPLOY="$1"; MODE="$2"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
APP_DIR="$work/app"; WEB_BASE="$work/web"; DEPLOY_LOCK_FILE="$work/deploy.lock"
mkdir -p "$APP_DIR" "$WEB_BASE"
# shellcheck source=/dev/null
source "$DEPLOY"
REF=v1.15.9
DEPLOY_TRANSACTION_ARMED=1
DEPLOY_TRANSACTION_COMMITTED=0
DEPLOY_TRANSACTION_ROLLING_BACK=0
DEPLOY_TRANSACTION_SNAPSHOT_READY=1
DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=0
DEPLOY_TRANSACTION_DIR="$APP_DIR/.deploy-transaction.test"
mkdir -p "$DEPLOY_TRANSACTION_DIR" "$WEB_BASE/web-$REF.new"
CONTROL_SERVICE_DRAIN_TIMEOUT=1

systemctl() {
  local action="$1"
  shift
  case "$action" in
    show)
      case "$1" in
        status-check.timer) printf 'active\n' ;;
        backup.timer) printf 'inactive\n' ;;
        *) printf 'ActiveState=active\nJob=27\n' ;;
      esac
      ;;
    *)
      printf '%s' "$action"
      printf ' %s' "$@"
      printf '\n'
      ;;
  esac
}
# Remove Bash's live clock behavior so only the fake sleep advances this fixture.
unset SECONDS
SECONDS=0
sleep() { SECONDS=$((SECONDS + 1)); }
timeout() { shift 2; "$@"; }
restore_complete_deploy_snapshot() {
  printf 'full-rollback: quiesce services and restore previous release\n'
}

if [ "$MODE" = pre-live ]; then
  if suspend_control_timers; then printf 'drain=unexpected-success\n'; else printf 'drain=failed\n'; fi
else
  DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=1
fi
rollback_deploy_transaction
printf 'stage=%s\n' "$([ -e "$WEB_BASE/web-$REF.new" ] && echo yes || echo no)"
printf 'snapshot=%s\n' "$([ -e "$DEPLOY_TRANSACTION_DIR" ] && echo yes || echo no)"
`;

function runTransactionPhase(mode: "pre-live" | "live") {
  return Bun.spawnSync({
    cmd: ["bash", "-c", TRANSACTION_PHASE_HARNESS, "transaction-phase", DEPLOY, mode],
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("a one-shot drain timeout uses pre-live cleanup without quiescing services", () => {
  const result = runTransactionPhase("pre-live");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("drain=failed");
  expect(out).toContain("stage=no");
  expect(out).toContain("snapshot=no");
  expect(out).toContain("start status-check.timer");
  expect(out).not.toContain("full-rollback");
  expect(out).not.toContain("stop status-check.service");
  expect(out).not.toContain("stop backup.service");
  expect(out).not.toContain("stop nullsink-bitcoin-label-export.service");
  expect(out).not.toContain("restart nullsink-");
});

test("a failure after live mutation still dispatches the full release rollback", () => {
  const result = runTransactionPhase("live");
  const out = output(result);
  expect(result.exitCode, out).toBe(0);
  expect(out).toContain("full-rollback: quiesce services and restore previous release");
  expect(out).toContain("stage=yes");
  expect(out).toContain("snapshot=yes");
});

test("redeploy arms one full transaction before mutation and uses version-aware health gates", () => {
  const deploy = readFileSync(DEPLOY, "utf8");
  const begin = deploy.indexOf("  begin_deploy_transaction               #");
  const stage = deploy.indexOf('stage_client_ui "$REF" "$WEB_BASE"');
  const mutation = deploy.indexOf("  DEPLOY_TRANSACTION_LIVE_MUTATION_STARTED=1");
  const binaries = deploy.indexOf('install_binary "$REF"');
  const restart = deploy.indexOf("  restart_app");
  const appHealth = deploy.indexOf('  if ! health_ok_app "$REF";');
  const railsHealth = deploy.indexOf("  if ! health_ok_rails;");
  const activate = deploy.indexOf('  activate_client_ui "$REF" "$WEB_BASE" 1');
  const webHealth = deploy.indexOf('  if ! health_ok_release_web "$REF";');
  expect(begin).toBeGreaterThan(-1);
  expect(stage).toBeGreaterThan(begin);
  expect(mutation).toBeGreaterThan(stage);
  expect(binaries).toBeGreaterThan(mutation);
  expect(restart).toBeGreaterThan(binaries);
  expect(appHealth).toBeGreaterThan(restart);
  expect(railsHealth).toBeGreaterThan(appHealth);
  expect(activate).toBeGreaterThan(railsHealth);
  expect(webHealth).toBeGreaterThan(activate);
  expect(deploy).toContain("trap deploy_exit_trap EXIT");
  expect(deploy).toContain("restore_complete_deploy_snapshot");
  expect(deploy.indexOf('rm -rf "$DEPLOY_TRANSACTION_DIR"')).toBeGreaterThan(
    deploy.indexOf("DEPLOY_TRANSACTION_COMMITTED=1"),
  );
});
