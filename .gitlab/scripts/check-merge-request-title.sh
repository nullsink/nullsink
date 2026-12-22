#!/usr/bin/env bash
# Squash merging makes the MR title the main-branch commit subject, so validate it before merge.
set -euo pipefail

title="${1:-}"
# Only GitLab prefixes draft titles. GitHub tracks draft status separately.
if [[ "${2:-}" != --github ]]; then
  title="${title#Draft: }"
fi
type='(feat|fix|perf|refactor|docs|test|build|ci|deps|chore|style)'
scope='(\([a-z0-9][a-z0-9._/-]*\))?'

if [[ "$title" =~ ^${type}${scope}!?:[[:blank:]]+[^[:space:]] && "$title" != *$'\n'* && "$title" != *$'\r'* ]]; then
  printf 'valid Conventional Commit title: %s\n' "$title"
  exit 0
fi

printf 'invalid merge request title: %s\n' "$title" >&2
printf 'expected: type(scope): description (for example, fix(proxy): reject malformed usage)\n' >&2
exit 1
