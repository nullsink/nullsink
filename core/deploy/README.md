# `deploy/` — the box's runtime + bootstrap tree

Everything the production box runs that is *not* the app binary itself: the systemd units that
supervise it, the operator scripts those units invoke, the public-edge config, and the firewall.

The app box is **source-free**. It runs the three compiled server binaries
(`/usr/local/lib/nullsink/current-ledger`, `current-proxy`, and `current-payments`) plus these scripts; it has
no `src/`, no `cli/`, and no Bun. The top-level app files ship as `deploy-<tag>.tar.gz` and extract to
`/opt/nullsink/deploy/`; `node-box/` ships separately and is excluded from that archive. App units'
`ExecStart` lines point straight at the app paths.

The app is **three processes and three OS principals**. `nullsink-proxy` serves metered `/v1` traffic and
holds provider credentials but no database. `nullsink-ledger` exclusively owns `balances.db`; the proxy gets
only a balance/hold/settle socket. `nullsink-payments` owns `pending.db`, wallets, and rail credentials; it gets
only a distinct credit socket. A prompt never reaches payments, and neither caller can read the ledger DB.

See setup.sh to stand up a box, and deploy.sh / upgrade-component.sh / backup.sh for day-2 work (app
redeploys, pinned dependency upgrades, backups, alerts, troubleshooting). This file is just the map.

## What's here, by concern

### Bootstrap & redeploy
| File | Role |
|------|------|
| `setup.sh` | First-boot bootstrap for a fresh Ubuntu box (idempotent). Installs the toolchain, units, Caddy edge, and firewall, fetches + verifies the pinned release, and prints a next-steps checklist. |
| `deploy.sh` | Transactional redeploy of an *existing* box to a release tag. Snapshots binaries/UI/deploy tree/units/Caddy/runtime state, drains control one-shots, proves candidate service versions and public `/rails` availability before activating the UI, requires the target release's edge-served web contract, and restores the complete previous release on any ordinary failure. |
| `upgrade-component.sh` | Narrow day-two app-box upgrade for `monero-wallet` or `tinfoil`. Downloads and verifies before downtime, restarts only the target, health-gates activation, and automatically restores retained previous binaries on failure. |
| `lib.sh` | Shared library `source`d by bootstrap, app deploy, and component upgrade paths, so pins and asset verification cannot drift. |
| `migrate-service-isolation.sh` | One-time, quiet-window migration from the legacy shared uid/env/state. `--prepare` is reversible; `--finalize` root-locks the retained rollback copy after recovery proof. |
| `install-nsk.sh` | Installs the optional read-only live balances/financials CLI. |
| `node-box/` | Source for the separately packaged dedicated Bitcoin node day-two bundle. It is excluded from app release archives. Fresh provisioning moves to Ansible (issue #162). |

### Operator & break-glass scripts (run by units or by hand)
| File | Role |
|------|------|
| `status-check.sh` | Rail + app health check (run every 10 min by `status-check.timer`). Privacy-safe: reads the billing DBs only for an integrity pragma, never row content. |
| `alert.sh` | Pushes a one-line Telegram page. The `OnFailure=` sink for the units, and how `status-check.sh` closes an incident. Sends no request content. |
| `backup.sh` | Four-hour coordinated (`sqlite3 .backup`) snapshot of the billing DBs; validates the pair, atomically publishes the recovery artifact, optionally age-encrypts/pushes it, and emits an aggregate-only report. |
| `backup-bitcoin-labels.sh` | Payments-owned, best-effort export of watch-only Bitcoin labels for the next artifact; backup never receives wallet RPC credentials. |
| `backup-report.sh` | Builds the versioned privacy-safe JSON report from backup snapshots: daily/asset revenue, aggregate liability, and open/undelivered-credit health—never token/payment linkage. |
| `restore.sh` | Restore from a `backup.sh` artifact. **Safe dry-run by default**; `--apply` replaces both live DBs, re-arms the credit outbox, and restarts all three services. |
| `backup-collector/` | Role-specific Raspberry Pi pull collector: restricted production export, hourly systemd pull, ciphertext/report retention and freshness validation, plus the recovery-drill runbook. Its units are deliberately outside the app box's top-level install glob. |
| `node-box/regen-rpcauth.sh` | Node-only break-glass rotation of bitcoind `rpcauth`; prints the matched app password once. |

### systemd units & timers
`nullsink-ledger.service` + `nullsink-proxy.service` + `nullsink-payments.service` ·
`monero-wallet-rpc.service` (the local XMR watcher) ·
`tinfoil-proxy.service` (the Tinfoil verifying proxy / enclave attestation; installed when `TINFOIL_API_KEY` is set) ·
`nullsink-bitcoin-label-export.service` · `backup.service` + `backup.timer` · `status-check.service` + `status-check.timer` ·
`status-alert@.service` (the templated `OnFailure=` paging sink).

### Public edge & firewall
`Caddyfile` (TLS + reverse proxy + security headers; a host-agnostic `{$NULLSINK_DOMAIN}` template) ·
`nftables.conf` (app box: default-deny inbound; only 22 / 80 / 443) ·
The standalone node-box artifact carries its own firewall: default-deny inbound, with bitcoind RPC only across `wg0`.

## Two things to know

**App releases and pinned runtime dependencies have separate activation paths.** `deploy.sh <tag>` installs
nullsink's three server binaries, optional read-only `nsk`, client UI, and deploy configuration. It never restarts a rail
watcher or attestation sidecar. For an existing box, activate one refreshed dependency pin explicitly:

```sh
# Dedicated node box (from the separately downloaded node-box release bundle)
sudo ./upgrade.sh

# App box
sudo /opt/nullsink/deploy/upgrade-component.sh monero-wallet
sudo /opt/nullsink/deploy/upgrade-component.sh tinfoil
```

Each command refuses the wrong box role or an inactive/unconfigured target, verifies the download before
downtime, requires a healthy rollback baseline both before and after staging, preserves the previous binaries
under `/usr/local/lib/nullsink/component-rollbacks/`, restarts only its target service, and rolls back
automatically if the target does not recover. Concurrent upgrade attempts are rejected. App bootstrap remains
in `setup.sh` until the Ansible replacement is proven; the node bundle deliberately has no bootstrap script.

### Rolling a refreshed Tinfoil proxy pin to live boxes

A merged pin changes release contents; it does not mutate a running box. First deploy a nullsink release that
contains the refreshed pin. That updates the versioned deploy tree while deliberately leaving the live sidecar
alone:

```sh
sudo /opt/nullsink/deploy/deploy.sh <nullsink-release-tag>
```

Then roll Tinfoil-enabled app boxes one at a time. Do not run this on the dedicated node box or backup collector:

```sh
sudo /opt/nullsink/deploy/upgrade-component.sh tinfoil

# Verify the active binary against the pin carried by the deployed release.
sudo bash -c '. /opt/nullsink/deploy/lib.sh; printf "%s  %s\n" "$TINFOIL_PROXY_SHA256_X64" /usr/local/bin/tinfoil-proxy | sha256sum -c -'

# Confirm the service is active and inspect the attestation document emitted by the active proxy.
sudo systemctl is-active tinfoil-proxy.service
curl -fsS http://127.0.0.1:3301/verification-document
```

Confirm `runtime.software.version` in the JSON matches the deployed pin before proceeding to the next box. The
upgrade command stages and verifies the download before downtime, retains the prior binary, and automatically
restores it if the service or its health probe fails. If a box rolls back, stop the fleet rollout and inspect
`journalctl -u tinfoil-proxy.service` there before retrying.

**The app-box layout is deliberately flat.** `install_units` uses an explicit app-unit allowlist. Keep app
units/scripts directly under `deploy/`; other host roles belong in isolated bundles. `node-box/` is packaged
as `nullsink-node-box-<tag>.tar.gz` and excluded from `deploy-<tag>.tar.gz`, so an app release physically
cannot install or manage bitcoind. (The lint runner lives in
[`scripts/lint.sh`](../scripts/lint.sh), *not* here — it is a dev/CI tool.)

**Nothing box-specific is committed.** Per-box config is split by authority:
`/etc/nullsink-proxy.env`, `/etc/nullsink-payments.env`, `/etc/nullsink-backup.env`, and the root-only
`/etc/nullsink-monitor.env`. Storage and socket paths remain unit-owned.

## One-time boundary migrations

### First canonical-site release (GitLab bridge required)

Pre-v1.15 deploy trees do not carry the canonical-site validator or the complete release transaction; the last
GitHub release (`v1.14.1`) additionally knows only the old GitHub asset URL. For the first release whose
`nullsink-ui-<tag>.tar.gz` contains the canonical `site/dist` build, **do not run the old
installed `/opt/nullsink/deploy/deploy.sh`**. Download that target release's standalone bridge and checksum manifest,
verify the bridge before running it, then let it fetch, verify, and execute the target release's GitLab-aware
deploy bundle:

The deploy-side contract is versioned without a missing-file fallback: published v1.14.0 through v1.14.7
archives use the bounded historical root/reference check, while v1.15.0 and newer archives must carry
`.nullsink-site-contract-v1` and the complete canonical launch surface. Unpublished v1.14.8-to-v1.14.x tags
are refused, so a malformed new archive cannot silently pass as a legacy UI.

Before downloading the bridge, complete the existing tree's service-isolation preparation during a financial
quiet window:

```sh
sudo /opt/nullsink/deploy/migrate-service-isolation.sh --prepare
test -f /etc/nullsink-service-isolation.prepared
```

Preparation stops the old app and timers, checks that there are no holds, open orders, or
undelivered/partial credits, copies and verifies both databases, splits the root-owned environment files, and
leaves the legacy layout and sidecar permissions available for rollback. If the marker is absent, both the
bridge and the target `deploy.sh` refuse without installing the target deploy tree or another release asset.

```sh
tag=v1.15.0
base="https://gitlab.com/c99e/nullsink/-/releases/$tag/downloads"
bootstrap_dir="$(mktemp -d)"
curl -fsSL "$base/SHA256SUMS" -o "$bootstrap_dir/SHA256SUMS"
curl -fsSL "$base/bootstrap-gitlab-release.sh" -o "$bootstrap_dir/bootstrap-gitlab-release.sh"
(cd "$bootstrap_dir" && awk '$2 == "bootstrap-gitlab-release.sh" && length($1) == 64 { found = 1 } END { exit !found }' SHA256SUMS && \
  sha256sum --check --ignore-missing SHA256SUMS)
sudo bash "$bootstrap_dir/bootstrap-gitlab-release.sh" "$tag"
rm -r -- "$bootstrap_dir"
```

The bridge does not install unchecked code: it downloads `deploy-<tag>.tar.gz`, verifies it against the release
manifest, and runs `deploy.sh` from that temporary verified target bundle. Because preparation is already
complete, that target script can run the normal transactional release: it fetches from GitLab, installs the
canonical site and verified target deploy tree, then applies the normal health gate and rollback. Only after the
whole release succeeds has `/opt/nullsink/deploy` been replaced with the canonical-site-aware tree. All later
releases use the ordinary installed command:

```sh
sudo /opt/nullsink/deploy/deploy.sh vX.Y.Z
```

An explicit redeploy to a v1.14.x rollback target also restores that release's pre-canonical deploy tree. To
move forward to v1.15.0 or newer again, repeat the verified target-bundle bridge above; do not ask the restored
legacy `deploy.sh` to perform a canonical-site cutover.

Only releases through v1.14.1 may fall back to their historical GitHub assets. Releases v1.14.2 and newer are
GitLab-only even when they use the legacy UI layout; a GitLab miss fails closed and never consults GitHub.
Routine redeploys stop and drain
`status-check` and `backup` before the live deploy tree changes, so an old unit cannot execute a new script
during the transition. One fail-fast app-deploy lock covers the full staging, activation, health, and rollback
transaction; a concurrent deploy exits without changing release state.

After the isolated services pass health and access checks, create a new encrypted artifact and prove its
offline dry-run restore. Only then run `migrate-service-isolation.sh --finalize`; this retains the legacy
copy but makes it root-only. Finalization is never automatic.

Ledger extraction completed in v1.14.0. Newer deploy bundles support only the finalized three-service topology
and refuse before downloading anything when its marker, binaries, or databases are incomplete. An older box
must use the verified v1.14.0 bundle to finish that one-time transition first.

## Backup and reporting boundary

`backup.timer` runs every four hours. `backup.sh` snapshots `pending.db` first and `balances.db` second,
packages the pair, and runs `restore.sh`'s read-only validation before anything receives a final
`backup-*` name. Encryption and report output are written under hidden partial names in the destination
directory, then atomically renamed. A collector therefore sees a complete final file or no file, never an
in-progress artifact.

Backup, restore, status, and the temporary live readers accept explicit `BALANCES_DB_PATH` and
`PENDING_DB_PATH` values. Installed units pin them to `/var/lib/nullsink-ledger/balances.db` and
`/var/lib/nullsink-payments/pending.db`; `DB_DIR` remains an explicit legacy/test fallback. The archive
format and pending-first snapshot order do not change.

For the production/off-box workflow, set `BACKUP_AGE_RECIPIENT` to an `age` **public recipient** whose
private identity remains offline. The finished recovery artifact is `backup-<UTC>.tar.age`; a production
box or storage host with only the recipient/ciphertext cannot decrypt it. Plain `.tar` remains available for
local development, but must not cross the production box boundary. `BACKUP_KEEP` defaults to 84 completed
artifacts—normally about fourteen days at six runs per day; extra manual runs shorten that time window.

Each validated artifact has a `report-<UTC>.json` generated from the same private snapshots. Its schema is
an explicit allowlist:

- UTC-day/asset revenue counts plus credited/gross micro-dollar totals;
- aggregate outstanding micro-dollar liability;
- open-order count, quoted credit total, and payment-seen count;
- unacknowledged-credit count, total, and oldest age.

The report contains no token hash, per-token balance, payment address, transaction/idempotency key,
individual sale row, or delivered payment→token join. It is still private business data. Files are mode
`0600` by default; the pull-only collector setup changes finalized artifact/report files to `0640` for one
dedicated export group. A report failure pages by failing `backup.service`, but happens after
recovery-artifact publication, so it cannot discard the valid backup.

Test a retained artifact on the trusted machine that holds the offline identity (default is a dry-run and
touches no live database):

```sh
BACKUP_AGE_IDENTITY=/secure/nullsink-age.key \
  core/deploy/restore.sh backup-20260721T120000Z.tar.age
```

Run that check after schema, archive-format, restore-code, or key changes and periodically during normal
operation. The [`backup-collector/`](backup-collector/) bundle collects only finalized encrypted artifacts
and these aggregate reports; it does not need or receive the private `age` identity.

Read finalized financials on a trusted workstation without opening either live database:

```sh
bun run financial-report -- report-20260721T120000Z.json
```

For live investigation, install `nsk` explicitly and run `sudo -u nullsink nsk …`. The operator principal
has group-read access to both stores but no write bit; the wrapper pins both isolated paths. It exposes only
`balances` and `financials`; `/buy` remains the only supported way to create or add token credit.

**Release fetch is plain `curl`.** The release helpers in `lib.sh` pull public GitLab Release assets over
HTTPS and verify them against `SHA256SUMS` — no forge CLI or auth on the box. Only releases through v1.14.1
may fall back to their original GitHub assets; v1.14.2 and newer are GitLab-only regardless of UI layout.
New checksum manifests are signed in CI with GitLab OIDC; verify off-box with:

```sh
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity 'https://gitlab.com/c99e/nullsink//.gitlab-ci.yml@refs/heads/main' \
  --certificate-oidc-issuer 'https://gitlab.com'
```
