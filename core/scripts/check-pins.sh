#!/usr/bin/env bash
# Compare the pinned external versions in deploy/lib.sh against upstream's latest release and report any
# that are behind. READ-ONLY, notify-only — never bumps anything. Run locally, or in CI (a non-zero scheduled
# job is the notification). Uses the public GitHub release API for these upstream projects; unauthenticated
# works with rate limits, and GH_TOKEN can be supplied locally if needed. Exit 0 = current, 1 = behind.
# Human status lines go to stderr; stdout carries ONLY the markdown report when behind.
set -euo pipefail
cd "$(dirname "$0")/.."

# App pins and the standalone node-box pin live with their respective host-role installers.
pin() { grep -oE "$1=\"[^\"]+\"" "$2" | head -1 | cut -d'"' -f2; }
btc_pinned="$(pin BITCOIN_VERSION deploy/node-box/lib.sh)"
xmr_pinned="$(pin MONERO_VERSION deploy/lib.sh)"
tf_pinned="$(pin TINFOIL_PROXY_VERSION deploy/lib.sh)"   # Tinfoil verifying proxy keeps its leading v

gh_get() {  # GET a URL, adding the auth header only when GH_TOKEN is set; unauth works too (rate-limited)
  if [ -n "${GH_TOKEN:-}" ]; then
    curl -fsSL -H "authorization: Bearer $GH_TOKEN" "$1"
  else
    curl -fsSL "$1"
  fi
}
latest() {  # $1=owner/repo $2=tag prefix to strip — prints the latest release version
  gh_get "https://api.github.com/repos/$1/releases/latest" \
    | grep -oE '"tag_name"[ ]*:[ ]*"[^"]+"' | head -1 | cut -d'"' -f4 | sed "s/^$2//"
}

behind=0
report=""
check() {  # $1=name $2=pinned $3=owner/repo $4=tag-prefix
  local up; up="$(latest "$3" "$4" || true)"
  if [ -z "$up" ]; then
    echo "??     $1: could not read upstream latest (skipped)" >&2
  elif [ "$2" != "$up" ]; then
    echo "BEHIND $1: pinned $2, latest $up" >&2
    report="${report}- **$1** — pinned \`$2\`, latest \`$up\`"$'\n'
    behind=1
  else
    echo "ok     $1: $2" >&2
  fi
}
check "Bitcoin Core" "$btc_pinned" bitcoin/bitcoin v
check "Monero CLI" "$xmr_pinned" monero-project/monero v
check "tinfoil-proxy" "$tf_pinned" tinfoilsh/tinfoil-proxy ""   # empty prefix: keep the v on both sides

if [ "$behind" -eq 1 ]; then
  printf '%s' "$report"          # stdout: the markdown report printed in the failed scheduled job
  exit 1
fi
echo "all pins current" >&2
