#!/usr/bin/env bash
# Refuse an outdated manual pipeline before preparation and again before pushing release/main.
set -euo pipefail

: "${CI_COMMIT_SHA:?CI_COMMIT_SHA is required}"
: "${CI_COMMIT_BRANCH:?CI_COMMIT_BRANCH is required}"
: "${CI_DEFAULT_BRANCH:?CI_DEFAULT_BRANCH is required}"

if [[ "$CI_COMMIT_BRANCH" != "$CI_DEFAULT_BRANCH" ]]; then
  echo "release preparation requires a default-branch pipeline" >&2
  exit 1
fi
if [[ ! "$CI_COMMIT_SHA" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
  ! git check-ref-format "refs/heads/$CI_DEFAULT_BRANCH" >/dev/null 2>&1; then
  echo "release preparation has invalid commit or default-branch context" >&2
  exit 1
fi

if ! checkout_sha="$(git rev-parse --verify HEAD 2>/dev/null)" || [[ "$checkout_sha" != "$CI_COMMIT_SHA" ]]; then
  echo "release preparation checkout does not match its pipeline commit" >&2
  exit 1
fi

# origin already carries the runner's read authentication. Hide Git's diagnostics because a failed
# transport can include a credential-bearing URL; do not fetch or change local/remote refs here.
if ! remote="$(GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code --refs origin "refs/heads/$CI_DEFAULT_BRANCH" 2>/dev/null)"; then
  echo "could not verify the current remote default branch; retry from its latest successful pipeline" >&2
  exit 1
fi
expected="${CI_COMMIT_SHA}"$'\t'"refs/heads/${CI_DEFAULT_BRANCH}"
if [[ "$remote" != "$expected" ]]; then
  echo "default branch has changed; prepare the release from its latest successful pipeline" >&2
  exit 1
fi
