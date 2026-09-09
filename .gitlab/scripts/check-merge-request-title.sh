#!/usr/bin/env bash
# Squash merging makes the MR title the main-branch commit subject, so validate it before merge.
set -euo pipefail

title="${1:-}"
# GitLab prefixes draft MRs; validate the subject they will have when marked ready.
title="${title#Draft: }"
type='(feat|fix|perf|refactor|docs|test|build|ci|deps|chore|style)'
scope='(\([a-z0-9][a-z0-9._/-]*\))?'

if [[ "$title" =~ ^${type}${scope}!?:[[:space:]].+ ]]; then
  printf 'valid Conventional Commit title: %s\n' "$title"
  exit 0
fi

printf 'invalid merge request title: %s\n' "$title" >&2
printf 'expected: type(scope): description (for example, fix(proxy): reject malformed usage)\n' >&2
exit 1
