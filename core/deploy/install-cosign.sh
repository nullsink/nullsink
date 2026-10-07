#!/usr/bin/env bash
# Install the pinned verifier from a trusted checkout/deploy bundle. Used by operators and release CI.
# The pin is from Sigstore's official v3.1.2 release metadata; verification never bootstraps itself.
set -euo pipefail

[ "$(uname -sm)" = 'Linux x86_64' ] || {
  echo 'cosign installer: this pin supports Linux x86_64 only' >&2
  exit 1
}
[ "$#" -le 1 ] || { echo 'usage: install-cosign.sh [bin-directory]' >&2; exit 1; }
readonly version=3.1.2
readonly sha256=f7622ed3cf22e55e1ae6377c080979ff77a22da9981c11df222a2e444991e7cf
destination="${1:-/usr/local/bin}"
umask 077
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

curl --fail --location --silent --show-error --connect-timeout 10 --max-time 180 \
  --proto '=https' --proto-redir '=https' \
  "https://github.com/sigstore/cosign/releases/download/v${version}/cosign-linux-amd64" \
  -o "$tmp/cosign"
printf '%s  %s\n' "$sha256" "$tmp/cosign" | sha256sum -c -
install -d -m755 "$destination"
install -m755 "$tmp/cosign" "$destination/cosign"
