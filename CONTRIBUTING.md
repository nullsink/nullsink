# Contributing to nullsink

nullsink handles money and makes privacy promises. Changes to billing, payment rails,
header scrubbing, logging, or retained data need focused tests and an explicit impact
assessment in the merge request.

Report vulnerabilities privately through [SECURITY.md](SECURITY.md). Discuss large
changes in an issue before implementation.

## Develop

Requires [Bun](https://bun.sh) 1.4.2.

```sh
bun install
bun run typecheck
bun run test
bun run test:e2e
bun run lint
bun run build
```

Use a Conventional Commit merge-request title and squash merge. Match the surrounding
code and keep comments focused on invariants or non-obvious constraints.

## CI and releases

Open a merge request, including a draft, to run CI for a feature branch. Pushing a branch
without an MR does not start CI; a manual pipeline remains available when needed. MRs and
merges to `main` run the full checks. Scheduled maintenance and bot updates keep their own
pipelines.

When ready to release, run the optional `prepare-release` job on the latest successful
non-release `main` pipeline. It creates or refreshes the release MR with the accumulated
changes; it refuses an outdated main commit. Review and merge that MR after its checks pass.
The resulting main pipeline validates, builds, signs, and publishes the release. Waiting
to prepare a release does not block ordinary main pipelines.

Contributions are licensed AGPL-3.0-or-later under the terms in [LICENSE](LICENSE).
