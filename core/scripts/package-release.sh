#!/usr/bin/env bash
# Only in the release runner's disposable checkout. No signing or release credentials.
set -euo pipefail
umask 022
: "${TAG:?missing release tag}"
[[ "$(bash core/deploy/verify-release.sh --source "$TAG")" == github ]]
[[ "v$(bun -p "require('./core/package.json').version")" == "$TAG" ]]
grep -Fxq "RELEASE_TAG=\"\${RELEASE_TAG:-$TAG}\"" core/deploy/setup.sh
printf 'export const BUILD_VERSION = "%s";\n' "$TAG" > core/src/version.ts
bun --filter './core' build
bun run build:nsk
bun --filter './site' build
grep -Fq "$TAG" site/dist/index.html

mkdir release-assets
mv core/nullsink-proxy-linux-x64 core/nullsink-ledger-linux-x64 core/nullsink-payments-linux-x64 core/nsk-linux-x64 release-assets/
tar --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' --exclude='deploy/node-box' --exclude='deploy/bootstrap-gitlab-release.sh' \
  -czf "release-assets/deploy-${TAG}.tar.gz" -C core deploy
tar --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' -czf "release-assets/nullsink-node-box-${TAG}.tar.gz" -C core/deploy node-box
tar --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' -czf "release-assets/nullsink-ui-${TAG}.tar.gz" -C site dist
cd release-assets
sha256sum nullsink-proxy-linux-x64 nullsink-ledger-linux-x64 nullsink-payments-linux-x64 nsk-linux-x64 \
  "deploy-${TAG}.tar.gz" "nullsink-node-box-${TAG}.tar.gz" "nullsink-ui-${TAG}.tar.gz" > SHA256SUMS
