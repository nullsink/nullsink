# Contributing to nullsink

Development happens on [GitHub](https://github.com/nullsink/nullsink). Discuss large
changes in a [GitHub issue](https://github.com/nullsink/nullsink/issues) before
implementation. [Report vulnerabilities privately](SECURITY.md).

## Get the source

For a fresh checkout, run

```sh
git clone https://github.com/nullsink/nullsink.git
cd nullsink
git switch -c my-change
```

To keep an existing GitLab checkout, inspect `git status` and `git remote -v` first.
Save any local work before switching branches. If the GitHub repository already has a
remote, use its name below and skip the first command. Otherwise choose an unused
name so your existing remotes and tracking branches stay intact.

```sh
git remote add github https://github.com/nullsink/nullsink.git
git fetch github
git switch --no-track -c my-change github/main
```

Push the feature branch to your fork or, if you have write access, to the GitHub
remote. For the second example, use `git push -u github my-change` with write access.
Open a pull request against `nullsink/nullsink:main`.

## Develop

Use [Bun](https://bun.sh) 1.4.4. For the full suite, put Node.js 22.12 or newer,
Go 1.27.5, Python 3.14, ShellCheck 0.11.0, Caddy 2.11.4, Git, OpenSSH, SQLite
and GNU tar on your path. In a Python virtual environment, prepare the local tools once.

```sh
bun install --frozen-lockfile
bun run --cwd site playwright install --only-shell chromium
python3 -m pip install -r infra/ansible/requirements.txt
```

Run **`bun run check`** from the repository root. To repeat one suite, append
`app` (types, tests and builds), `browser` (Chromium against a local preview),
`go` (client fixtures) or `ops` (lint, infrastructure and web release fixtures).

## Pull requests

Use a Conventional Commit title even for drafts. Explain the impact and include
focused tests for changes to billing, payment rails, header scrubbing, logging or
retained data. Match the surrounding code and keep comments focused on invariants
or non-obvious constraints.

GitHub Actions runs all four suites on pull requests, including drafts, updates,
title edits and marking a draft ready for review. Keep your branch up to date with
`main`. **Required checks** must pass on the current revision before merging.
Squash merge with the validated pull request title as the commit subject.
Pushes to `main` and manual runs use **Validation summary**.

The squash title determines the changelog section and release bump. Use `fix`
for a defect and `feat` for new functionality. Use `chore(pricing)` for routine
price syncs and `chore(deps)` for version-only updates. Both appear under
**Maintenance** and can trigger a patch release on their own. Existing `deps`
titles work the same way. Other chores do not trigger a release.

## GitLab archive

The [public GitLab archive](https://gitlab.com/c99e/nullsink) preserves earlier
discussions, releases and signature bundles. Use GitHub for new work. Link back
to the original discussion when continuing an earlier proposal.

The two merge requests below informed fixes in
[v1.32.2](https://github.com/nullsink/nullsink/releases/tag/v1.32.2).

- [GitLab !126](https://gitlab.com/c99e/nullsink/-/merge_requests/126) led to
  [PR #194](https://github.com/nullsink/nullsink/pull/194), which isolated Monero
  Tor retries across checks and kept the existing timeout.
- [GitLab !149](https://gitlab.com/c99e/nullsink/-/merge_requests/149) led to
  [PR #193](https://github.com/nullsink/nullsink/pull/193), which improved privacy
  on existing funding routes. API versioning remains deferred.
- [GitLab issue 1](https://gitlab.com/c99e/nullsink/-/work_items/1) records the
  sealed Tinfoil pilot. [Issue #197](https://github.com/nullsink/nullsink/issues/197)
  tracks the remaining work before customer access.

## Operations

See the [operations guide](core/deploy/README.md) for host setup, application deployment,
component upgrades, backups, recovery and configuration ownership. The
[Ansible entry point](infra/ansible/README.md) covers conventional edge configuration and its render checks.

## Releases and maintenance

We resumed publishing on [GitHub Releases](https://github.com/nullsink/nullsink/releases)
with [v1.32.1](https://github.com/nullsink/nullsink/releases/tag/v1.32.1).
Download older releases from their original host.
[v1.32.0](https://gitlab.com/c99e/nullsink/-/releases/v1.32.0) is the last
[GitLab release](https://gitlab.com/c99e/nullsink/-/releases).
Follow the [verification procedure](core/deploy/README.md#release-verification)
before extracting anything. Keep the original files and signature bundles together.

### Prepare a release for review

When a release is approved for preparation, start in a clean, full clone of current
GitHub `main` with all tags. Run these commands at the repository root.

```sh
git switch -c codex/release-main
bun .gitlab/scripts/prepare-release.ts
git diff
```

An empty result means there is nothing to release. Otherwise use the printed
version in place of `X.Y.Z`. Review the new changelog section, package version and
setup default. For the PR description, run `bun .gitlab/scripts/release-notes.ts X.Y.Z`.

Commit exactly `CHANGELOG.md`, `core/package.json` and `core/deploy/setup.sh` together
on the same UTC day. Use `chore(main): release vX.Y.Z` for both the commit subject
and the draft PR title. Open it from this repository’s `codex/release-main` to `main`.
The app suite regenerates the three files from current main and checks the single
PR commit. If main advances, regenerate from the new base. All suites still test
the merge result. This process does not tag, sign, publish or deploy anything.

### Manual release workflow

The [Release workflow](.github/workflows/release.yml) runs only on manual dispatch.
Deployment is a separate step. Use public-safe release files and notes. Readers
can download Actions artifacts and Sigstore signing creates a public record.

Before dispatch, verify that both GitHub environments require individual reviewers,
allow only `main`, disable administrator bypass and contain no secrets. Use
`release-sign` for signing and a separate `release-publish` for publication.
Only the signing job can request an OIDC token. Only the publication job can write
repository contents. Missing approvals stop the workflow.

1. **Rehearse.** On green protected `main`, select **Release → Run workflow**.
   Choose `rehearsal`, enter the full approved main SHA and leave the PR field empty.
   Review the run, SHA and candidate before approving `release-sign`. The build uses
   the next generated version with a suffix containing the SHA and run ID. A new
   rehearsal needs a new dispatch. No tag or GitHub release is created.
2. **Verify independently.** Download the signed artifact by ID from that run.
   From the [independently reviewed checkout](core/deploy/README.md#release-verification),
   verify all seven payloads below. Use the candidate tag and the directory containing
   the extracted artifact. Retain the exact bytes and bundle for staging and recovery.
   The GitLab bootstrap stays historical.

   ```sh
   bash core/deploy/verify-release.sh "$TAG" "$DIR" \
     nullsink-proxy-linux-x64 nullsink-ledger-linux-x64 nullsink-payments-linux-x64 \
     nsk-linux-x64 "deploy-$TAG.tar.gz" "nullsink-node-box-$TAG.tar.gz" "nullsink-ui-$TAG.tar.gz"
   ```

3. **Publish only after separate approval.** Following review and squash merge of the
   generated release PR, wait for the main push checks. Dispatch `publish` on `main`
   with that exact SHA and PR number. The version tag must still be absent. The build
   compares both trees and regenerates the original PR metadata. Approve signing,
   then repeat independent verification on the new signed artifact.
4. **Authorize the tag separately.** While `release-publish` waits, have the operator
   create the exact lightweight tag at that SHA under separately approved controls.
   Restore the tag freeze and verify zero bypasses with an administrator account.
   The workflow checks the tag target and active freeze. GitHub can hide bypasses
   from the job token. Check the SHA, tag and artifact ID before approving publication.
   The workflow checks every draft asset digest before making the release public.

If publication is interrupted, inspect the remote state first. Reapprove only the
failed publish job in the same run with its original signed artifact (retained for
30 days). Include exactly `retry N` in the environment review comment, replacing
`N` with the new attempt number. This binds the approval to the retry.
Matching files stay in place. Stop on drift, an incomplete asset, missing
artifact or ambiguous state. Never replace files or rebuild to complete a draft.

### Manual maintenance

The four-hour price check and Monday 06:00 UTC pin check are paused.
To check pins manually, run `(cd core && bash scripts/check-pins.sh)`. For a price
refresh, use a clean checkout with dependencies installed. The following commands
rewrite the price and model data locally. Review the diff and submit any changes
by pull request.

```sh
(cd core && bun run cli/sync-prices.ts)
(cd site && bun run sync:models)
git diff -- core/src/cost/prices.json site/src/data/models.json
```

Contributions are licensed AGPL-3.0-or-later under the terms in [LICENSE](LICENSE).
