# Operations

Use this guide to choose the existing operation for a host. Application deployment, host setup,
component upgrades and recovery have different effects. These commands describe the current systemd
installation, including the release-tooling guard for a later Ansible ownership handover.

Before a change, confirm the environment, host role, intended release/component and supported rollback
version. Rehearse changed procedures in staging with isolated credentials and data. Keep actual host
inventory, environment files and recovery material outside the repository. Coordinate application and
component maintenance: their separate locks do not prevent them from overlapping each other.
Deployment suspends backup/status timers and waits for admitted work before activation. A refused
pre-activation drain preserves those jobs; post-activation rollback stops control jobs while restoring
release files. Coordinate maintenance and avoid starting additional manual jobs during that transaction.

## Monero cleanup after upgrade or restore

Keep the original order timing settings for the first payments start with older data. Confirm Python 3,
`status-check.timer`, the wallet network and the configured node transport. Tor is the default. Only
an explicitly empty `MONERO_PROXY_ARG=` in the wallet configuration selects a direct non-onion node.
For a network switch, stop payments and the monitor first. Clear the previous network’s checkpoint
and establish a fresh baseline on the intended network before restarting payments.
After wallet reconstruction, verify the account, subaddresses and scan history before starting payments.

Check that payments can read the root-owned `/run/nullsink-monero-tip` and that `cleanupThrough` advances
after two increasing node heights. A missing or stale checkpoint pauses expiry cleanup. Valid deposits still
credit, but retained orders occupy shared slots. Investigate `MONERO CLEANUP PAUSED` before the cap fills.

## Payment-safe rollback

**Before starting `deploy.sh`, prepare for automatic rollback.** During wallet resync the
`v1.32.0` poller can discard an outstanding Monero order after an empty scan. Stopping the
ledger or suspending timers does not stop that poller. If wallet coverage is uncertain,
**stop and disable v1.32.0 payments immediately**. Never run it to drain during resync.

1. Block new orders and metered traffic on every ingress, including direct access. Drain
   in-flight requests. Keep admission closed through verification. On the first upgraded
   payments start, retain the original `ORDER_TTL_MS`, `REAP_GRACE_MS` and `ORDER_BACKSTOP_MS`
   so older quotes get the correct deadlines.
2. Reconcile every enabled rail, including open Lightning invoices. Verify wallet sync and
   scan coverage. Quiesce writers and check both databases read-only. Require `ok` from
   `PRAGMA integrity_check` and no rows from `PRAGMA foreign_key_check`. If either database
   check fails or cannot run, stop both upgrades and downgrades. Before a downgrade,
   require zero pending orders (`pending.db`, `pending_orders`), zero unacknowledged credits
   (`pending.db`, `credit_outbox WHERE acked_at IS NULL`) and zero holds (`balances.db`, `holds`).
3. **If work remains or coverage is uncertain, block the downgrade.** To recover forward,
   keep old payments stopped and disabled before the deployment snapshot. Require a separately
   tested startup restriction that blocks the old executable across restarts and reboots.
   The deployer may re-enable the unit before commit. Without that protection, stop here.
   Use the [verified external launcher](#release-verification) to resume the corrected release
   on the same databases. Leave payments offline if necessary, even if `/rails` returns 503.
   Never delete mappings or replay markers, or rewind databases or WAL files.
4. After interruption, retain the rollback snapshot. The deploy command still exits nonzero
   after successful restoration. Independently verify the active binaries, service and timer
   states, website and `/rails`. Confirm original deadlines, one credit per settled payment
   and no stranded holds or unacknowledged credits before reopening traffic.

## Routine operations

Application commands below use the default installed tree, `/opt/nullsink/deploy`. Replace `vX.Y.Z`
with the reviewed release tag. The node uses the separate `nullsink-node-box-TAG.tar.gz` bundle; run its
scripts from the verified `node-box/` directory, not from the application bundle.

| Operation / target | Entry point and inputs | Success and rollback boundary |
| --- | --- | --- |
| Application + website release / app host | `sudo bash /opt/nullsink/deploy/deploy.sh vX.Y.Z` ([source](./deploy.sh)); requires prepared service isolation and finalized ledger/proxy/payments topology | Checks service release identities, rails and the target web contract. Failure attempts restoration of the previous release/configuration/service state. Does not restore live databases or undo schema changes. |
| Tinfoil verifier / app host | `sudo bash /opt/nullsink/deploy/upgrade-component.sh tinfoil` ([source](./upgrade-component.sh)); requires an enabled, active, healthy sidecar | Uses the pin in the installed `lib.sh`; verifies the artifact, restarts that component and checks local HTTP responsiveness. Failure restores binaries. This check does not prove end-to-end inference or attestation. |
| Monero wallet tools / app host | `sudo bash /opt/nullsink/deploy/upgrade-component.sh monero-wallet`; requires an enabled, active, healthy wallet RPC | Uses the installed pin; checks wallet RPC height. Failure restores executables, not wallet state. It is not bootstrap or incident recovery. |
| Bitcoin Core / node host | `sudo bash upgrade.sh` from the verified [node directory](./node-box/upgrade.sh); requires synced Core and the loaded watch-only `nullsink` wallet | Uses that bundle's pin and checks Core/wallet health. Failure restores binaries, not chain/wallet state. Check dependent LND operation separately using the [Lightning runbook](../docs/lightning-operations.md). |
| Status / app host | `sudo systemctl start status-check.service`; inspect `systemctl show status-check.service -p Result -p ExecMainStatus` | Runs configured checks and may send alerts/heartbeats. No repair or rollback is performed. Use service/timer metadata when only inspecting previous execution. |
| Snapshot / app host | `sudo systemctl start backup.service`; inspect `systemctl show backup.service -p Result -p ExecMainStatus` | Validates and publishes a coordinated archive/report pair. Source scheduling is in [backup.timer](./backup.timer); an off-host copy needs a separate transport. |
| Read-only financial view / app host | `sudo -u nullsink nsk balances` or `sudo -u nullsink nsk financials` | Reads live financial state without funding or infrastructure privileges. Optional installation: `sudo bash /opt/nullsink/deploy/install-nsk.sh`, matching the deployed release. |

Review component pins and release compatibility before invoking upgrades. No version argument is
accepted by the component upgraders. A successful executable rollback does not establish that a wallet
or database format supports a downgrade. Keep retained rollback evidence until the change is qualified.

Component health polling defaults to **600 seconds for Monero** and **120 seconds for Tinfoil**.
Monero refreshes against its remote node before opening wallet RPC, so startup needs room for Tor/node
delays. A positive integer `HEALTH_TIMEOUT` overrides the selected default; an empty value uses the
default. The budget applies separately to activation and automatic rollback. It is not a total command
timeout: downloads, service stop/start and an in-flight probe can add time. After a Monero upgrade,
confirm that a subsequent `status-check.service` run reports the wallet synchronized with its node;
a positive wallet RPC height alone does not establish current synchronization.

## Release verification

Use a trusted Cosign executable and [verify-release.sh](./verify-release.sh) from a reviewed
checkout. The verifier selects the source and exact signing identity from the approved tag,
authenticates `SHA256SUMS` with its Sigstore bundle and checks every requested file. Both the
deployment and website archive names must bind the signed manifest to the requested version.

| Signed releases | Certificate identity | OIDC issuer |
| --- | --- | --- |
| GitLab through `v1.32.0` | `https://gitlab.com/c99e/nullsink//.gitlab-ci.yml@refs/heads/main` | `https://gitlab.com` |
| GitHub from `v1.32.1` | `https://github.com/nullsink/nullsink/.github/workflows/release.yml@refs/heads/main` | `https://token.actions.githubusercontent.com` |

The GitHub policy includes prereleases of higher versions such as `v1.32.1-rc.1`.
A missing download or bad signature prevents installing that asset. Fresh setup can continue
provisioning other components, so check its list of unfinished steps. HTTPS mirrors can change the base URL
(`RELEASE_BASE_URL` for GitLab, `GITHUB_RELEASE_BASE_URL` for new GitHub releases) without
changing the signer. Older GitHub archives retain their original verification procedures.
The existing download fallback for `v1.14.0-rc.1`, `v1.14.0-rc.2`, `v1.14.0` and `v1.14.1`
does not grant those archives the new GitHub signing identity.

**First upgrade from GitLab.** Follow the [payment-safe rollback procedure](#payment-safe-rollback)
before cutover. Pin a reviewed checkout to an independently confirmed GitHub
commit containing this policy. Start there for the first upgrade and any retry after restoring
older tools. The installed `v1.32.0` launcher only understands GitLab for newer tags. Never use
a verifier from the download it is meant to authenticate. On Linux x86_64 the reviewed
[Cosign installer](./install-cosign.sh) checks the upstream hash before installation.

```sh
sudo bash core/deploy/install-cosign.sh
```

From that checkout, run the following in Bash, substituting the approved tag.
For a node host, set `archive="nullsink-node-box-$tag.tar.gz"` instead and use only the
authenticated `node-box/` directory. Keep the private download directory for recovery checks.

```bash
set -euo pipefail
umask 077
tag=vX.Y.Z
archive="deploy-$tag.tar.gz"
source core/deploy/lib.sh
download_dir="$(mktemp -d)"
for asset in SHA256SUMS SHA256SUMS.sigstore.json "$archive"; do
  fetch_asset "$tag" "$asset" "$download_dir"
done
verify_release_assets "$tag" "$download_dir" "$archive"
tar --no-same-owner -xzf "$download_dir/$archive" -C "$download_dir"
```

For a compatible app host, launch `deploy.sh` from the authenticated `$download_dir/deploy/`
tree with the same tag. For a fresh host use that tree’s `setup.sh` with `RELEASE_TAG` set.
Follow the host preconditions in this guide. For website-only downloads select
`nullsink-ui-$tag.tar.gz`. On a dedicated edge use the
[native website playbook](../../infra/ansible/website-release.md).
If a trusted controller verifies before transfer, check the transferred bytes against
the authenticated manifest before activation.

Missing Cosign, a missing or invalid signature, an unexpected signer, malformed manifest, wrong release
or hash mismatch blocks the affected asset. There is no unsigned fallback. Synthetic test fixtures stub the
Cosign command only inside their isolated test environment. Always use real Cosign in staging.
Every deployment bundle must carry the verifier. Transaction rollback restores retained predecessor
files and leaves the databases in place. Qualify recovery with outstanding payments and wallet
resync before rollout.

The operator chooses the approved tag, including deliberate rollback; a valid signature does not prove
that a release is the newest. Record the tag and authenticated manifest digest with deployment evidence.
The signatures cover application/UI artifacts and the bundled Caddy route source. Ansible playbooks,
private inventory and rendered host configuration have a separate reviewed-checkout boundary. This
verifies release authenticity, not a running server or browser session. See
[GitLab's identity verification](https://docs.gitlab.com/ci/yaml/signing_examples/#verification).

## Backups and recovery

Follow the [backup uploader guide](./backup-upload/README.md) for installation/update, timers, permissions,
readback, alerts and retention. Its installer is separate from app deployment and preserves timer state;
an app release does not automatically update the installed uploader. An optional SSH pull collector is
also available. Its shared validator and export group remain used by the uploader.

On a trusted operator machine with `age`, `sqlite3` and the verified deploy tree, run:

```sh
bash /path/to/verified/deploy/backup-upload/verify-local.sh /absolute/path/to/backup-TIMESTAMP.tar.age
```

The helper reads the recovery identity privately and validates the decrypted archive and database pair.
It changes no live stores and does not qualify full service recovery. [restore.sh](./restore.sh) defaults
to a dry-run; `--apply` is a separate destructive recovery operation that replaces the live database pair.
Plan admission fencing, reconciliation and wallet/node recovery before using it. Never use an older
billing snapshot for routine release rollback. Keep recovery identities off the application host except
for an explicitly controlled recovery procedure.

For aggregate reporting from a copied report on the operator machine, use
`bun run financial-report /path/to/report.json` from the repository root.

## Setup and infrequent maintenance

- **Fresh app host:** from a verified deploy tree, run
  `sudo env RELEASE_TAG=vX.Y.Z bash /path/to/verified/deploy/setup.sh`. This broadly configures packages,
  identities, service state, application files, Caddy and firewall. Review its pending setup checklist;
  exit status alone does not establish a fully configured host. It refuses infrastructure-owned hosts
  under the shared deployment lock. Use `deploy.sh` for ordinary releases.
- **LND:** installation, unlock, operating checks and wallet recovery follow the
  [Lightning runbook](../docs/lightning-operations.md). The Bitcoin upgrader does not upgrade LND.
- **Bitcoin RPC credentials:** [regen-rpcauth.sh](./node-box/regen-rpcauth.sh) changes authentication and
  restarts Core, then prints the new app credential once. Run only in a private operator terminal;
  securely update the app configuration and verify connectivity. It does not update both hosts for you.
- **Compatibility migrations:** [bootstrap-gitlab-release.sh](./bootstrap-gitlab-release.sh) is the
  historical GitHub-to-GitLab bridge for GitLab releases only.
  [migrate-service-isolation.sh](./migrate-service-isolation.sh) has
  explicit migration modes and provisioning reused by fresh setup. Consult their preconditions; neither
  is an ordinary update command, and the isolation helper is not disposable migration-only code.
- **Development, catalog updates and publication:** use the package scripts and
  [contributor guide](../../CONTRIBUTING.md). Price/catalog scripts prepare reviewable source changes;
  publishing a release does not deploy it to a host.

## Configuration ownership

| Resource | Writer and handover boundary |
| --- | --- |
| Host packages, service identities, initial environment files, firewall | Before adoption: `setup.sh` and provisioning helpers; host-specific values remain operator-managed. Broad setup refuses after adoption. |
| App binaries, website activation, app/sidecar unit templates | Setup and the release transaction in `deploy.sh`/`lib.sh`; app rollback restores their previous state. |
| Caddyfile, domain/webroot and drain drop-ins, Caddy service policy | Before adoption: setup/release tooling; the domain drop-in is outside the app rollback snapshot. After adoption: the infrastructure owner; app installation/rollback preserves these resources. |
| Optional uploader installation and units | `backup-upload/setup.sh`; configured and activated separately |
| Running services and scheduled jobs | systemd, using the installed units and operator configuration |

Follow [host configuration ownership](./HOST-CONFIG.md) before adoption. First finish a complete
compatible release using a verified launcher; an old launcher does not gain new behavior when its files
are replaced. Adopted hosts reject target and rollback tools lacking the exact capability contract.
The [Ansible playbook](../../infra/ansible/README.md) configures a separate edge with built-in modules.
Origin handover, private networking and actual release-path qualification remain separate steps.
Do not run the application deployer on an edge host.
App activation and component/recovery operations retain their explicit procedures; host configuration
convergence must not silently trigger them.
