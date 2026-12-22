# Contributing to nullsink

nullsink handles money and makes privacy promises. Changes to billing, payment rails,
header scrubbing, logging, or retained data need focused tests and an explicit impact
assessment in the merge request.

Report vulnerabilities privately through [SECURITY.md](SECURITY.md). Discuss large
changes in an issue before implementation.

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
The GitHub checks run the same suites on Linux for every pull request, including
drafts and title edits, on pushes to `main` and on manual runs. Use a Conventional
Commit title even on drafts. The PR result is **Required checks**.

Use a Conventional Commit merge-request title and squash merge. Match the surrounding
code and keep comments focused on invariants or non-obvious constraints.

The squash title determines the changelog section and release bump. Use
`chore(pricing)` for routine price syncs and `chore(deps)` for version-only updates.
Both appear under **Maintenance** and can trigger a patch release on their own.
Existing `deps` titles work the same way. Other chores do not trigger a release.
Use `fix` for a defect, such as correcting a rate calculation, and `feat` for new functionality.

## Operations

See the [operations guide](core/deploy/README.md) for host setup, application deployment,
component upgrades, backups, recovery and configuration ownership. The
[Ansible entry point](infra/ansible/README.md) covers conventional edge configuration and its render checks.

## GitLab CI and releases

Open a merge request, including a draft, to run CI for a feature branch. Pushing a branch
without an MR does not start CI; a manual pipeline remains available when needed. Ordinary
MRs always run workspace tests, typechecks, and builds. Browser E2E runs when site files,
shared core source, dependencies, or CI configuration change. Deploy lint runs when infrastructure,
deploy files, its scripts, dependencies, or CI configuration change. Infrastructure render/parsing checks run
on infrastructure, deploy or CI changes. CI changes select all checks.
Every merge to `main` still runs all checks, including release merges. A manual pipeline
with `schedule_task=none` also runs all checks regardless of changed paths.

After a successful non-release `main` pipeline, `prepare-release` automatically creates or
refreshes one release MR with accumulated changes. It refuses an outdated main commit and
serializes release preparation. Review and merge the release MR when ready to publish.

New release MRs and job-token refresh pipelines run a strict `release-metadata` check instead
of repeating application CI. It regenerates the release from current main and compares all
three generated files exactly (using the bot commit's date for the new changelog heading).
It verifies a single commit, its versioned subject, file modes, and the absence of any other
changes. It executes the generator from main, not from the release branch. Stale releases
must be refreshed; non-generated edits belong in an ordinary feature MR with application
CI. The release's main pipeline still validates, builds, signs, and publishes normally.

Published signatures cover one checksum manifest for the application binaries, website and operating
bundles. Keep the signer policy and verifier in `core/deploy/verify-release.sh`; CI and operators share
`core/deploy/install-cosign.sh` for the pinned verification client. Changes to release files must update
both the checksum command and publisher asset list. The verifier itself remains in the reviewed source
and signed deploy bundle; it does not need a separate published asset. Publication retries compare all
existing package files with the candidate before uploading missing files. Reuse the exact original files,
including the signature bundle; rebuilt or re-signed conflicts fail without overwriting retained files.
Resolve partial-publication conflicts deliberately before retrying rather than replacing immutable assets.
Installation checks exact required entries, not
merely whichever downloaded files happen to appear in a manifest. See the
[release verification procedure](core/deploy/README.md#release-verification).

Price-sync schedules skip setup when data is unchanged. Changed data gets focused pricing,
catalog, and models-endpoint checks before pushing; its bot MR runs normal application CI.
The deliberate `FUND_MOCK=1` production-build exclusion check remains in site tests.

Project setting: enable **Pipelines must succeed** so a failed required check blocks merging.
CI configuration alone does not enable this GitLab project setting.

Contributions are licensed AGPL-3.0-or-later under the terms in [LICENSE](LICENSE).
