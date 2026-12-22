# Verified off-host backup upload

This optional application-host role copies the **newest finalized encrypted archive and matching report**
to a private Backblaze B2 prefix. It downloads both objects again and checks their sizes and SHA-256
before acknowledging a Healthchecks UUID check. It does not create snapshots, read live databases,
decrypt data, prune remote history, change retention, or implement full application/wallet recovery.

It runs separately from `backup.service`: a storage outage cannot prevent local snapshot creation.

## Code and configuration ownership

These are maintained deployment tools, shipped and tested with the application:

| Component | Lifetime and purpose |
| --- | --- |
| `../backup.sh`, `../backup-report.sh`, `../restore.sh` | Recurring snapshots and reports; reusable restore validation/application. |
| `upload.py` and `../backup-collector/verify-store.py` | Recurring upload/readback and shared report validation. |
| `nullsink-backup-upload.service` and `.timer` | Service isolation, execution limits and recurring scheduling. |
| `setup.sh` | Repeatable installation/update of this role; does not activate a new timer. |
| `verify-local.sh` | Operator tool for periodic restore drills and incident recovery. |

Ansible can take over packages, users/groups, file installation, configuration and timer activation.
It should deploy these same runtime tools and units; the backup and validation logic remains versioned
here. Once that role is qualified, retire the overlapping installer or make it delegate to the role.
Avoid two mechanisms independently managing the same deployed files. Disposable provider-test
credentials, recovery identities and generated archives are not source files.

### Retired inline transfer settings

`BACKUP_PUSH_CMD` and `BACKUP_PUSH_ALLOW_PLAINTEXT` are no longer consumed by `backup.sh`. Before
upgrading an installation that uses the old hook, configure and qualify a separate transfer service
using the existing finalized pairs. Then remove both settings from the backup environment. Local
snapshot creation continues independently; leaving an old hook set will not execute it or copy files.
The service-isolation migration omits empty retired defaults and refuses a nonempty hook so an active
transport cannot be silently lost during that migration.

The pull collector remains an optional transport. Its report validator is also used by this uploader,
and its export group provides finalized-file access. Remove obsolete pull timers and restricted SSH
authorization only after replacement copies, notifications and recovery have been verified; preserve
historical artifacts and any group still used by the uploader.

## Operator account setup

1. Create a [Backblaze B2 account](https://www.backblaze.com/cloud-storage), choose the intended storage
   region and enable account MFA. Keep account recovery material separately from the app and this repository.
2. Create a **private, dedicated bucket**. Start qualification in a disposable bucket/prefix with synthetic
   fixtures. Object Lock is an irreversible bucket feature; qualify it there before enabling production
   retention. A suggested starting policy is **30-day Governance**, with override credentials held
   separately from the app. Record the mode explicitly: a Compliance test does not qualify Governance.
   Governance permits a suitably privileged operator to override protection; Compliance prevents normal
   administrator shortening/removal of an existing lock. Qualify the selected mode before rollout.
   Configure the bucket default before upload and independently inspect retention on both new object
   versions; changing the default does not change existing locks. The duration remains subject to the
   privacy/recovery review. Pair this minimum protection with the **approximately 90-day automatic
   expiry policy** below. Qualify recovery and lifecycle behavior before production activation.
   [Object Lock behavior](https://www.backblaze.com/docs/cloud-storage-object-lock).
3. Create an application key scoped to this bucket and the `production/` prefix with **`listBuckets`,
   `listFiles`, `readFiles`, `writeFiles` only**. Use the Native API/custom-capability key creation workflow
   if the console only offers broad read/write presets. Do not use a master key or grant `deleteFiles`,
   `writeBuckets`, retention/legal-hold mutation, or `bypassGovernance`. Read permission is needed for
   verification; the files remain age-encrypted. Verify the actual capability list and denial tests in
   the disposable bucket before relying on this policy. [B2 key capabilities](https://www.backblaze.com/docs/cloud-storage-application-keys).
4. Preserve old versions until the applicable lifecycle expiry. Client `--immutable` prevents accidental replacement during
   this workflow; it cannot constrain a compromised credential used by a different program. Provider-side
   retention/versioning must protect previously stored versions. The uploader never runs `sync`, `delete`,
   `cleanup`, bucket creation or retention updates. [rclone B2 versions](https://rclone.org/b2/#versions).
5. Create a [Healthchecks.io](https://healthchecks.io/) check: cron **`30 * * * *`**, timezone **UTC**,
   grace **20 minutes**. Connect the operator's alert channel and test its delivery in a separate test
   check first. Keep the UUID ping URL private. The uploader uses an empty POST and requires the `OK`
   acknowledgement; it also sends `/fail` on detected failures. Never include command output in the ping.
   [Pinging API](https://healthchecks.io/docs/http_api/).

Do not paste account passwords, application keys, ping URLs or recovery identities into chat, issue
bodies or Git. Complete the accounts first; credentials are entered locally during host configuration.
An account exists only after the operator creates it; these files create none.

## Automatic expiry in B2

Use B2's bucket lifecycle engine for remote cleanup. The app retains its upload/read/list-only key;
no app-side deletion cron, administrator key or Governance override is needed.

The operator-managed [lifecycle rules](./lifecycle.rules.json) target completed archive/report objects
under `production/`: hide after **89 days from upload**, then delete after **one day hidden**. This gives
an approximately **90-day** expiry target. Rules run daily, so removal is not an exact 90-day deadline.
The rule also cancels unfinished large uploads after one day; it does not shorten a completed backup's lock.
Apply the same policy to both archive and report, and adjust the prefix if the upload configuration differs.
[B2 lifecycle semantics](https://www.backblaze.com/docs/cloud-storage-lifecycle-rules).

The **30-day Governance lock** protects against early deletion; lifecycle rules perform later deletion.
Active retention or legal holds can delay removal. A version hidden early by replacement can expire
earlier than the routine 90-day target, subject to its lock; this is not 90-day immutability.
Selecting only “keep prior versions for 90 days” leaves the current timestamped snapshots indefinitely.
Both hide and delete actions are needed for these unique names.

Configure the rule through the bucket's **Lifecycle Settings → Use custom lifecycle rules**, using an
operator credential held separately from the app. Inspect all existing/overlapping rules first: matching
rules can combine their shortest values. An API update supplies the complete rule set, not one additional
rule. Read back the resulting policy and record it privately.
[Console setup](https://www.backblaze.com/docs/cloud-storage-configure-and-manage-lifecycle-rules),
[bucket API](https://www.backblaze.com/apidocs/b2-update-bucket).

Before enabling production expiry, verify a real restore and exercise a short lifecycle on disposable
synthetic data: completed archive/report versions disappear after eligibility, locks block early deletion,
and unfinished uploads are eventually cancelled. Never accelerate production timestamps or reduce locks
to test this. Inventory retained operator/collector copies separately; B2 rules cannot delete those.
Installing this role does not configure the bucket. Publish an active deletion claim only after the actual
policy is installed and verified; until then the privacy text identifies the intended 90-day policy as planned.

## Install without activating

Use a verified release's `core/deploy` tree on the application host. Dependencies are distribution
packages `python3` (3.11 or newer) and `rclone`; the snapshot service also needs `sqlite3` and `age`.
Record the tested rclone version at deployment. Do not install downloaded scripts by piping them to a shell.

```sh
sudo apt-get install python3 rclone
sudo bash /opt/nullsink/deploy/backup-upload/setup.sh
```

The installer creates a locked-down upload account, copies the coordinator and existing report validator
to `/opt/nullsink-backup-upload`, installs its service/timer, and grants access to the finalized backup
export group. It does **not** enable/start the timer or run a backup. Existing timer state is preserved.
It adds a publication-group drop-in to `backup.service`, without adding database groups to the uploader.
Perform installation away from a running backup/upload job. Existing restricted SSH export remains usable.

Create `/etc/nullsink-backup-upload/rclone.conf` locally, owned `root:nullsink-backup-upload`, mode `0640`:

```ini
[b2]
type = b2
account = REPLACE_WITH_APPLICATION_KEY_ID
key = REPLACE_WITH_APPLICATION_KEY
```

Use the **application key ID** for `account`, not the master account ID. Do not print the completed file
or use verbose HTTP debugging. [rclone application-key configuration](https://rclone.org/b2/#application-keys).

Edit `/etc/nullsink-backup-upload.env` locally, root-owned `0600`. Fill `BACKUP_REMOTE=b2:BUCKET/production`
and `BACKUP_HEARTBEAT_URL=https://hc-ping.com/UUID`. The installer preserves an existing env file/config.
Application release deployment does not automatically update this separately installed role: rerun the
role installer from the reviewed release whenever its bundle/shared report validator changes, after
stopping timer admission and allowing active uploads to finish. Record its installed source revision.
Configuration management should own these same paths rather than install a competing copy.

## Timing and failure semantics

The source produces snapshots every four hours, plus up to 15 minutes jitter. Upload runs hourly at
`:30 UTC`, plus up to five minutes jitter. A snapshot over **270 minutes old** fails before upload and
again before success. This leaves margin for the hourly schedule and 20-minute monitor grace inside
the six-hour recovery-point objective. Changing source frequency, timer, deadline or grace requires
recalculating that bound. Clock synchronization and working external notification delivery are assumptions
that must be checked, not an SLA supplied by this script.

Each rclone call is bounded to two minutes and the coordinator to nine minutes of transfer work;
systemd terminates the entire service after ten minutes. No upload success is recorded for a missing
newest report, invalid report schema, symlink, empty/oversized source, wrong age header, stale snapshot,
provider error, differing existing object, mismatched readback or unacknowledged heartbeat. The previous
success marker remains dated. The age header prevents obvious plaintext mistakes; only a decryption
and restore exercise establishes recoverability.

Successful retries are idempotent: existing identical objects are retained and read back again. The
local marker is advisory and never used to skip remote verification. The uploader transfers only the
latest pair; after a prolonged outage it restores a current recovery point, not every missed historical
snapshot. Keep historical copies until any required backfill is handled separately.

The upload state directory reserves `pair-*` for temporary staging and readback. After acquiring its
exclusive lock, each run removes abandoned staging directories from interrupted runs before starting
new work. It rejects unexpected entry types, including symlinks, and preserves the success record and
unrelated files. Do not store historical recovery copies under this temporary prefix.

The coordinator deliberately uses **directory `copy` with one exact filename filter**. Real-tool
qualification found that the single-file `copyto` path did not enforce `--immutable` in rclone v1.75.1.
Do not simplify this to `copyto` or a single-file `copy`; repeat the conflict test with the deployed
rclone version. Provider retention remains the independent protection against credential misuse.

Limits: 1 GiB encrypted archive, 4 MiB aggregate report, 384 MiB service memory. Failures log fixed
diagnostics and exit codes, never raw provider output, report contents or secret URLs. Inspect provider
account state privately if a generic transfer failure needs investigation.

## Qualification and activation

Before using real recovery artifacts, verify a synthetic pair against the actual private B2 destination:
successful upload/readback, identical retry, existing-object conflict, corrupt/missing report, failed
read permission, network interruption and stale source. Demonstrate that upload credentials cannot
delete a prior protected version or change policy. Exercise bucket-default and per-file retention
mutations separately using valid requests on disposable fixtures. Check for authorization denial and
unchanged policy through a separate operator credential. Use an extension for the per-file denial test:
a Compliance rejection of shortening does not establish the uploader's permission boundary.
[File-retention API](https://www.backblaze.com/apidocs/b2-update-file-retention).

For the network test, interrupt the test connection after transfer begins and hold the fault through
the bounded retries. Confirm no successful heartbeat or local success advance for an incomplete pair.
Restore connectivity and retry the unchanged pair; verify both readbacks and reuse of any complete,
identical object. Also fail the report transfer after a complete archive. Record any unfinished uploads
separately from completed versions. A process kill alone does not qualify network-failure behavior.

Qualify multipart/large-file behavior separately: record the installed rclone version and effective
multipart threshold, cross that threshold with synthetic data, interrupt after parts begin transferring,
and verify retry, readback and unfinished-upload disposition. Measure time and memory under the actual
service limits. The 1 GiB archive cap is an input bound, not evidence of tested transfer capacity.

Verify recovery can retrieve a retained version even after a newer version hides it; preserve the matching
report version. Qualify the operator's intended Governance override only on a disposable test version.
Local fake-backend tests and results from a different retention mode do not establish these guarantees.

Before activation, record the installed source hashes and dependency versions, validate the Linux unit,
and check the upload account's effective permissions: finalized-pair read access, no live database or
recovery-key access, private config/state, and bounded whole-job execution. Verify clock synchronization
and the source/upload schedules against the external check's grace. Keep the timer inactive during first
installation and manual qualification. Use a separate production key and monitor, not test credentials.

Then perform a manual run against production's existing finalized pair:

```sh
sudo systemctl start nullsink-backup-upload.service
sudo systemctl show nullsink-backup-upload.service -p Result -p ExecMainStatus
```

Check actual objects with a separate operator/read-only credential, source timestamps, matching
reports and the actual retention mode/deadline on both versions. Verify the external check records success
and the expected operator receives a test failure and recovery notification. A successful heartbeat is
not proof of notification delivery. Do not publish its UUID URL in evidence. Exercise a missed-run alert on a
test check; a running app cannot detect its own total disappearance.
Confirm the production lifecycle rule covers both object names and records the intended 89-day hide,
one-day delete and unfinished-upload cleanup settings. Retention metadata alone does not verify expiry.
After synthetic testing, confirm the dedicated test check is paused and revoke its disposable uploader
key when no remaining checks need it. Preserve sanitized evidence before deleting local test credentials
and fixtures. Locked remote test versions keep their original deadlines; do not weaken protection to
clean them up. Leave the production check active once scheduled operation begins.

Download one pair to a trusted recovery machine using the separate recovery identity, then run:

```sh
bash /path/to/verified/deploy/backup-upload/verify-local.sh /private/path/backup-TIMESTAMP.tar.age
```

The helper asks for the age identity through a hidden terminal prompt, passes it to age over stdin,
and removes the private temporary plaintext after the existing restore validator finishes. The identity
never enters argv, shell history or a key file. It verifies decryption, archive shape, SQLite integrity
and coordinated-pair invariants; it does not apply a restore or prove service startup, credit replay,
reconciliation of post-snapshot activity, or wallet/channel recovery. Complete those remaining drills
on an isolated target before declaring application recovery verified. Keep the normal identity and a
separately held offline copy usable, including password-manager/account recovery after losing a workstation.

Only after qualification, enable the timer and observe scheduled runs:

```sh
sudo systemctl enable --now nullsink-backup-upload.timer
```

Record the verified off-host snapshot age, receipt of alerts, restore duration, installed source/tool
versions, key-custody disposition, retention policy and next manual verification date. Preserve existing
backups until the new collection and recovery workflow has been demonstrated.

## Scope and rollback

App archives contain the ledger, pending payment state and optional Bitcoin watch-only labels. They do
not contain a complete operator-secret inventory or LND/Monero recovery set. Recover wallet/channel
state using their specific runbooks; do not infer invoice/customer mapping recovery from wallet recovery.
No public backup claim should change until the actual deployed arrangement is evidenced.

To stop this optional transport, disable its timer and let an active upload finish. Local snapshots
continue. Do not delete remote versions, shorten retention, revert financial databases or remove a
publication group still used by a pull collector. The external monitor should continue reporting the
interruption unless an operator deliberately configures a maintenance period.
