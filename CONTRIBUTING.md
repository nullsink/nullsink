# Contributing to nullsink

Thanks for your interest. nullsink is a privacy-focused, money-handling system, so contributions are held to a
high bar for correctness — especially anything touching the billing/ledger path or the privacy guarantees.

## Ground rules

- **Money and privacy are load-bearing.** Changes to metering, holds/refunds, the ledger, the payment rails,
  header scrubbing, or logging get extra scrutiny. If a change could affect billing correctness or what the
  service can see/retain, say so explicitly in the merge request and add a test.
- **Discuss large changes first.** Open an issue before a big refactor or a new feature so we can agree on the
  shape before you spend the effort.
- **Security issues do not go in public issues/PRs.** Report them privately — see [SECURITY.md](SECURITY.md).

## Development setup

Requires [Bun](https://bun.sh) 1.3.14 (pinned — it matches the box runtime and CI).

```sh
bun install        # one hoisted node_modules + one root bun.lock for both packages
bun run dev        # run workspace dev tasks; core services can also run individually from core/
bun run typecheck  # tsc across both packages
bun run test       # bun test across both packages
bun run test:e2e   # built-site Chromium + axe gate (after `bunx playwright install chromium` once)
bun run build      # core service binaries + canonical Astro static site
```

Target one package with `bun --filter`, e.g. `bun --filter './core' test` or `bun --filter './site' dev`.

Install the pre-push hook for CI's fast typecheck and package-test subset:

```sh
git config core.hooksPath .githooks
```

A merge request must also pass CI's build, lint, and built-site browser jobs; the browser gate remains an
explicit local command so the hook does not install or launch Chromium on every push.

### One-time GitLab project settings

- No project runner is required on GitLab.com: untagged jobs use its hosted Linux runners automatically.
- Under **Settings → CI/CD → Job token permissions**, leave the current project in the allowlist, then in
  the separate **Permissions** block enable **Allow Git push requests to the repository**.
  The release and price-sync jobs then push only their generated branches with `CI_JOB_TOKEN`; no personal
  access token or user password is stored in CI.
- Keep `main` protected, require a successful pipeline, and use squash merging so the merge-request title is
  the Conventional Commit subject seen by release automation.
- After `.gitlab-ci.yml` is committed to GitLab, under **Build → Pipeline schedules**, add `0 7 * * *` on
  `main` with the `schedule_task` input set to `sync-prices`, and `0 6 * * 1` on `main` with that input set
  to `check-pins` (UTC). The pin check is notify-only: a stale pin makes
  that scheduled job red and prints the report; it never changes a version or checksum.

## Releases

Releases are automated by the GitLab pipeline — you don't write the changelog or bump versions by hand.

- Land work via **squash merge** with a Conventional Commit merge-request title (`feat(scope): …`,
  `fix: …`). The squashed subject is the release input, so the title is what matters.
- Pinned runtime dependency updates use `deps(scope): …`, appear under **Maintenance**, and are patch-release
  units (for example, `deps(deploy): update pinned runtime dependencies`). `feat` triggers a minor release;
  `fix`, `perf`, `refactor`, and `deps` trigger a patch. Breaking markers escalate only those artifact-bearing
  types. `docs` and `chore` can appear in an already-triggered release, but do not trigger one alone.
- Keep internal `ci`, `test`, `docs`, `build`, and `style` housekeeping under its matching type. Those scopes
  are also guarded against release-looking titles such as `fix(ci): …`. If a build change alters shipped
  artifacts, use an artifact scope such as `fix(release): …` or `fix(deploy): …` instead. Reserve “version
  bump” for nullsink's own release version.
- `.gitlab/scripts/prepare-release.ts` keeps a `release/main` MR that bumps the runtime version,
  `core/deploy/setup.sh`, and `CHANGELOG.md` from commits since the last release. The site displays that same
  runtime version from the shared release source. Its description names the version and links directly to that
  generated changelog. Merge it when you want to cut.
- GitLab does not emit a push pipeline for repository pushes made with `CI_JOB_TOKEN`. Creating a new merge
  request starts its ordinary MR pipeline; refreshing an existing bot branch starts one current-SHA downstream
  pipeline with that short-lived job token. Generated release and price-sync MRs therefore receive required
  typecheck, test, build, and lint coverage without a PAT or persistent trigger token.
- Merging that release MR tags `vX.Y.Z` and creates the GitLab Release. The release marker is recognized either
  as the commit subject after a squash/fast-forward or as an exact line in GitLab's merge-commit message. CI
  publishes the three service binaries, read-only `nsk`, deploy tree, node bundle, canonical static site,
  first-GitLab-release bootstrap, `SHA256SUMS`, and its Sigstore bundle.

Pre-1.0, breaking artifact changes bump the minor (`0.x`) instead of the major.

## Licensing of contributions

The whole repo is licensed **AGPL-3.0-or-later** (see [`LICENSE`](LICENSE)). By opening a merge request you
agree your contribution is licensed under that license (inbound=outbound) — no CLA, no copyright assignment,
and no commit sign-off required.

## Style

Match the surrounding code — naming, comment density, and idiom. The codebase favors small, well-commented,
zero-/low-dependency modules; comments explain *why* (the invariant or the footgun), not *what*. Keep that.
