# Local Lightning receiver qualification

Run `scripts/test-lightning-receiver.ts` from `core` with Bun. It starts Bitcoin
Core **31.1** and two LND **v0.21.4-beta** nodes, mines worthless regtest coins,
opens local channels, and checks the real REST contract. It takes no existing
node URL or wallet path. All listeners bind to `127.0.0.1`; Bitcoin networking is
disabled. Data, credentials and logs stay in a new mode-0700 temporary directory.
The harness stops its child nodes and closes its local relay on success, failure,
SIGINT or SIGTERM and prints the directory containing `result.json` and diagnostic
logs. `sync-transitions.json` records sampled sync and admission states without
payment identifiers. Do not run
it against production binaries with modified defaults or reuse its wallets.

The harness reads the Bitcoin pin from `deploy/node-box/lib.sh` and the LND pin
from `deploy/node-box/lnd-pins.sh`. The scheduled checker uses those same sources.
It rejects binaries reporting another version before starting either daemon.

## Obtain and verify the pinned binaries

For Apple Silicon macOS, download these official release files into a new
private temporary directory. Other platforms need their corresponding archives
from the same pinned releases; the harness itself does not download software.

```sh
receiver_test_dir=$(mktemp -d /private/tmp/nullsink-lightning-bins.XXXXXX)
cd "$receiver_test_dir"
for file in bitcoin-31.1-arm64-apple-darwin.tar.gz SHA256SUMS SHA256SUMS.asc; do
  curl --fail --location --output "$file" "https://bitcoincore.org/bin/bitcoin-core-31.1/$file"
done
for file in lnd-darwin-arm64-v0.21.4-beta.tar.gz manifest-v0.21.4-beta.txt manifest-ziggie1984-v0.21.4-beta.sig; do
  curl --fail --location --output "$file" "https://github.com/lightningnetwork/lnd/releases/download/v0.21.4-beta/$file"
done
curl --fail --location --output fanquake.gpg https://raw.githubusercontent.com/bitcoin-core/guix.sigs/main/builder-keys/fanquake.gpg
curl --fail --location --output ziggie1984.asc https://raw.githubusercontent.com/lightningnetwork/lnd/v0.21.4-beta/scripts/keys/ziggie1984.asc
mkdir -m 700 gnupg
gpg --homedir ./gnupg --no-autostart --import fanquake.gpg ziggie1984.asc
gpg --homedir ./gnupg --no-autostart --fingerprint
gpg --homedir ./gnupg --no-autostart --status-fd 1 --proc-all-sigs --verify SHA256SUMS.asc SHA256SUMS
gpg --homedir ./gnupg --no-autostart --status-fd 1 --verify manifest-ziggie1984-v0.21.4-beta.sig manifest-v0.21.4-beta.txt
shasum -a 256 --ignore-missing --check SHA256SUMS
shasum -a 256 --ignore-missing --check manifest-v0.21.4-beta.txt
```

Require a valid Bitcoin signature whose **primary fingerprint** is
`E777299FC265DD04793070EB944D35F9AC3DB76A` (fanquake; signing subkey
`CFB16E21C950F67FA95E558F2EEB9F5CC09526C1`), and a valid LND signature from
`5F75437E11695F86D50C11BB1AFF9C4DCED6D666` (ziggie1984). The Bitcoin manifest has
other signatures: importing just this key produces exit 2 / `NO_PUBKEY` for
those signers. `--proc-all-sigs` ensures GPG continues past an unknown signer to
the expected signature. A nonzero exit is not sufficient evidence by itself; check the expected
`VALIDSIG` fingerprint and both archive `OK` results. These fingerprints are
published by the [Bitcoin verification instructions](https://bitcoincore.org/en/download/)
and the [tag-pinned LND signer key](https://github.com/lightningnetwork/lnd/blob/v0.21.4-beta/scripts/keys/ziggie1984.asc).
This verifies signatures and archive hashes; it does not reproduce the builds.

Verified Apple Silicon archive SHA256 values:

| Archive | SHA256 |
| --- | --- |
| Bitcoin Core | `16a097c09fbd7eb78b240ce1dae123663ea2e5e377cfd6a951e71e227e23cf2f` |
| LND | `68893592bbd1ecc18eaf4911a2206da3e1fcd1b716f575b087f9270cd3829e03` |

Only after verification:

```sh
tar -xzf bitcoin-31.1-arm64-apple-darwin.tar.gz
tar -xzf lnd-darwin-arm64-v0.21.4-beta.tar.gz
cd /path/to/nullsink/core
BITCOIN_BIN_DIR="$receiver_test_dir/bitcoin-31.1/bin" \
LND_BIN_DIR="$receiver_test_dir/lnd-darwin-arm64-v0.21.4-beta" \
bun run scripts/test-lightning-receiver.ts
```

## LND v0.21.4-beta qualification, 2026-10-26

All eleven receiver gates passed with the verified Bitcoin Core 31.1 and LND
v0.21.4-beta Apple Silicon archives and Bun 1.4.2. The fresh run covered TLS and
restricted-macaroon authorization, private-channel invoice payment, MPP,
overpayment, expiry, same-version restart, exactly-once application credit after
a lost acknowledgement, and both short and sustained real sync interruptions.
The harness created new isolated regtest wallets and stopped all its processes.
The [sanitized evidence](evidence/lnd-0.21.4-2026-10-26.json) records the verified
archive hashes, signer fingerprints, versions, and all passing gate names.

The Linux amd64 archive was separately signature/checksum verified. This local
run does not test an existing 0.21.3 wallet upgrade, Linux systemd activation,
public-network routing, recovery, or production channel state. Rehearse the
existing-node upgrade on signet before production. Earlier results below remain
historical evidence for their original 0.21.3 release.

## What the gate proves

On 2026-09-08, all nine checks passed with Bitcoin Core 31.1 and LND
v0.21.3-beta on Apple Silicon and Bun 1.4.2. That LND archive had SHA-256
`2ae54ac52dae2ae9e64e1cbe12ab34f9f6fe4a5581e76fb52df59c1bcfc4e61e`. `bun run typecheck` also passed. Each run writes sanitized
invoice/channel field samples to `observed-fields.json` beside its result.

- Verified local TLS and a macaroon restricted to exactly `AddInvoice`,
  `LookupInvoice`, `GetInfo` and `ListChannels`; attempts to `SendCoins` and
  `StopDaemon` must fail. This pinned LND returns HTTP 500 / gRPC code 2 with
  message `permission denied` for those authorization failures.
- The production `makeLnd` client uses the same real TLS certificate, restricted
  macaroon and expected regtest node identity to read readiness/channels, create
  and pay a whole-sat invoice, and normalize pending, settled, multipart,
  overpaid, canceled and post-restart observations. Raw REST checks remain as
  independent evidence beside this client qualification.
- The application creates and durably stores an invoice through `/buy`, the payer
  pays it, and the invoice worker saves one credit obligation. The production Unix
  credit socket applies it. A deliberately lost acknowledgement retains the outbox
  payload; retry reports `already_applied`, scrubs the association and leaves one
  sale and exactly the quoted credit. This uses isolated SQLite files and a fixed
  quote rate, without a public price request.
- Active private-channel inbound balance, normal BOLT11 with `private=true`,
  immediate invoice/hash/index/amount/expiry binding, real payment and receiver
  `SETTLED` with exact `amt_paid_msat` and settled HTLCs.
- Forced two-part ordinary MPP settles to one invoice total. A separate payment
  deliberately sends 1,100 sats to a 1,000-sat invoice, retaining quoted
  `value_msat=1000000` and actual `amt_paid_msat=1100000` separately.
- Ordinary unpaid expiry becomes authoritative `CANCELED`; a same-data restart
  preserves identity, credential and settled evidence and restores expiry of an
  invoice whose deadline passed while offline.
- A transparent localhost TCP relay can withhold only the receiver's Core block
  notifications while Core advances and the payer receives blocks normally. Real
  GetInfo responses must become false; neither RPC responses nor worker clocks are
  replaced. A short hold permits ticket-created checkout and exactly one settlement.
  A longer hold keeps capacity fresh with repeated false passes, then verifies
  discovery, reservation and checkout close while an existing invoice still settles
  once. Releasing the queued block restores admission after a complete synced pass.

## Sync transition qualification, 2026-09-14

All eleven checks passed with Bitcoin Core 31.1, LND v0.21.3-beta and Bun 1.4.2. The
receiver stayed one block behind Core during each hold. Times below are sampled
elapsed time since the first observed false response in each independent phase:

| Phase / observation | Elapsed | Synced | Admission |
| --- | --- | --- | --- |
| Short hold: new invoice paid and credited once | 0.734 s | false | available |
| Short hold: full recovery after release | 0.797 s | true | available |
| Long hold: latest eligible sample | 10.529 s | false | available |
| Long hold: closed with refreshed capacity | 15.792 s | false | unavailable |
| Long hold: existing invoice credited once | 16.148 s | false | unavailable |
| Long hold: full recovery after release | 16.492 s | true | available |

This proves the observed behavior on the isolated fixture. Exact 15-second boundary
checks remain in the unit tests; these samples do not measure the precise closing
instant. Local direct-channel payments do not establish production route behavior
or guarantee payability during every sync fault. Public-network staging and the
remaining recovery gates still apply.

LND deliberately omits private-channel hints for an unadvertised peer. The test
uses an additional public channel between the same two nodes to make its peer
eligible; `private=true` alone does not guarantee usable hints. See the
[pinned hint selection code](https://github.com/lightningnetwork/lnd/blob/v0.21.3-beta/lnrpc/invoicesrpc/addinvoice.go#L653).

The harness prints unproven cases explicitly and fails nonzero on any attempted
gate failure. It does **not** establish partial MPP / `ACCEPTED` past expiry,
unclean crash or channel-backup recovery, node replacement, or mainnet
routing/capacity. Synthetic product tests separately cover malformed observations,
capacity races, creation failures and expiry beyond every local deadline.
