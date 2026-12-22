#!/usr/bin/env bash
# Compare the external versions pinned in the app/node deployment bundles against upstream and report any
# that are behind. READ-ONLY, notify-only — never bumps anything. Run locally, or in CI (a non-zero scheduled
# job is the notification). Uses the public GitHub release API for these upstream projects; unauthenticated
# works with rate limits, and GH_TOKEN can be supplied locally if needed.
# Exit 0 = all current, 1 = behind, 2 = a comparison could not be completed.
# Human status lines go to stderr; stdout carries ONLY the markdown report when a check fails.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v curl >/dev/null 2>&1; then
  echo "ERROR  curl is required to check upstream releases" >&2
  exit 2
fi

# App pins and the standalone node-box pin live with their respective host-role installers.
pin() { grep -oE "$1=\"[^\"]+\"" "$2" | head -1 | cut -d'"' -f2; }
btc_pinned="$(pin BITCOIN_VERSION deploy/node-box/lib.sh)"
lnd_pinned="$(pin LND_VERSION deploy/node-box/lnd-pins.sh)"
xmr_pinned="$(pin MONERO_VERSION deploy/lib.sh)"
tf_pinned="$(pin TINFOIL_PROXY_VERSION deploy/lib.sh)"   # Tinfoil verifying proxy keeps its leading v

gh_get() {  # GET a URL, adding the auth header only when GH_TOKEN is set; unauth works too (rate-limited)
  if [ -n "${GH_TOKEN:-}" ]; then
    curl -fsSL --connect-timeout 10 --max-time 30 -H "authorization: Bearer $GH_TOKEN" "$1"
  else
    curl -fsSL --connect-timeout 10 --max-time 30 "$1"
  fi
}
latest() {  # $1=owner/repo $2=tag prefix to strip — prints the latest release version
  gh_get "https://api.github.com/repos/$1/releases/latest" \
    | grep -oE '"tag_name"[ ]*:[ ]*"[^"]+"' | head -1 | cut -d'"' -f4 | sed "s/^$2//"
}

behind=0
failed=0
report=""
check() {  # $1=name $2=pinned $3=owner/repo $4=tag-prefix
  local up
  if ! up="$(latest "$3" "$4")" || [ -z "$up" ]; then
    echo "ERROR  $1: could not read upstream latest" >&2
    report="${report}- **$1** — could not read upstream latest; pinned \`$2\` was not checked"$'\n'
    failed=1
  elif [ "$2" != "$up" ]; then
    echo "BEHIND $1: pinned $2, latest $up" >&2
    report="${report}- **$1** — pinned \`$2\`, latest \`$up\`"$'\n'
    behind=1
  else
    echo "ok     $1: $2" >&2
  fi
}
check "Bitcoin Core" "$btc_pinned" bitcoin/bitcoin v
check "LND" "$lnd_pinned" lightningnetwork/lnd v
check "Monero CLI" "$xmr_pinned" monero-project/monero v
check "tinfoil-proxy" "$tf_pinned" tinfoilsh/tinfoil-proxy ""   # empty prefix: keep the v on both sides

if [ -n "$report" ]; then
  printf '%s' "$report"          # stdout: the markdown report printed in the failed scheduled job
fi
if [ "$failed" -eq 1 ]; then exit 2; fi
if [ "$behind" -eq 1 ]; then exit 1; fi
echo "all pins current" >&2
