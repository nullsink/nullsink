#!/usr/bin/env bash
# Pin the keyless-signing client; the checksum is from Sigstore's v3.1.2 release metadata.
set -euo pipefail

readonly version=3.1.2
readonly sha256=f7622ed3cf22e55e1ae6377c080979ff77a22da9981c11df222a2e444991e7cf

curl -fsSL "https://github.com/sigstore/cosign/releases/download/v${version}/cosign-linux-amd64" -o cosign
printf '%s  %s\n' "$sha256" cosign | sha256sum -c -
install -m755 cosign /usr/local/bin/cosign
