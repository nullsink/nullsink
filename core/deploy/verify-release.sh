#!/usr/bin/env bash
# Verify selected release files using a trusted, already-installed cosign. Run this reviewed/installed
# helper, never a helper fetched alongside the unverified assets it is meant to authenticate.
set -euo pipefail
export LC_ALL=C

fail() {
  echo "verify-release: $*" >&2
  exit 1
}

# App and edge downloaders consult this same policy before fetching. A mirror cannot select a signer.
if [ "$#" -eq 2 ] && [ "$1" = --source ]; then
  tag="$2"
else
  [ "$#" -ge 3 ] || fail "usage: verify-release.sh --source <tag> | <tag> <download-dir> <asset>..."
  tag="$1"
fi

# Release tags use a v prefix and no build metadata. Bound each decimal before shell arithmetic.
number='(0|[1-9][0-9]{0,8})'
semver="^v$number\\.$number\\.$number"'(-[0-9A-Za-z][0-9A-Za-z-]*(\.[0-9A-Za-z-]+)*)?$'
[[ "$tag" =~ $semver ]] || fail "invalid release tag: $tag"
major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
if [[ "$tag" == *-* ]]; then
  IFS=. read -r -a identifiers <<< "${tag#*-}"
  for identifier in "${identifiers[@]}"; do
    [[ ! "$identifier" =~ ^0[0-9]+$ ]] || fail "invalid numeric prerelease identifier: $identifier"
  done
fi

case "$tag" in
  # The four original GitHub tags keep their download fallback only, never a new signing identity.
  v1.14.0|v1.14.0-rc.1|v1.14.0-rc.2|v1.14.1) origin=github-fallback ;;
  v1.14.2|v1.14.3|v1.14.4|v1.14.5|v1.14.6|v1.14.7) origin=gitlab ;;
  *)
    if (( major > 1 || (major == 1 && (minor > 32 || (minor == 32 && patch > 0))) )); then
      origin=github
    elif (( major == 1 && minor >= 15 )); then
      origin=gitlab
    else
      fail "unsupported release tag: $tag"
    fi
    ;;
esac
if [ "$#" -eq 2 ]; then
  printf '%s\n' "$origin"
  exit 0
fi

if [ "$origin" = github ]; then
  identity='https://github.com/nullsink/nullsink/.github/workflows/release.yml@refs/heads/main'
  issuer='https://token.actions.githubusercontent.com'
else
  identity='https://gitlab.com/c99e/nullsink//.gitlab-ci.yml@refs/heads/main'
  issuer='https://gitlab.com'
fi
download_dir="$2"
shift 2
download_dir="$(cd -- "$download_dir" && pwd -P)" || fail "download directory is unavailable"
for tool in cosign awk sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required; provision trusted verification tools first"
done
for file in SHA256SUMS SHA256SUMS.sigstore.json "$@"; do
  [[ "$file" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || fail "unsafe asset name: $file"
  [ -f "$download_dir/$file" ] && [ ! -L "$download_dir/$file" ] \
    || fail "missing regular file: $file"
done

cosign verify-blob \
  --timeout 90s \
  --certificate-identity "$identity" \
  --certificate-oidc-issuer "$issuer" \
  --bundle "$download_dir/SHA256SUMS.sigstore.json" \
  "$download_dir/SHA256SUMS" \
  || fail "release signature verification failed"

# CI emits exactly: 64 hex characters, two spaces, one safe basename. Reject malformed or duplicate
# records anywhere in the signed manifest, not just selected records. Tag-named deploy AND UI entries
# bind the manifest to this release even when this invocation downloads only unversioned binaries.
selected_sums="$(awk \
  -v deploy="deploy-${tag}.tar.gz" -v ui="nullsink-ui-${tag}.tar.gz" \
  -v node="nullsink-node-box-${tag}.tar.gz" -v selected="$*" '
  BEGIN {
    count = split(selected, requested, " ")
    for (i = 1; i <= count; i++) {
      if (wanted[requested[i]]++) exit 1
    }
  }
  {
    hash = substr($0, 1, 64)
    name = substr($0, 67)
    if (length(hash) != 64 || hash ~ /[^0-9a-fA-F]/ || substr($0, 65, 2) != "  " ||
        name !~ /^[A-Za-z0-9][A-Za-z0-9._+-]*$/ || seen[name]++) exit 1
    if (name ~ /^(deploy|nullsink-ui|nullsink-node-box)-v.*\.tar\.gz$/ &&
        name != deploy && name != ui && name != node) exit 1
    if (wanted[name]) print $0
  }
  END {
    if (!seen[deploy] || !seen[ui]) exit 1
    for (name in wanted) if (!seen[name]) exit 1
  }
' "$download_dir/SHA256SUMS")" \
  || fail "invalid SHA256SUMS, duplicate entry, or missing signed release/asset entry"

# No --ignore-missing: every explicitly requested file must match. Run in the download directory so
# only validated basenames reach sha256sum; an if/|| caller cannot suppress this subprocess's exit gate.
(cd -- "$download_dir" && printf '%s\n' "$selected_sums" | sha256sum --check --strict -) \
  || fail "release checksum verification failed"
