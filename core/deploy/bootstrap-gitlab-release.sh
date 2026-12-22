#!/usr/bin/env bash
# One-time bridge for an existing box whose installed v1.14.1 deploy tree still fetches nullsink releases
# only from GitHub. After service isolation is prepared, authenticate the GitLab-aware deploy
# bundle, then run its deploy.sh from the temporary verified tree. The bridge does not bypass deploy.sh's
# prepared-marker preflight or install a deploy tree on a box that fails it.
set -euo pipefail

tag="${1:-}"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
release_base="${RELEASE_BASE_URL:-https://gitlab.com/c99e/nullsink/-/releases}"

fail() {
  echo "bootstrap: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "run as root: sudo bash bootstrap-gitlab-release.sh <vX.Y.Z>"
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] \
  || fail "expected a stable release tag such as v1.15.0"
[ -f /etc/nullsink-service-isolation.prepared ] \
  || fail "service isolation is not prepared; run the installed migrate-service-isolation.sh --prepare first"

[ -f "$script_dir/verify-release.sh" ] && [ ! -L "$script_dir/verify-release.sh" ] \
  || fail "trusted sibling verify-release.sh is required; run this bridge from reviewed verification tooling"
[ "$(bash "$script_dir/verify-release.sh" --source "$tag")" = gitlab ] \
  || fail "this historical bridge only supports GitLab releases"

for command in cosign awk curl sha256sum tar cmp; do
  command -v "$command" >/dev/null || fail "$command is required"
done

umask 077
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
archive="deploy-${tag}.tar.gz"

fetch() {
  curl --fail --location --silent --show-error \
    --proto '=https' --proto-redir '=https' \
    "$release_base/$tag/downloads/$1" -o "$tmp/$1"
}

echo ">>> Fetching the GitLab deploy bridge for $tag"
fetch "$archive"
fetch SHA256SUMS
fetch SHA256SUMS.sigstore.json

bash "$script_dir/verify-release.sh" "$tag" "$tmp" "$archive" \
  || fail "release authentication failed"

mkdir "$tmp/extracted"
tar --no-same-owner -xzf "$tmp/$archive" -C "$tmp/extracted"
for required in deploy.sh lib.sh verify-release.sh; do
  [ -f "$tmp/extracted/deploy/$required" ] && [ ! -L "$tmp/extracted/deploy/$required" ] \
    || fail "$archive is missing deploy/$required"
done
grep -Fq 'https://gitlab.com/c99e/nullsink/-/releases' "$tmp/extracted/deploy/lib.sh" \
  || fail "$archive does not contain the GitLab-aware deploy library"

# Even on a legacy host, adoption can finish while this bridge downloads. Only invoke a child that will
# recheck ownership under the deployment lock; never launch an obsolete writer after that race.
if [ ! -f "$tmp/extracted/deploy/host-config-contract" ] \
  || [ -L "$tmp/extracted/deploy/host-config-contract" ] \
  || ! cmp -s "$tmp/extracted/deploy/host-config-contract" <(printf 'ansible-v1\n'); then
  fail "release lacks the ansible-v1 ownership contract; use a handover-capable release"
fi

# Preserve an operator-supplied public mirror for the verified tree's subsequent artifact downloads.
export RELEASE_BASE_URL="$release_base"
echo ">>> Running the verified GitLab-aware deploy for $tag"
bash "$tmp/extracted/deploy/deploy.sh" "$tag"
