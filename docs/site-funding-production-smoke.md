# Funding production-like smoke gate

This is the Increment 5 release gate for the canonical `/fund/` page. Run it on a staging domain backed by the
production three-process topology, real rail daemons, isolated staging databases, and wallets containing only
the small amount needed for these checks. The development funding mock does not satisfy this gate.

Do not run the payment cases against a production customer key. Use one newly generated, saved key per case so
opening and closing balances are unambiguous. Never paste a raw key into a command line, CI variable, ticket,
chat, screenshot, or server log.

## Cutover blockers

The release is not eligible for this gate until all of these are true:

- The UI release archive is built from `site/dist`, not `client/dist`.
- The installer treats only the bounded v1.14 historical release set as legacy. A v1.15+ archive must carry
  `.nullsink-site-contract-v1` and is refused if `fund/index.html`, its referenced JavaScript, `404.html`, or
  another canonical launch document is missing. Checking only `index.html` is not sufficient.
- Static HTML is revalidated on every navigation, while content-hashed `/_assets/*` files are immutable. This
  prevents cached HTML from requesting an asset that disappeared when `current-web` changed releases.
- A deployed web artifact is part of the health gate. Binary `/healthz` checks alone cannot prove that
  `/fund/` or its JavaScript was installed.

The GitLab release job builds and archives `site/dist`. The installer stages and rejects an incomplete
canonical artifact before changing release symlinks and carries both historical asset namespaces forward
without overwriting a fingerprint. `deploy.sh` requires the candidate proxy and payments versions plus public
`/rails` availability before moving `current-web`, then requires `/fund/` and its local JavaScript to load
through Caddy before commit. Rollback restores the complete previous release.

## 1. Verify the source artifact

From the repository root:

```sh
bun install --frozen-lockfile
bun --filter './site' test
bun --filter './site' build

test -f site/dist/index.html
test -f site/dist/.nullsink-site-contract-v1
test -f site/dist/fund/index.html
test -f site/dist/models/index.html
test -f site/dist/api/index.html
test -f site/dist/privacy/index.html
test -f site/dist/terms/index.html
test -f site/dist/404.html
test -f site/dist/.well-known/security.txt

fund_asset="$(sed -n 's/.*src="\(\/_assets\/fund[^\"]*\.js\)".*/\1/p' site/dist/fund/index.html)"
test -n "$fund_asset"
test -f "site/dist$fund_asset"
qr_asset="$(grep -m 1 -o 'payment-qr\.[A-Za-z0-9_-]*\.js' "site/dist$fund_asset")"
test -n "$qr_asset"
test -f "site/dist/_assets/$qr_asset"
! rg -n '__fund-mock|x-nullsink-fund-mock|MOCK_ONLY_DO_NOT_PAY' site/dist
```

After the release archive has been produced, verify the archive rather than trusting the job log:

```sh
tag=vX.Y.Z
archive="nullsink-ui-${tag}.tar.gz"
sha256sum -c SHA256SUMS --ignore-missing
tar -tzf "$archive" | sort
tar -tzf "$archive" | grep -qx 'dist/.nullsink-site-contract-v1'
tar -tzf "$archive" | grep -qx 'dist/fund/index.html'
tar -tzf "$archive" | grep -qx 'dist/404.html'
tar -xOf "$archive" dist/fund/index.html | grep -q 'src="/_assets/fund.*\.js"'
```

The `dist/` prefix is intentional: `install_client_ui` extracts the archive with
`--strip-components=1` into the versioned web root.

## 2. Verify Caddy and same-origin routing

Production security headers are defined by the committed Caddyfile and verified by the headers observed at the
public origin. Treat those two sources as authoritative and validate both; source review alone cannot establish
the CSP served by the deployed system.

Run the existing Caddy validation and runtime edge harness in the same image used by CI:

```sh
cd core
scripts/lint.sh
cd ..
```

From the candidate release checkout, run the dedicated deployed-site gate against staging:

```sh
base=https://staging.example.invalid
SITE_E2E_BASE_URL="$base" bun run test:e2e:deployed
```

The command accepts only an HTTPS origin without credentials, path, query, or fragment. It verifies the
candidate version, Fund security and cache headers, the same-origin JavaScript and QR asset chain, and the live
`/rails` response using the exact parser shipped in the Fund UI. It does not create an order or move a balance.
The complete deterministic browser suite remains part of ordinary CI and is not repeated here.

## 3. Browser happy path and reload recovery

Use a browser with its network inspector open and preserve the log. Do not record or export a HAR because it
can contain the raw key in the `/balance` request header.

1. Open `/fund/`, leave the existing-key field blank, choose a rail and the staging minimum, accept the
   warnings, and create a key.
2. Save the complete key outside the browser. Confirm the page does not request `/buy` until “I saved this
   key” is checked and the user continues.
3. Confirm `/buy` contains only `{hash, credit_usd, rail}`. The raw key must never appear in its URL, headers,
   or body.
4. Record the exact amount, address, rail, and expiry. Confirm the QR appears automatically, scan it with a real
   compatible wallet, and confirm the wallet's decoded rail, address, and amount exactly match the readable quote before sending.
   Pay that amount once from the staging wallet.
5. Observe `waiting` (if sampled), then `detected`/`confirming`, then `finalizing` or `closed`. Once a payment is
   seen, payment instructions must disappear and the UI must never invite a resend.
6. Confirm the final balance increased by the quoted USD credit. A temporary `/balance` failure must leave the
   payment as confirmed-but-unverified, not failed.
7. Reload after completion. The key and quote must not reappear from browser storage.

Use a separate unpaid quote for the reload test:

1. Generate and save a new key, create a quote, and do not pay it.
2. Reload and accept the browser's leave warning. Confirm setup is clean: no key, amount, address, or order is
   restored from local storage, session storage, IndexedDB, a cookie, or the URL.
3. Enter the saved key and choose “Balance and open payment”. Confirm the current balance and open status are
   shown, but the lost address and amount are not reconstructed. If the open status carries an expiry,
   confirm the UI displays it without recreating a wallet link.
4. Confirm recovery sends the raw key only to `/balance`, sends only its SHA-256 hash to `/order-status`, and
   never calls `/buy`.
5. After the unpaid quote expires, refresh recovery. Confirm “I did not pay — return to funding” appears only
   after a successful `waiting` response, preserves the entered key, and returns to setup without calling
   `/buy`. A failed status read, missing expiry, detected payment, or closed result must suppress this action.

This is intentional recovery behavior: reloading destroys payment instructions. The saved bearer key can
recover balance and open-order status, but cannot recreate a lost quote.

### QR fidelity on both rails

Do not treat a visible square or a successful browser render as QR validation. Before production cutover, use
one separate unpaid quote for Monero and one for Bitcoin and scan each with a real compatible wallet:

1. Record the readable rail, exact address, exact coin amount, standard wallet URI, and expiry.
2. Confirm the browser makes no `payment-qr.*.js` request before a quote exists, then requests that
   content-hashed asset from the same public origin after the quote validates. There must be no third-party image,
   script, or telemetry request.
3. Scan the code from another device. Confirm the wallet decodes `monero:` for XMR or `bitcoin:` for BTC and
   that its destination and amount exactly match the readable quote and wallet link. Do not broadcast these
   two inspection quotes.
4. Confirm exactly one QR is present for the active quote. Reload the unpaid quote and verify that no QR,
   address, amount, or wallet URI is reconstructed from browser storage.
5. Let one inspection quote expire. In a separate controlled staging quote, send exactly one payment. Confirm
   the QR, wallet link, amount-copy action, and address disappear on expiry and payment detection respectively.

For the paid happy path above, scan and broadcast once only. Never send once from the wallet link and again
from the QR; they are two representations of the same pay-once quote.

## 4. Money and failure matrix

Run each payment case with a separate key and record the opening balance, quote, on-chain amount, state
transitions, closing balance, and relevant aggregate metrics. Redact keys, full hashes, addresses, and txids
from the review artifact.

| Case | Required result |
| --- | --- |
| Exact single payment | One credit equal to the quoted USD amount; one closed order. |
| Partial single payment | UI labels it partial; first finalized payment closes the pay-once order; credit is proportional and no resend is suggested. |
| Overpayment in one transaction | UI labels it above quote; credit follows the service's proportional settlement result; no second credit. |
| Payment just after displayed expiry but before reap grace | A detected late payment is allowed to confirm and credit; expiry alone never declares non-payment. |
| Unpaid expiry | Replacement is offered only after a successful `waiting` status check and explicit user confirmation; a status error suppresses replacement. |
| Payments service unavailable before setup | Rails fail closed and quote creation stays disabled. |
| Payments service unavailable after quote | Existing instructions remain; status uncertainty says not to resend; no replacement appears. |
| `/buy` response timeout or malformed success | The key is preserved and the UI enters recovery; it does not claim that no order exists, expose an unverified address, or automatically retry `/buy`. |
| Proxy unavailable while finalizing | Payment stays confirmed; balance is unverified; no resend appears. |
| Payments restart after first sighting | Durable `seen_at` prevents a paid order regressing to `waiting` while live progress is rebuilding. |
| Credit-socket interruption | The outbox retries idempotently; one ledger credit and one sale are eventually recorded. |

For expiry and late-payment tests, use staging-only horizons (`ORDER_TTL_MS` has a five-minute minimum) and a
reap grace long enough for the rail poller to observe the payment. Restore production values after the test.

After every case, confirm all four services remain healthy and inspect only non-identifying operational logs:

```sh
systemctl is-active caddy nullsink-ledger nullsink-proxy nullsink-payments
curl --fail-with-body --silent http://127.0.0.1:8080/healthz
curl --fail-with-body --silent http://127.0.0.1:8081/healthz
sudo journalctl -u nullsink-ledger -u nullsink-proxy -u nullsink-payments --since '30 minutes ago'
```

## 5. Staging cutover and rollback

Before deployment, record the actual active targets and preserve the live Caddyfile outside the deploy tree:

```sh
readlink /usr/local/lib/nullsink/current-ledger
readlink /usr/local/lib/nullsink/current-proxy
readlink /usr/local/lib/nullsink/current-payments
readlink /var/www/nullsink/current-web
sudo cp --preserve=mode,ownership,timestamps /etc/caddy/Caddyfile /root/Caddyfile.before-nullsink-cutover
```

Deploy the release to staging, then run sections 2 and 3 before production. A successful binary health gate is
not sufficient: explicitly fetch `/fund/` and its referenced JavaScript through the public Caddy origin.

If the public smoke fails after `deploy.sh` reports success, immediately redeploy the previously recorded tag:

```sh
sudo /opt/nullsink/deploy/deploy.sh vPREVIOUS
```

Then repeat the public-origin checks. If Caddy cannot be restored by the previous release, restore the saved
configuration, validate it before activation, and reload:

```sh
sudo install -o root -g root -m 0644 /root/Caddyfile.before-nullsink-cutover /etc/caddy/Caddyfile
sudo NULLSINK_DOMAIN=staging.example.invalid caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

If the previous tag is a v1.14.x release, that explicit rollback also restores its legacy deploy tree. A later
move forward to the canonical site must use the checksum-verified target-bundle bridge again, not the restored
legacy `/opt/nullsink/deploy/deploy.sh`.

Before its first live mutation, `deploy.sh` retains the prior binary and web bytes, deploy tree, revision, unit
files, Caddyfile, and runtime state. Any ordinary nonzero exit restores that complete set, then checks the old
services and historical root through Caddy. This also covers same-tag redeploys, where restoring a symlink alone
would not restore overwritten bytes. A successful rollback deliberately retains its `.deploy-transaction.*`
snapshot for inspection; only a committed new release deletes it.

The transaction trap does not survive `SIGKILL` or host power loss. After either event, do not start another
deploy blindly: inspect any retained `$APP_DIR/.deploy-transaction.*` directory, compare the active binary/web
symlinks and deployed Caddy/unit bytes with its snapshot, and restore or complete one release under the deploy
lock before resuming traffic. Automatic next-run crash-journal recovery remains separate hardening work.

On the first canonical cutover, the historical root is checked at `/`, not `/fund/`. If that predecessor had no
working web surface at all, rollback still restores its recorded absence/configuration but reports web health as
unverified. The external Caddy copy above remains the break-glass recovery path for that boundary case.
