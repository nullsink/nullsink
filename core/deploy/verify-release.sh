#!/usr/bin/env bash
# Verify selected release files using a trusted, already-installed cosign. Run this reviewed/installed
# helper, never a helper fetched alongside the unverified assets it is meant to authenticate.
set -euo pipefail

fail() {
  echo "verify-release: $*" >&2
  exit 1
}

[ "$#" -ge 3 ] || fail "usage: verify-release.sh <vX.Y.Z[-prerelease]> <download-dir> <asset>..."
tag="$1"
download_dir="$2"
shift 2

# SemVer, with a required v prefix. Numeric prerelease identifiers cannot have leading zeroes.
semver='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
[[ "$tag" =~ $semver ]] || fail "invalid release tag: $tag"
version="${tag%%+*}"
if [[ "$version" == *-* ]]; then
  IFS=. read -r -a identifiers <<< "${version#*-}"
  for identifier in "${identifiers[@]}"; do
    [[ ! "$identifier" =~ ^0[0-9]+$ ]] || fail "invalid numeric prerelease identifier: $identifier"
  done
fi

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
  --certificate-identity 'https://gitlab.com/c99e/nullsink//.gitlab-ci.yml@refs/heads/main' \
  --certificate-oidc-issuer 'https://gitlab.com' \
  --bundle "$download_dir/SHA256SUMS.sigstore.json" \
  "$download_dir/SHA256SUMS" \
  || fail "release signature verification failed"

# CI emits exactly: 64 hex characters, two spaces, one safe basename. Reject malformed or duplicate
# records anywhere in the signed manifest, not just selected records. Tag-named deploy AND UI entries
# bind the manifest to this release even when this invocation downloads only unversioned binaries.
selected_sums="$(LC_ALL=C awk \
  -v deploy="deploy-${tag}.tar.gz" -v ui="nullsink-ui-${tag}.tar.gz" -v selected="$*" '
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
