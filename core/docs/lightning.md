# Lightning payments integration

The payments service uses LND's existing private REST API. LND owns online channel
keys on the node host; the app receives only a credential for GetInfo, AddInvoice,
LookupInvoice and ListChannels. The balance ledger and inference service do not
import node code.

For isolated testing, include `lightning` in `PAY_RAILS` and provide
`LND_REST_URL` (HTTPS root), `LND_IDENTITY_PUBKEY`, `LND_NETWORK` (explicit mainnet,
testnet, signet or regtest), `LND_TLS_CERT_PATH` (PEM) and `LND_MACAROON_PATH` (binary
restricted macaroon). TLS verification and redirects are enforced by the client.
Missing configuration fails startup when Lightning is selected.

`LIGHTNING_ADMISSION_ENABLED` defaults to `false`. It controls new invoices only;
polling and credit delivery continue while paused. Removing the rail with open
invoices fails startup. Repair a wrong-node or missing-invoice incident before
restarting to acknowledge it; a full successful reconciliation is still required.
No production configuration is enabled by this implementation checkpoint.

New invoices last 45 minutes; existing invoices retain their original expiry.
The quoted exchange rate stays fixed for that window, and outstanding invoices
continue to count against admission slots and receiving-capacity reservations.
`/buy` rounds the quote up to whole sats and stores exact
msat, payment hash and LND's expiry before returning the invoice. Quote and open
status responses identify `rail` and `payment_kind`. Lightning status can be scoped
by `{hash, payment_ref}`; address rails retain `{hash, address}`. Closed status is
opaque: the balance remains authoritative for delivered credit.

The worker polls with five concurrent lookups on a five-second tick. Only a valid
SETTLED invoice creates credit; only CANCELED deletes an unpaid order. Local expiry,
ACCEPTED, missing evidence and transport failures retain the order. Settlement
atomically records the sale and outbox obligation and retires tracking. The separate
sender retries ambiguous delivery; only a definite ledger acknowledgement scrubs
its payload. Ledger duplicate protection remains unchanged.

New invoices require fresh receiver/capacity evidence, enough room for existing
orders plus concurrent creates, and fewer than `min(50, MAX_OPEN_ORDERS - 1)` open
Lightning orders. Snapshot age is limited to 15 seconds. Capacity is an admission
estimate, not a routing guarantee; any uncertainty pauses new invoices. `/rails`
exposes availability without node balances or request-time node calls.

Run the [isolated receiver/application test](testing/lightning-receiver.md).
The [operations runbook](lightning-operations.md) covers the node templates,
credentials, alerts and the staging/recovery evidence still required for launch.
Partial MPP across expiry, backup/recovery and mainnet liquidity qualification
remain external gates. Keep admission off
until those checks pass. Before rolling back to a binary without Lightning,
pause creation and drain all invoices and credit obligations first.
The same drain is required before rolling back to the earlier 15-minute client:
its lookup validator rejects 45-minute invoices, even after their display expiry.
