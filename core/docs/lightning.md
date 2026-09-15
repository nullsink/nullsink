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

The single-flight worker polls with five concurrent lookups on a five-second tick.
Each pass verifies the expected node and network before looking up retained invoices,
even while LND reports `synced_to_chain=false`. Only a valid SETTLED invoice creates
credit; only CANCELED deletes an unpaid order. Local expiry,
ACCEPTED, missing evidence and transport failures retain the order. Settlement
atomically records the sale and outbox obligation and retires tracking. The separate
sender retries ambiguous delivery; only a definite ledger acknowledgement scrubs
its payload. Ledger duplicate protection remains unchanged.

New invoices require a complete clean synced reconciliation less than 15 seconds
old, capacity evidence less than 15 seconds old, enough room for existing orders
plus concurrent creates, and fewer than `min(50, MAX_OPEN_ORDERS - 1)` open Lightning
orders. Both ages use a monotonic clock; synced evidence is dated from the start of
the pass's GetInfo request. False-sync passes may refresh capacity and settle
invoices, but cannot renew sync evidence. Startup stays closed until a full synced
pass succeeds. Transport errors, malformed evidence, wrong identity and missing
history close admission immediately; stale responses cannot undo newer failures.

This permits creation during a brief known sync gap, including the beginning of a
longer outage. The 15-second limit is an application policy requiring staging
qualification, not a guarantee of immediate payability. ZMQ remains the node's
notification transport; it cannot eliminate all internal block-processing delays.

Only the worker's single-use reservation ticket can create a Lightning invoice;
the rail exposes metadata and pricing. `/buy` reserves capacity and a global slot
synchronously, then holds both through fresh identity verification, the final sync
freshness guard, one invoice request and durable order insertion. Per-create reads
never renew readiness. A later receiver failure blocks unsent tickets but does not
discard a valid invoice whose request already started. Ambiguous creation is never
automatically retried.

`/rails` exposes cached availability without node balances or request-time node
calls. The funding form refreshes availability in place, retaining the key, amount
and selected method while updating purchase terms. Short tolerated sync transitions
produce an informational recovery summary; sustained faults retain their alerts.

Run the [isolated receiver/application test](testing/lightning-receiver.md).
The [operations runbook](lightning-operations.md) covers the node templates,
credentials, alerts and the staging/recovery evidence still required for launch.
Partial MPP across expiry, backup/recovery and mainnet liquidity qualification
remain external gates. Keep admission off
until those checks pass. Before rolling back to a binary without Lightning,
pause creation and drain all invoices and credit obligations first.
The same drain is required before rolling back to the earlier 15-minute client:
its lookup validator rejects 45-minute invoices, even after their display expiry.
