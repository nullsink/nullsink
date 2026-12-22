#!/usr/bin/env bash
# Test-only substitute for the external Cosign boundary. This is NOT a cryptographic signature fixture:
# it checks exact signer policy and binds fixture manifest bytes so mutations cannot silently pass.
fixture_cosign() {
  mkdir -p "$1"
  cat > "$1/cosign" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[ "${1:-}" = verify-blob ] || exit 80
shift
identity='' issuer='' bundle='' blob='' verify_timeout=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --timeout) [ -z "$verify_timeout" ] || exit 80; verify_timeout="$2"; shift 2 ;;
    --certificate-identity) [ -z "$identity" ] || exit 80; identity="$2"; shift 2 ;;
    --certificate-oidc-issuer) [ -z "$issuer" ] || exit 80; issuer="$2"; shift 2 ;;
    --bundle) [ -z "$bundle" ] || exit 80; bundle="$2"; shift 2 ;;
    -*) exit 80 ;;
    *) [ -z "$blob" ] || exit 80; blob="$1"; shift ;;
  esac
done
[ "$verify_timeout" = 90s ] || exit 80
[ -f "$bundle" ] && [ -f "$blob" ] || exit 83
digest="$(sha256sum "$blob")"; digest="${digest%% *}"
cmp -s "$bundle" <(printf '{"testOnlyDigest":"%s","identity":"%s","issuer":"%s"}\n' "$digest" "$identity" "$issuer") || exit 84
printf 'test-only cosign boundary accepted\n' >&2
STUB
  chmod +x "$1/cosign"
  export PATH="$1:$PATH"
}

fixture_release_bundle() {
  local digest identity issuer
  case "${FIXTURE_SIGNER:-gitlab}" in
    gitlab)
      identity='https://gitlab.com/c99e/nullsink//.gitlab-ci.yml@refs/heads/main'
      issuer='https://gitlab.com'
      ;;
    github)
      identity='https://github.com/nullsink/nullsink/.github/workflows/release.yml@refs/heads/main'
      issuer='https://token.actions.githubusercontent.com'
      ;;
    *) return 1 ;;
  esac
  digest="$(sha256sum "$1/SHA256SUMS")"; digest="${digest%% *}"
  printf '{"testOnlyDigest":"%s","identity":"%s","issuer":"%s"}\n' "$digest" "$identity" "$issuer" \
    > "$1/SHA256SUMS.sigstore.json"
}

fixture_release_manifest() {
  local directory="$1" tag="$2" asset
  shift 2
  # These two signed names bind the release. A caller may download only a selected subset of assets.
  for asset in "deploy-$tag.tar.gz" "nullsink-ui-$tag.tar.gz"; do
    [ -f "$directory/$asset" ] || printf 'unselected release binding %s\n' "$asset" > "$directory/$asset"
  done
  (
    cd "$directory" || exit 1
    sha256sum "deploy-$tag.tar.gz" "nullsink-ui-$tag.tar.gz" > SHA256SUMS
    for asset in "$@"; do
      case "$asset" in "deploy-$tag.tar.gz"|"nullsink-ui-$tag.tar.gz") continue ;; esac
      sha256sum "$asset" >> SHA256SUMS
    done
  ) || return 1
  fixture_release_bundle "$directory"
}
