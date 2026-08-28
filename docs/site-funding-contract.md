# Static Site Funding Contract

Status: local built-site and controller verification complete; deployed-origin and live-wallet smoke testing remain cutover gates.
The executable operator checklist is [`site-funding-production-smoke.md`](./site-funding-production-smoke.md).

This document is the cross-reference for `/fund`. It records which facts are authoritative, which browser state is sensitive, and which transitions must fail closed.

## Ownership

| Concern | Owner |
| --- | --- |
| Token format and typo checksum | `core/src/token-format.ts` |
| Runtime purchase limits, funding-markup multiplier, active rails, units, and confirmation depths | `GET /rails` from `core/src/endpoints/payment-reads.ts` |
| Exact payment address, URI, coin amount, rate, finality, and expiry | `POST /buy` from `core/src/endpoints/buy.ts` |
| Waiting, detected, confirming, finalizing, and closed state | `POST /order-status` from `core/src/endpoints/payment-reads.ts` |
| Delivered USD balance | `GET /balance` from `core/src/endpoints/reads.ts` |
| Static workbench markup | `site/src/components/fund/FundingWorkbench.astro` |
| Browser orchestration | `site/src/scripts/fund.ts` |
| Lazy local payment-QR rendering | `site/src/lib/fund/payment-qr.ts` |
| Runtime response validation | `site/src/lib/fund/contracts.ts` |
| Pure local safety rules | `site/src/lib/fund/state.ts` |

The page contains no hard-coded active-rail list, confirmation depth, purchase limit, funding markup, quote, address, rate, expiry, balance, or credit arithmetic. It does label the known ledgers locally as Monero “Private by default” and Bitcoin “Public ledger.”

## Secret boundary

- A new key is generated with `crypto.getRandomValues` and the shared canonical checksum implementation.
- The raw key exists only in the current document and JavaScript memory. It is not written to a URL, cookie, local storage, session storage, IndexedDB, service worker, or analytics/error service.
- The raw key is sent only in the same-origin `x-api-key` header to `/balance`.
- `/buy` and `/order-status` receive the SHA-256 hash. A known quote's address is also sent to `/order-status` to scope the read to that order.
- The page never copies a key automatically. Clipboard access requires the holder's explicit button press. If clipboard permission is denied, the exact visible value is revealed when necessary, focused, and selected for manual copying.
- A newly generated key is concealed by default. Revealing it and copying it are separate explicit actions; repeated copy presses share one reset timer rather than racing the button label.
- All funding fetches are relative same-origin requests with `cache: "no-store"`, a bounded response-and-body deadline, and no automatic retry. Read requests use a 15-second browser deadline; `/buy` uses 60 seconds to accommodate the rate and wallet path.

## State sequence

| State | Entry condition | Payment controls |
| --- | --- | --- |
| Setup | Live `/rails` contract validated | None |
| Save | A new key was generated locally | None; `/buy` has not been called |
| Pay | `/buy` returned a validated live quote | Exact amount, exact address, server wallet URI, and an automatically rendered local QR are available until expiry |
| Expired | Local clock reached `expires_at` | Hidden; the expired address is never presented as payable again |
| Recover | A holder supplied a valid key after losing page state, or `/buy` ended without a verifiable response | Status, known expiry, and balance checks only; payment instructions are not reconstructed |
| Complete | This tab observed `finalizing` and `/balance` returned the key's current balance | No payment controls |
| Closed outcome | The tracked address reads `closed` without this tab first observing confirmation, and `/balance` returns a visible balance | No payment controls; current balance is shown without claiming this order caused it |
| Closed, delivery unresolved | The tracked address reads `closed`, but a new key still has no visible balance | No payment controls; automatic status and balance checks continue without claiming payment or expiry |

## Fail-closed rules

- A new-key quote cannot be requested until the holder affirms the key was saved.
- Setup acquires one synchronous state lock before local hashing or an existing-key balance preflight. Repeated same-tab submissions cannot generate competing keys or overlapping quote requests.
- An existing-key top-up captures an authoritative opening balance before requesting a quote. A read failure stops the quote request.
- Amounts accept at most two decimal places and are never silently rounded.
- Quick-amount buttons use the fixed `$10`, `$25`, `$50`, and `$100` candidates that fall inside the live `/rails` minimum and maximum. Clicking one or manually typing a matching amount synchronizes its selected state through the same validation and fee-preview path. The initial amount is `$10` when the live range permits it; the presets are conveniences, not recommendations.
- A replacement quote is offered only after expiry, after a successful `waiting` status read, and only when no payment has ever been detected. A status failure suppresses it.
- Expiry copy remains observational: `expires_at` must have passed and the live order must still report `waiting`, but the UI says only that no payment is *currently detected*. It never claims the holder did not broadcast one. A replacement additionally requires the holder to choose the explicit “I did not pay” action.
- `detected`, `confirming`, `finalizing`, and `closed` states always suppress resend behavior.
- As soon as a payment is detected, the address, amount-copy action, and wallet URI are removed from view. A structured summary shows the detected amount, expected amount, and confirmation progress instead.
- A status outage does not erase the already-recorded order. The UI keeps the key and order in place, explains that checks can resume after service recovery, and never treats uncertainty as permission to resend.
- A failed `/balance` read is an observation failure, not proof of a missing balance. Once a confirmed payment is queued, the durable credit outbox retries delivery with exactly-once credit semantics; the UI still withholds a success claim until `/balance` answers authoritatively.
- A malformed successful response is the general contract-regression fallback: wrong JSON, wrong field types, an unknown state, or contradictory progress (for example `waiting` with a received amount) all fail closed before replacement controls can appear.
- A timeout, network failure, unknown server failure, or malformed success from `/buy` is outcome-ambiguous because the server may have allocated an address before the browser lost the response. The UI never retries it automatically or immediately re-enables quote creation; it preserves the key, enters recovery, and explains that the missing address cannot be reconstructed.
- Partial, exact, and overpayments are classified from verbatim decimal strings; the browser never computes delivered credit.
- The browser never treats a balance increase as proof that a particular top-up was delivered. The same key may be spending credit concurrently, so pre/post balance arithmetic is not a valid receipt.
- After this tab observes `finalizing`, a successful `/balance` read can show the current balance and finish the page as “Payment confirmed.” That completion claim is about the payment confirmation, not attribution of the displayed balance to this order. A new key with no visible balance continues checking instead.
- A direct transition to `closed` is not presented as payment confirmation. The privacy-preserving endpoint deliberately makes credited, expired/reaped, and unknown orders indistinguishable. If `/balance` returns a visible balance, the page ends as “Balance checked” and explains that the balance cannot be attributed to that order. If a new key still has no balance, the page remains nonterminal and keeps checking because order closure can precede durable credit delivery.
- Recovery from a `closed` order reports the current balance without claiming that the lost order caused it.
- Recovery shows `expires_at` only when status returns it. A fresh-funding return appears only after a successful recovered `waiting` result whose known expiry has passed, and its explicit “I did not pay” action preserves the key without itself calling `/buy`.
- Wallet URIs fail closed unless their scheme matches the selected rail, their target matches the displayed address, and their amount parameter exactly matches the quoted coin amount. Unsupported rails, duplicate rails, and inconsistent rail units also fail at configuration load.
- QR generation is attempted automatically for each validated `pay_uri`. The readable amount, address, copy actions, and wallet link remain primary and usable if encoding fails.
- The QR encoder is a same-origin, content-hashed chunk loaded only when a quote exists. It renders an inline SVG through namespace-aware DOM methods and contains no remote image/script request, data/blob URL, outbound data sink, browser storage, or HTML-string injection.
- Expiry, payment detection, order closure, recovery, reset, and quote replacement invalidate and remove the QR so stale payment instructions cannot remain scannable.

## JavaScript and no-JavaScript behavior

`/fund` adds one page-scoped Astro-bundled vanilla TypeScript module, with an enforced ceiling of 32 KiB uncompressed. The QR encoder is split into a same-origin lazy chunk with its own 16 KiB uncompressed ceiling, so setup- and recovery-only visits do not download it; every validated quote attempts to load it. The UI reserves the rail-choice geometry while `/rails` loads, avoiding a top-of-form status banner and its layout shift. A visible default initialization notice remains if the module is missing or crashes before binding; successful initialization replaces it with the workbench.

Without JavaScript, `/fund` renders an explicit explanation and links to the API, privacy, and terms documents. It does not render fake or inert payment controls as usable.

## Deliberate omissions

- No third-party QR service, image, script, decoder, or telemetry is included. QR generation is self-hosted and local; the exact address, exact amount, copy actions, and server-provided wallet URI remain available if the lazy chunk cannot load.
- Active rails render as direct radio choices rather than a dropdown. The initial two-card placeholder has the same geometry as the current Monero and Bitcoin choices.
- A newly generated key is abbreviated as `0sink_…xxxx` by default. The raw key stays in page memory and enters the DOM only when the holder explicitly chooses “Show key”; “Copy key” copies directly from memory.
- The wallet action uses the server-provided standard URI (`monero:` or `bitcoin:`). The operating system chooses a registered compatible wallet; nullsink does not target individual wallet application IDs.
- Sensitive state is not persisted across reloads. A saved key can recover status and a known expiry, but recovery intentionally cannot recreate payment instructions from a lost tab.
- “Check balance or payment” is the read-only entry point. Its result view makes the authoritative current balance the primary card and treats any still-open payment as secondary status. It reads the balance using the raw key and queries an open order using the derived hash; either read can report its own failure, and it never calls `/buy` or reconstructs an address.
- After a quote is shown, there is no in-page “clear key and leave order” action. Closing or reloading still discards in-memory state after the browser's leave warning; recovery requires the saved key.
- After completion, the raw key remains only in the page's in-memory `ActiveOrder`. “Return” clears that memory and returns to setup. It does not read or write browser storage.
- No live-wallet payment was made during local QA. The same-origin development backend now exercises real browser calls through `/rails` → `/buy` → `/order-status` → `/balance`, including expiry, detected-after-restart, partial payment, overpayment, finalizing-before-credit, closed-before-credit, endpoint outages, recovery, and reset. Real-wallet QR scans for both Monero and Bitcoin, a real late-payment smoke run, and actual rail settlement still belong to the cutover gate.

## Open design reviews

These are exploration items, not implementation commitments.

- **Funding reference, receipts, and accounting.** Review customer-visible attribution, operator/chain reconciliation, support, accounting, legal, privacy, and retention needs together before designing a durable record or API. Inventory the existing pending-order, credit-outbox, revenue, and applied-credit state first. If a concrete requirement justifies it, prefer an additive high-entropy capability whose digest is stored with only the minimum durable outcome; do not expose the transaction-derived idempotency key or retain a permanent payment-to-key link.
- **Funding endpoint contract.** The browser now has bounded requests and treats an unverified `/buy` outcome as ambiguous. Continue reviewing `/rails`, `/buy`, `/order-status`, and `/balance` together for server-side idempotency and multiple-open-order behavior, expiry authority, decimal representation, closed-order semantics, cache policy, error/retry guidance, deployment compatibility, and contract-level health checks. Prefer small additive changes; do not add API version negotiation, a separate pricing service, or another process without a demonstrated need.

## Development mock

`bun run dev:fund-mock` adds an opt-in, in-memory same-origin backend and a controller at `/__fund-mock/`. It exercises the production browser module and all four funding requests without a wallet or blockchain. Fake quote addresses are deliberately non-payable, the mock makes no outbound requests, and none of its routes or code are emitted by a static build—even if `FUND_MOCK=1` is accidentally present during `astro build`. See [`docs/site-funding-mock.md`](./site-funding-mock.md) for the runbook and limits.

## Automated coverage

- Canonical key generation and cross-runtime SHA-256 agreement.
- Live `/rails` purchase-limit contract.
- Hash-only `/buy` and `/order-status` payloads.
- Raw-key-only `/balance` header and no-store fetch policy.
- Strict amount parsing, replacement-quote gating, payment-confirmation completion, closed-before-credit retrying, and exact decimal payment classification.
- Static output, no prototype fixtures, no browser storage, no remote origins, no inline scripts, a 32 KiB initial Fund-module budget, and a 16 KiB lazy QR-chunk budget with explicit outbound-sink and HTML-injection scans.
- Built-browser coverage for initialization failure, JavaScript-disabled behavior, exact clipboard fallback, synchronous double submission, stale recovery responses, recovered expiry, and ambiguous quote responses.
- Built-browser coverage for four amount presets, input-synchronized selected state, automatic local QR rendering, lifecycle removal, and a readable-instructions fallback when encoding fails.
- Full core trust-domain and payment suites.
- Development-mock endpoint shapes, forced failure states, fake-address guardrails, and exclusion from production output.
