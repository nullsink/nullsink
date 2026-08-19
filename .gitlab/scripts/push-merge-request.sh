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
  git add CHANGELOG.md core/package.json client/package.json core/deploy/setup.sh
fi

if git diff --cached --quiet; then
  echo "no generated changes to push"
  exit 0
fi

git commit -m "$title"
push_url="https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"
git push --force "$push_url" "HEAD:refs/heads/$branch" \
  -o merge_request.create \
  -o "merge_request.target=${CI_DEFAULT_BRANCH}" \
  -o "merge_request.title=$title" \
  -o merge_request.remove_source_branch

# GitLab deliberately does not create a pipeline for a repository push authenticated with CI_JOB_TOKEN.
# Start one explicitly on the just-pushed SHA. The job token keeps this credential short-lived and GitLab
# records the new pipeline as a downstream `pipeline` source, which workflow:rules permits without re-running
# either branch-generating automation job.
curl --fail-with-body --silent --show-error --request POST \
  --header "JOB-TOKEN: $CI_JOB_TOKEN" \
  --form-string "ref=$branch" \
  "$CI_API_V4_URL/projects/$CI_PROJECT_ID/trigger/pipeline"
