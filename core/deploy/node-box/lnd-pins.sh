# shellcheck shell=bash
# shellcheck disable=SC2034 # Constants are read by the checker, harness and operator tooling.
# Shared receiver release pin for check-pins, local qualification and explicit node-host upgrades.
# Archives verified against ziggie1984's signed manifest before these hashes were recorded.
# App deployment and the Bitcoin Core upgrader do not install or restart LND.
LND_VERSION="0.21.4-beta"
LND_SHA256_LINUX_AMD64="beffe4949a5e46410d90c0e6d020a1b685468440b0004fc4d59740a6291178fb"
LND_SHA256_DARWIN_ARM64="68893592bbd1ecc18eaf4911a2206da3e1fcd1b716f575b087f9270cd3829e03"
LND_SIGNER_FINGERPRINT="5F75437E11695F86D50C11BB1AFF9C4DCED6D666"
