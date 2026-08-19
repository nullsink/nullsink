#!/usr/bin/env bash
# Install the exact ShellCheck and Caddy binaries used by the deploy lint gate.
set -euo pipefail

readonly shellcheck_version=0.11.0
readonly shellcheck_sha256=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
readonly caddy_version=2.11.4
readonly caddy_sha512=8220d1f013b6f27510247b2360c9e0ca9f018feebd82515f07635318b34ff9777ccc8fd0b6e6f2486ce3a33fe389fbb7db12d05baa474f4587509fb4f5ebf1c9

curl -fsSL "https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/shellcheck-v${shellcheck_version}.linux.x86_64.tar.xz" -o shellcheck.tar.xz
printf '%s  %s\n' "$shellcheck_sha256" shellcheck.tar.xz | sha256sum -c -
tar -xJf shellcheck.tar.xz
install -m755 "shellcheck-v${shellcheck_version}/shellcheck" /usr/local/bin/shellcheck

curl -fsSL "https://github.com/caddyserver/caddy/releases/download/v${caddy_version}/caddy_${caddy_version}_linux_amd64.tar.gz" -o caddy.tar.gz
printf '%s  %s\n' "$caddy_sha512" caddy.tar.gz | sha512sum -c -
tar -xzf caddy.tar.gz caddy
install -m755 caddy /usr/local/bin/caddy
