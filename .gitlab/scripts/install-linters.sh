#!/usr/bin/env bash
# Install the exact ShellCheck and Caddy binaries used by the deploy lint gate.
set -euo pipefail

readonly shellcheck_version=0.11.0
readonly shellcheck_sha256=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
readonly caddy_version=2.11.4
readonly caddy_sha512=8220d1f013b6f27510247b2360c9e0ca9f018feebd82515f07635318b34ff9777ccc8fd0b6e6f2486ce3a33fe389fbb7db12d05baa474f4587509fb4f5ebf1c9

readonly bin_dir="${1:-/usr/local/bin}"
readonly cache_dir="${CI_PROJECT_DIR:-$PWD}/.cache/linters"
mkdir -p "$cache_dir"
work_dir="$(mktemp -d "$cache_dir/.install.XXXXXX")"
readonly work_dir
trap 'rm -rf "$work_dir"' EXIT

# A restored cache is untrusted: check its bytes before every extraction.
fetch_archive() {
  local url="$1" name="$2" checksum="$3" checksum_command="$4"
  local archive="$cache_dir/$name"
  if [[ -f "$archive" ]] && printf '%s  %s\n' "$checksum" "$archive" | "$checksum_command" -c - >/dev/null 2>&1; then
    return
  fi

  rm -f "$archive"
  curl -fsSL "$url" -o "$work_dir/$name"
  printf '%s  %s\n' "$checksum" "$work_dir/$name" | "$checksum_command" -c -
  # Only complete, verified downloads become cache entries.
  mv "$work_dir/$name" "$archive"
}

readonly shellcheck_archive="shellcheck-v${shellcheck_version}.linux.x86_64.tar.xz"
fetch_archive "https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/$shellcheck_archive" "$shellcheck_archive" "$shellcheck_sha256" sha256sum
tar -xJf "$cache_dir/$shellcheck_archive" -C "$work_dir"
install -m755 "$work_dir/shellcheck-v${shellcheck_version}/shellcheck" "$bin_dir/shellcheck"

readonly caddy_archive="caddy_${caddy_version}_linux_amd64.tar.gz"
fetch_archive "https://github.com/caddyserver/caddy/releases/download/v${caddy_version}/$caddy_archive" "$caddy_archive" "$caddy_sha512" sha512sum
tar -xzf "$cache_dir/$caddy_archive" -C "$work_dir" caddy
install -m755 "$work_dir/caddy" "$bin_dir/caddy"
