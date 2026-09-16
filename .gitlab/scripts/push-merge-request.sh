#!/usr/bin/env bash
# Commit selected generated files (or every tracked change) and create/refresh a GitLab merge-request branch.
# Requires Settings > CI/CD > Job token permissions > Allow Git push requests to this project.
set -euo pipefail

branch="${1:?branch required}"
title="${2:?merge request title required}"
shift 2

: "${CI_JOB_TOKEN:?CI_JOB_TOKEN is required}"
: "${CI_SERVER_HOST:?CI_SERVER_HOST is required}"
: "${CI_PROJECT_PATH:?CI_PROJECT_PATH is required}"
: "${CI_DEFAULT_BRANCH:?CI_DEFAULT_BRANCH is required}"
: "${CI_API_V4_URL:?CI_API_V4_URL is required}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is required}"

git config user.name "nullsink release bot"
git config user.email "release-bot@nullsink.is"
git switch -C "$branch"
if (( $# )); then
  git add -- "$@"
else
  git add CHANGELOG.md core/package.json core/deploy/setup.sh
fi

if git diff --cached --quiet; then
  echo "no generated changes to push"
  exit 0
fi

git commit -m "$title"
push_url="https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"

# Creating a new MR starts merge-request CI, but force-refreshing an existing job-token branch does not.
# Remember whether this is an update so we can start exactly one current-SHA downstream pipeline afterward.
branch_existed=false
ls_remote_status=0
git ls-remote --exit-code "$push_url" "refs/heads/$branch" >/dev/null 2>&1 || ls_remote_status=$?
case "$ls_remote_status" in
  0) branch_existed=true ;;
  2) ;;
  *) echo "failed to check whether remote branch $branch exists" >&2; exit "$ls_remote_status" ;;
esac

push_options=(
  -o merge_request.create
  -o "merge_request.target=${CI_DEFAULT_BRANCH}"
  -o "merge_request.title=$title"
  -o merge_request.remove_source_branch
)
if [[ -n "${MR_DESCRIPTION:-}" ]]; then
  # Git forbids literal line feeds in push options; GitLab decodes escaped \n in descriptions.
  description="${MR_DESCRIPTION//$'\n'/\\n}"
  push_options+=(-o "merge_request.description=$description")
fi

git push --force "$push_url" "HEAD:refs/heads/$branch" "${push_options[@]}"

if [[ "$branch_existed" == true ]]; then
  # The trigger endpoint requires the job token as its `token` form field. This remains short-lived and
  # creates a downstream `pipeline` source; no personal access token or persistent trigger token is stored.
  curl --fail-with-body --silent --show-error --request POST \
    --form-string "token=$CI_JOB_TOKEN" \
    --form-string "ref=$branch" \
    "$CI_API_V4_URL/projects/$CI_PROJECT_ID/trigger/pipeline"
fi
