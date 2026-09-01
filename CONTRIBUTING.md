# Contributing to nullsink

nullsink handles money and makes privacy promises. Changes to billing, payment rails,
header scrubbing, logging, or retained data need focused tests and an explicit impact
assessment in the merge request.

Report vulnerabilities privately through [SECURITY.md](SECURITY.md). Discuss large
changes in an issue before implementation.

## Develop

Requires [Bun](https://bun.sh) 1.3.14.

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

Contributions are licensed AGPL-3.0-or-later under the terms in [LICENSE](LICENSE).
