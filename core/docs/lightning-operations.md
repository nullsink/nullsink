# Lightning operations

These templates prepare one LND receiver on the dedicated Bitcoin node host.
They do not enable checkout or establish recovery/mainnet qualification. Keep
`LIGHTNING_ADMISSION_ENABLED=false` until the evidence below is reviewed.

## Install the isolated receiver

Use an isolated signet node host first. Confirm the Bitcoin backend is on the same
network, synchronized, and has enough disk/RAM and chain access for LND, including
retrieval of older blocks from a pruned backend. The existing watch-only Bitcoin
wallet stays separate from LND's online wallet. App release tooling never manages
LND; `deploy/node-box/` ships only in the separate node artifact.

The receiver pin qualified on local regtest is **LND v0.21.3-beta** with Bitcoin Core **31.1**.
Before installation, check current security releases and verify the Linux archive
against its signed manifest using the [release instructions](https://github.com/lightningnetwork/lnd/releases/tag/v0.21.3-beta).
The [receiver test guide](testing/lightning-receiver.md#obtain-and-verify-the-pinned-binaries)
records the pinned signer fingerprint and verification procedure; select the
`lnd-linux-amd64-v0.21.3-beta.tar.gz` archive for an x86_64 node, not the macOS archive.
Record the verified hash/version with staging evidence. Install only verified
`lnd` and `lncli` binaries as root-owned mode 0755 files in `/usr/local/bin`.

From the extracted node bundle (containing `node-box/`), create the principal and
install the reviewed templates on that node:

```sh
sudo groupadd --system nullsink-lnd
sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --gid nullsink-lnd nullsink-lnd
sudo install -d -o root -g nullsink-lnd -m 0750 /etc/nullsink-lnd
sudo install -o root -g nullsink-lnd -m 0640 node-box/lnd.conf.example /etc/nullsink-lnd/lnd.conf
sudo install -o root -g root -m 0644 node-box/lnd.service /etc/systemd/system/lnd.service
```

These identity commands are for a new node. Reuse an existing dedicated principal
on subsequent installs. Edit the installed config before starting: match the node
WireGuard address and set a separate node-local Bitcoin RPC username/password,
paired with an `rpcauth` entry in Bitcoin's config. Keep that password out of the
app. A separate username still has wallet/admin RPC access unless restricted.
Add these global settings to `bitcoin.conf` (outside its network sections):

```ini
# Keep existing RPC users unchanged; restrict only this new backend identity.
rpcwhitelistdefault=0
rpcwhitelist=nullsink-lnd:estimatesmartfee,getblock,getblockchaininfo,getblockhash,getblockheader,getdeploymentinfo,getinfo,getmempoolinfo,getnetworkinfo,getnodeaddresses,getpeerinfo,getrawmempool,getrawtransaction,gettxout,gettxspendingprevout,sendrawtransaction,submitpackage,testmempoolaccept,uptime
```

Use one complete whitelist line per identity: repeated lines intersect. This list
matches the pinned LND backend, including polling, pruned-block discovery and
transaction/package submission. `getinfo` is an intentional compatibility probe:
the client needs Core's method-not-found response before trying `getnetworkinfo`.
Restart Bitcoin Core after the change. Verify LND sync, fee estimation and channel
funding, and verify its credential receives HTTP 403 for `listwallets` and
`getwalletinfo`; the existing watch-only rail must still work with its own user.
Recheck the method list when upgrading LND or Bitcoin Core. See
[Core's RPC authorization implementation](https://github.com/bitcoin/bitcoin/blob/v31.1/src/httprpc.cpp)
for whitelist defaults and intersection behavior, and the pinned
[LND chain setup](https://github.com/lightningnetwork/lnd/blob/v0.21.3-beta/chainreg/chainregistry.go)
and [btcwallet backend](https://github.com/btcsuite/btcwallet/blob/v0.16.19/chain/bitcoind_client.go)
when requalifying the method list.

The template uses signet RPC port 38332 and RPC polling. Review the single
app-peer REST rule in `node-box/nftables.conf`, enabling it only after wallet
initialization below; gRPC remains loopback.
The [pinned LND config](https://github.com/lightningnetwork/lnd/blob/v0.21.3-beta/sample-lnd.conf)
defines these network, listener, TLS and backend options.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now lnd
sudo -u nullsink-lnd lncli --lnddir=/var/lib/nullsink-lnd --network=signet create
```

Create the wallet interactively; secure its seed, optional seed passphrase and
wallet password offline. Use the full `sudo -u nullsink-lnd lncli --lnddir=/var/lib/nullsink-lnd --network=signet`
prefix for subsequent node-local commands below, including `unlock` after restart,
`getinfo`, `printmacaroon` and `deletemacaroonid`. The template deliberately requires manual
unlock; a reboot may keep receiving unavailable until the owner responds. Monitor
that outage through the app alerts and the host's existing dead-man coverage.
Changing network requires a separate wallet/datadir and fresh qualification.

## Give payments only its four RPCs

After wallet initialization, run on the node:

```sh
sudo -u nullsink-lnd lncli --lnddir=/var/lib/nullsink-lnd --network=signet bakemacaroon \
  --root_key_id=1 --save_to=/var/lib/nullsink-lnd/receiver.macaroon \
  uri:/lnrpc.Lightning/AddInvoice uri:/lnrpc.Lightning/LookupInvoice \
  uri:/lnrpc.Lightning/GetInfo uri:/lnrpc.Lightning/ListChannels
```

Reserve root key ID 1 for this app credential on the new dedicated wallet. Verify
it with `printmacaroon`; use a different unused ID if 1 already has another owner.
Copy only `tls.cert` and `receiver.macaroon` through the operator's authenticated
private transfer to a temporary private directory on the app host. Pin the node's
`identity_pubkey` from local `getinfo`; compare it through that trusted channel.
Never transfer the seed, TLS private key, wallet or admin macaroon to the app.
The [macaroon guide](https://docs.lightning.engineering/lightning-network-tools/lnd/macaroons)
documents exact URI permissions and revocation by root key ID.

Install the two transferred files on the app host:

```sh
sudo install -d -o nullsink-payments -g root -m 0700 /etc/nullsink-lightning
sudo install -o nullsink-payments -g root -m 0400 tls.cert /etc/nullsink-lightning/tls.cert
sudo install -o nullsink-payments -g root -m 0400 receiver.macaroon /etc/nullsink-lightning/receiver.macaroon
```

Delete the temporary transferred copies after verification. The payments read
group includes backup/operator principals; it must not grant macaroon access.
Add the six settings from `.env.example` to `/etc/nullsink-payments.env`, fill the
pinned identity, and include `lightning` in the existing `PAY_RAILS` list while
retaining admission `false`. Restart payments and inspect its journal for a
successful reconciliation. TLS verification stays enabled; certificate rotation
requires securely reinstalling the new certificate and restarting payments.
To revoke a leaked app macaroon, pause admission, use node-local `deletemacaroonid 1`,
bake/transfer a replacement, and restart payments. Reconciliation must recover
before admission can resume. Keep spending, channel and Loop credentials node-local.

## Pause and respond to alerts

To pause, set `LIGHTNING_ADMISSION_ENABLED=false` in the payments env and run
`sudo systemctl restart nullsink-payments`. Keep `lightning` in `PAY_RAILS` and
the compatible backend/schema installed. Issued invoices continue reconciliation
and the shared outbox continues delivery. Verify `/rails` reports unavailable;
test a pending payment during the staging pause. To remove Lightning or roll back
to an older backend, first drain all invoices and undelivered credit obligations.

The existing ten-minute `status-check.timer` pages through its usual alert sink:

| Marker | Response |
| --- | --- |
| `LIGHTNING UNAVAILABLE` | Inspect the bounded reason in the local payments journal. Check unlock/sync/TLS/private access, then capacity. Wrong-node or missing-invoice incidents require repair before a deliberate payments restart acknowledges the latch. Never point outstanding orders at a replacement node. |
| `LIGHTNING UNRESOLVED` | A retained invoice is at least 15 minutes past its stored expiry (60 minutes after creation for new invoices; 30 minutes for legacy 15-minute invoices). Compare its local mapping with authoritative node evidence; OPEN/ACCEPTED or missing evidence cannot be deleted because time elapsed. |
| `CREDIT OUTBOX STALLED` | Existing ten-minute outbox-age alert: repair the ledger/credit socket and verify duplicate-safe delivery. Do not reissue customer credit manually. |

Receiver/capacity faults persisting one minute emit a marker; identity/history
incidents emit without that grace. Markers repeat at most once a minute while
actionable so they cannot age out of the monitor's fifteen-minute window. A manual
pause alone is quiet. Alerts contain no payment identifiers or node balances.
Capacity admission is conservative and cannot guarantee routing. Use separate
operator tools to inspect total wallet exposure and channels. Record the selected
peer, inbound provisioning, fee ceiling, exposure limit and replenishment threshold
before mainnet. The current candidate is an advertised ACINQ peer with a private
channel and manual Loop Out; channel acceptance and economics are unqualified.
The [operator commands](https://github.com/lightninglabs/loop/blob/master/docs/loop.md)
`loop terms` / `loop quote out` inform a bounded manual decision;
verify completed inbound room before reopening. Customer credit never absorbs
these costs. Account for outstanding invoices and possible overpayment.

## Staging and recovery evidence required before launch

Record dated results and retained private evidence outside the repository:

1. On supported public test infrastructure, pay a real amount-bound invoice from
   a wallet using the Fund QR and wallet link; observe one credit and spend it on
   one API call. Measure invoice-to-spendable time and reconcile amounts/sales.
2. Repeat through receiver/payment-service restart, ledger interruption/lost ACK,
   inadequate inbound capacity and manual pause with issued invoices. Exercise
   partial MPP across expiry; no observation short of SETTLED credits money.
3. Measure polling with 50 Lightning orders alongside the deployed global cap,
   unresolved invoices and exhausted slots. The 50 bound is provisional; lower
   it if service time cannot keep capacity evidence fresh. Record actual operator
   time, routing behavior, fees and resource headroom.
4. Drill application mapping loss and node invoice-history loss separately,
   including a payment after the latest snapshots. For each, recover both its
   retained key mapping and authoritative receipt, or record the exact missing
   interval and maximum credit exposure for explicit operator acceptance.

Application `backup.sh` already snapshots `pending.db` before `balances.db`,
validates their delivered-credit invariant, and publishes one matched encrypted
artifact. Use `deploy/restore.sh ARTIFACT` for the offline dry-run. An actual
`--apply` replaces the application pair and rearms recoverable outbox entries;
pause admission before recovery. Never mix snapshots or assume scrubbed payloads
can recreate a missing credit.

The snapshot timer is four hours plus up to fifteen minutes jitter. The optional
collector adds an hourly pull plus up to ten minutes jitter; run/transfer failures
can extend this further. Measure the age of the newest usable off-box pair.
Orders and delivered credits created after it can be lost with the application
disk. Fifty concurrent orders does not bound all turnover during this interval.
Close that loss window under the chosen failure model or explicitly quantify and
accept it before launch; this checkpoint does not claim zero data loss.

Keep the LND seed and current static channel backup off the node in the reviewed
private recovery store, updating the SCB when channels change. Verify the copied SCB:

```sh
sudo -u nullsink-lnd lncli --lnddir=/var/lib/nullsink-lnd --network=signet verifychanbackup --multi_file PATH
```

Retain accessible invoice settlement evidence as well; seed/SCB alone does not
reconstruct it or the application key mapping. Follow the supported
[LND disaster recovery procedure](https://docs.lightning.engineering/lightning-network-tools/lnd/disaster-recovery)
in a separate test environment: fence the old node and restore the seed into a
fresh datadir. For the signet drill, configure the recovery daemon with
`--lnddir=/var/lib/nullsink-lnd-recovery`; after sync invoke the SCB against that instance:

```sh
sudo -u nullsink-lnd lncli --lnddir=/var/lib/nullsink-lnd-recovery --network=signet restorechanbackup --multi_file PATH
```

This closes channels and depends on peer response. **Never start a stale channel
database as live channel state to retrieve receipts.** Preserve any recovered
database offline for supported investigation; missing authoritative history stays
an unresolved incident, not an unpaid cancellation.

Mainnet additionally requires a named owner, reviewed chain outage/watchtower
policy, funded inbound capacity, measured fee/exposure limits, accepted recovery
evidence and a controlled real payment. Enabling admission is a separate launch
decision after the whole integration is approved.
