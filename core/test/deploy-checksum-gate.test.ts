// Exercise the trusted release verifier and real lib.sh callers with a bounded test-only Cosign stub.
// These are policy/flow tests, not cryptographic qualification. Actual signature compatibility is checked separately with real Cosign.
// Explicit returns matter: setup calls installers under `if`, suspending Bash's implicit set -e gate.
import { test, expect } from "bun:test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const LIB = fileURLToPath(new URL("../deploy/lib.sh", import.meta.url));
const VERIFIER = fileURLToPath(new URL("../deploy/verify-release.sh", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/release-verification.sh", import.meta.url));

const HARNESS = String.raw`
set -euo pipefail
LIB="$1"; VERIFIER="$2"; FIXTURE="$3"; ENTRY="$4"; MODE="$5"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
fixture="$work/assets"; tag="$6"; FIXTURE_SIGNER="$7"
NULLSINK_BINARY_DIR="$work/installed"
mkdir -p "$fixture" "$NULLSINK_BINARY_DIR"
source "$FIXTURE"
fixture_cosign "$work/test-bin"
source "$LIB"
fetch_asset() { printf '%s\n' "$3" > "$work/download-dir"; cp "$fixture/$2" "$3/$2"; }
for service in ledger proxy payments; do
  printf 'new-%s\n' "$service" > "$fixture/nullsink-$service-linux-x64"
  printf 'old-%s\n' "$service" > "$NULLSINK_BINARY_DIR/$service-old"
  ln -s "$service-old" "$NULLSINK_BINARY_DIR/current-$service"
done
fixture_release_manifest "$fixture" "$tag" nullsink-ledger-linux-x64 nullsink-proxy-linux-x64 nullsink-payments-linux-x64
case "$MODE" in
  install_failure)
    install() {
      if [ "$3" = "$NULLSINK_BINARY_DIR/nullsink-proxy-$tag" ]; then
        printf 'injected proxy installation failure\n' >&2
        return 1
      fi
      command install "$@"
    }
    ;;
  link_failure)
    ln() {
      if [ "$3" = "$NULLSINK_BINARY_DIR/current-proxy" ]; then
        printf 'injected proxy activation failure\n' >&2
        return 1
      fi
      command ln "$@"
    }
    ;;
  unsigned) rm "$fixture/SHA256SUMS.sigstore.json" ;;
  bad_bundle) printf 'not a bundle\n' > "$fixture/SHA256SUMS.sigstore.json" ;;
  wrong_identity)
    sed 's/refs\/heads\/main/refs\/heads\/untrusted/' "$fixture/SHA256SUMS.sigstore.json" > "$work/bundle"
    mv "$work/bundle" "$fixture/SHA256SUMS.sigstore.json"
    ;;
  wrong_issuer)
    sed 's|"issuer":"[^"]*"|"issuer":"https://attacker.invalid"|' "$fixture/SHA256SUMS.sigstore.json" > "$work/bundle"
    mv "$work/bundle" "$fixture/SHA256SUMS.sigstore.json"
    ;;
  wrong_workflow)
    sed 's|/release.yml@|/checks.yml@|' "$fixture/SHA256SUMS.sigstore.json" > "$work/bundle"
    mv "$work/bundle" "$fixture/SHA256SUMS.sigstore.json"
    ;;
  manifest_mutation) printf '\n' >> "$fixture/SHA256SUMS" ;;
  malformed_manifest)
    printf 'not-a-sha256  unexpected.bin\n' >> "$fixture/SHA256SUMS"
    fixture_release_bundle "$fixture"
    ;;
  wrong_release)
    fixture_release_manifest "$fixture" v1.24.1 nullsink-ledger-linux-x64 nullsink-proxy-linux-x64 nullsink-payments-linux-x64
    ;;
  mixed_release)
    sed -n 's/  deploy-.*$/  nullsink-node-box-v1.24.1.tar.gz/p' "$fixture/SHA256SUMS" > "$work/extra"
    cat "$work/extra" >> "$fixture/SHA256SUMS"
    fixture_release_bundle "$fixture"
    ;;
  tampered) printf 'TAMPERED\n' > "$fixture/nullsink-proxy-linux-x64" ;;
  omitted_proxy)
    # The old --ignore-missing gate accepted this ledger match and activated the unlisted proxy.
    fixture_release_manifest "$fixture" "$tag" nullsink-ledger-linux-x64 nullsink-payments-linux-x64
    printf 'UNLISTED-TAMPERED\n' > "$fixture/nullsink-proxy-linux-x64"
    ;;
  missing_proxy) rm "$fixture/nullsink-proxy-linux-x64" ;;
  missing_manifest) rm "$fixture/SHA256SUMS" ;;
  duplicate_entry)
    grep ' nullsink-proxy-linux-x64$' "$fixture/SHA256SUMS" >> "$work/duplicate"
    cat "$work/duplicate" >> "$fixture/SHA256SUMS"
    fixture_release_bundle "$fixture"
    ;;
  path_escape|absolute_path|dot_path)
    asset='../outside'
    [ "$MODE" != absolute_path ] || asset="$work/outside"
    [ "$MODE" != dot_path ] || asset='./nullsink-proxy-linux-x64'
    digest="$(sha256sum "$fixture/nullsink-proxy-linux-x64")"; digest="${"${"}digest%% *}"
    printf '%s  %s\n' "$digest" "$asset" >> "$fixture/SHA256SUMS"
    fixture_release_bundle "$fixture"
    ;;
  symlink_asset)
    mv "$fixture/nullsink-proxy-linux-x64" "$work/outside"
    ln -s "$work/outside" "$fixture/nullsink-proxy-linux-x64"
    ;;
  good_subset)
    rm "$fixture/nullsink-ledger-linux-x64" "$fixture/nullsink-payments-linux-x64" \
      "$fixture/deploy-$tag.tar.gz" "$fixture/nullsink-ui-$tag.tar.gz"
    ;;
esac
if [ "$ENTRY" = install ]; then
  if install_binary "$tag"; then result=accepted; else result=refused; fi
  for service in ledger proxy payments; do
    printf '%s_target=%s\n' "$service" "$(readlink "$NULLSINK_BINARY_DIR/current-$service")"
    printf '%s_candidate=%s\n' "$service" "$([ -e "$NULLSINK_BINARY_DIR/nullsink-$service-$tag" ] && echo yes || echo no)"
  done
  printf 'download_present=%s\n' "$([ -d "$(cat "$work/download-dir")" ] && echo yes || echo no)"
else
  set -- nullsink-proxy-linux-x64
  [ "$MODE" != requested_escape ] || set -- ../outside
  [ "$MODE" != no_assets ] || set --
  if [ "$ENTRY" = cli ]; then
    if bash "$VERIFIER" "$tag" "$fixture" "$@"; then result=accepted; else result=refused; fi
  else
    activate_like_caller() {
      verify_release_assets "$tag" "$fixture" "$@" || return 1
      touch "$work/ACTIVATED"
    }
    if activate_like_caller "$@"; then result=accepted; else result=refused; fi
    printf 'activated=%s\n' "$([ -e "$work/ACTIVATED" ] && echo yes || echo no)"
  fi
fi
printf 'result=%s\n' "$result"
`;

function run(entry: "cli" | "wrapper" | "install", mode: string, tag = "v1.24.0", signer = "gitlab") {
  const result = Bun.spawnSync({
    cmd: ["bash", "-c", HARNESS, "release-verification-harness", LIB, VERIFIER, FIXTURE, entry, mode, tag, signer],
    stdout: "pipe", stderr: "pipe", timeout: 10_000,
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  return output;
}

for (const [tag, signer] of [
  ["v1.14.1", "gitlab"], ["v1.14.2", "gitlab"], ["v1.32.0-rc.1", "gitlab"], ["v1.32.0", "gitlab"],
  ["v1.32.1-rc.1", "github"], ["v1.32.1", "github"], ["v1.33.0", "github"], ["v2.0.0", "github"],
] as const) {
  test(`${tag} accepts only the ${signer} identity even for an unversioned binary`, () => {
    expect(run("cli", "good_subset", tag, signer)).toContain("result=accepted");
    const wrong = run("cli", "good_subset", tag, signer === "github" ? "gitlab" : "github");
    expect(wrong).toContain("release signature verification failed");
    expect(wrong).toContain("result=refused");
  });
}

for (const mode of ["wrong_identity", "wrong_issuer", "wrong_workflow", "wrong_release", "mixed_release", "duplicate_entry", "tampered"]) {
  test(`GitHub installation stops before changing any binary on ${mode}`, () => {
    const output = run("install", mode, "v1.32.1", "github");
    expect(output).toContain("result=refused");
    for (const service of ["ledger", "proxy", "payments"]) {
      expect(output).toContain(`${service}_target=${service}-old`);
      expect(output).toContain(`${service}_candidate=no`);
    }
  });
}

for (const entry of ["cli", "wrapper"] as const) {
  test(`${entry} accepts an authenticated matching asset subset without requiring other downloads`, () => {
    const output = run(entry, "good_subset");
    expect(output).toContain("test-only cosign boundary accepted");
    expect(output).toContain("result=accepted");
    if (entry === "wrapper") expect(output).toContain("activated=yes");
  });
}

for (const mode of [
  "unsigned", "bad_bundle", "wrong_identity", "wrong_issuer", "manifest_mutation", "malformed_manifest",
  "wrong_release", "mixed_release", "tampered", "omitted_proxy", "missing_proxy", "missing_manifest", "duplicate_entry",
  "path_escape", "absolute_path", "dot_path", "symlink_asset", "requested_escape", "no_assets",
]) {
  test(`the real verification wrapper refuses ${mode} under if before activation`, () => {
    const output = run("wrapper", mode);
    expect(output).toContain("result=refused");
    expect(output).toContain("activated=no");
  });
}

for (const [tag, signer] of [["v1.32.0", "gitlab"], ["v1.32.1", "github"]] as const) {
  test(`the real binary installer activates all three authenticated assets for ${tag} under if`, () => {
    const output = run("install", "good", tag, signer);
    expect(output).toContain("test-only cosign boundary accepted");
    expect(output).toContain("result=accepted");
    for (const service of ["ledger", "proxy", "payments"]) {
      expect(output).toContain(`${service}_target=nullsink-${service}-${tag}`);
      expect(output).toContain(`${service}_candidate=yes`);
    }
  });
}

test("binary installation failure under if stops before changing live symlinks", () => {
  const output = run("install", "install_failure");
  expect(output).toContain("injected proxy installation failure");
  expect(output).toContain("result=refused");
  expect(output).toContain("download_present=no");
  expect(output).not.toContain("app binaries v1.24.0 activated");
  for (const service of ["ledger", "proxy", "payments"]) {
    expect(output).toContain(`${service}_target=${service}-old`);
  }
  expect(output).toContain("proxy_candidate=no");
  expect(output).toContain("payments_candidate=no");
});

test("binary activation failure under if is reported without activating later services", () => {
  const output = run("install", "link_failure");
  expect(output).toContain("injected proxy activation failure");
  expect(output).toContain("result=refused");
  expect(output).toContain("download_present=no");
  expect(output).not.toContain("app binaries v1.24.0 activated");
  // Activation is one link at a time. Deployment's outer transaction handles rollback; this installer
  // must stop and report failure instead of activating payments and claiming the full release succeeded.
  expect(output).toContain("ledger_target=nullsink-ledger-v1.24.0");
  expect(output).toContain("proxy_target=proxy-old");
  expect(output).toContain("payments_target=payments-old");
});

for (const mode of ["unsigned", "malformed_manifest", "wrong_release", "tampered", "omitted_proxy", "missing_proxy"]) {
  test(`the real binary installer refuses ${mode} under if without changing any binary`, () => {
    const output = run("install", mode);
    expect(output).toContain("result=refused");
    for (const service of ["ledger", "proxy", "payments"]) {
      expect(output).toContain(`${service}_target=${service}-old`);
      expect(output).toContain(`${service}_candidate=no`);
    }
  });
}

test("all release install paths pass expected names through explicit verification failure gates", () => {
  const lib = readFileSync(LIB, "utf8");
  for (const [start, end, assets] of [
    ["install_binary()", "install_nsk()", ["nullsink-ledger-linux-x64", "nullsink-proxy-linux-x64", "nullsink-payments-linux-x64"]],
    ["install_nsk()", "stage_deploy_tree()", ["nsk-linux-x64"]],
    ["stage_deploy_tree()", "activate_deploy_tree()", ["deploy-${tag}.tar.gz"]],
    ["stage_client_ui()", "activate_client_ui()", ["nullsink-ui-${tag}.tar.gz"]],
  ] as const) {
    const body = lib.slice(lib.indexOf(start), lib.indexOf(end));
    const gate = body.match(/verify_release_assets[\s\S]*?\|\|\s*(?:return 1|\{[^}]*return 1;\s*\})/)?.[0] ?? "";
    expect(gate, start).not.toBe("");
    for (const asset of assets) expect(gate, start).toContain(asset);
    expect(body, start).toContain("SHA256SUMS.sigstore.json");
    expect(body, start).not.toContain("verify_sums");
  }
});
