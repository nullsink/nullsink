# Billing model

This is the money path: how a request is priced, how nullsink reserves credit up front,
and how it settles — and why a balance can never go negative. It's the deep-dive behind the
no-overdraft promise in [trust-model.md](trust-model.md); see [architecture.md](architecture.md)
for where these steps sit in the request lifecycle.

## Money is integer micro-dollars

All balances and prices are integers in micro-dollars (millionths of a dollar; 1,000,000 =
$1.00) — no floats. Rates are micro-dollars per million tokens, so `cost = tokens × rate /
1,000,000`, and the division **truncates in the user's favor** (`cost/pricing.ts`, `costOf`).

The metered path bills **pure upstream cost** — exactly what the provider charges us, with no
markup. The margin lives at top-up: `POST /buy` quotes `credit_usd × MARGIN` worth of crypto
for the credit you receive (`endpoints/buy.ts`).

A token's balance is permanent: credit never expires, and a refund — the unused part of a hold,
or a request that ends up billing nothing — always returns to the same token.

## Rate cards

`cost/pricing.ts` imports `prices.json` once at startup, so billing is deterministic — never a
live price fetch mid-request. Each model lists input, output, cache-read, standard cache-write,
and 1-hour cache-write rates.
Don't hand-edit `prices.json` — regenerate it with the dev-only `bun run cli/sync-prices.ts`,
then review the diff and commit it. All providers (Anthropic, OpenAI, and Tinfoil) are synced from
models.dev into the one `prices.json`; source-declared cache discounts pass through per model. If
models.dev omits a cache-read rate, the generator safely falls back to that card's input rate rather
than treating a reported cache hit as free. A duplicate model id across providers is a hard error at
sync time — the tripwire for when an id is served by more than one provider.

A request's model is matched by exact id or dated suffix, longest match first — `claude-opus-4-1`
matches `claude-opus-4-1-20250805` but not `claude-opus-4-12345`. Each provider reports usage in
its own shape, so nullsink normalizes them into one canonical form (`cost/usage/`) before pricing.

Some models have context-dependent cards. `prices.json` stores each source tier with an inclusive
`min_total_input_tokens`; the generator converts provider wording into that unambiguous boundary.
For example, OpenAI's “over 272K” rule becomes `272001`. Total input sums uncached input, cache reads,
and cache writes (the 1-hour cache-write field is a subset, not another token count). The highest matching
tier prices the **whole request** — input, cache traffic, and output — rather than only tokens beyond the
threshold. Exact provider usage therefore selects the exact card. Anthropic and Tinfoil currently publish
no context-priced tiers in models.dev; if either starts doing so, sync refuses to guess its boundary until
that provider's rate-card semantics are configured.

## Caching

Prompt caching is the biggest lever you have on what a request costs. Reusing a large, stable
prefix — a long system prompt, a document, a tool schema — lets the provider serve those repeated
tokens at a fraction of the input rate. nullsink passes both sides through at the exact upstream
rate:

- **Cache reads** — tokens served from an existing cache entry, billed far below the normal input
  rate when that model's rate card declares a discount. This is where the saving is.
- **Cache writes** — the one-time cost of creating the entry. On Anthropic that's 1.25× the input
  rate for the default 5-minute TTL and 2× for the 1-hour TTL. OpenAI rates are model-specific:
  older cards may charge nothing, while GPT-5.6 charges 1.25× input. Tinfoil currently declares no
  cache-write fee.

Cache reads use the per-model rate from models.dev when present. If the source omits one, nullsink
bills cached reads at the selected card's normal input rate instead of under-charging them as free.
Explicit source values, including zero, still win.

You decide what gets cached from your own request (the provider's `cache_control` breakpoints) —
nullsink only meters the result. The provider shapes report cache usage differently: Anthropic's
input count excludes cached tokens, while the OpenAI-compatible shape used by OpenAI and Tinfoil
includes them; Anthropic also reports the 1-hour write slice in a nested field. nullsink normalizes
all of them before pricing, so the cache total is never double-counted and the 1-hour slice is billed
at its own 2× tier (`cost/pricing.ts`).

## Outside token rate cards

The card prices standard input, output, and cache tokens. Anything that bills on a different
axis is rejected at the gate, before any spend — a request nullsink can't price correctly never
reaches the provider (`providers/`):

- **Server-side tools** — web search, code execution / interpreter, file search — carry per-call
  fees beyond per-token rates. Client-side (function) tools are just tokens, so they pass.
- **Non-Standard service tiers** — OpenAI Fast/priority, flex, and ultrafast do not map to the Standard card,
  so they are rejected. Omitted/`auto` requests are pinned to `default` before forwarding so an operator
  Project setting cannot silently select premium processing.
- **Audio and other non-text modalities** — audio input or output bills far above text rates.
- **Multi-completion** — OpenAI `n` > 1, or Tinfoil/vLLM `best_of` > 1, multiplies output cost past a single-completion hold.
- **Regional routing** — Anthropic `inference_geo`.
- **Off-card models** — `search-preview`, `deep-research`, audio, and realtime model ids.

Request *betas* are stripped before forward; only the token-rate-safe ones (e.g. Anthropic
context editing) are re-added.

## Order lifecycle

`POST /buy` quotes a coin amount, locks the USD rate, and mints a single-use watch-only address,
storing the order in `pending.db`. The poller (`ledger/settle.ts`) then moves that order through
a small state machine:

```mermaid
stateDiagram-v2
    [*] --> Quoted
    Quoted --> Paying: a deposit appears (any confirmations)
    Quoted --> Unfunded: never seen, age past TTL + grace (default ~4.5h)
    Paying --> Credited: deposit final (rail's confirmations reached)
    Paying --> Stuck: never confirms, age past backstop (default 24h)
    Credited --> [*]: ack the credit, scrub hash + amount
    Unfunded --> [*]: reap the order
    Stuck --> [*]: stop watching the address
```

Crediting is exactly-once (idempotent per deposit) and proportional to the coin actually received
against the locked quote; a confirmed payment closes the order on first sight, so a later top-up
is a fresh order. The closed order's delivery payload remains only until the balance ledger returns
a definite acknowledgement; that acknowledgement clears the token hash and amount while retaining
the idempotency tombstone. The two reap paths differ on purpose. An order *never seen* paying is treated as
abandoned and dropped quickly (the unfunded reap). One that *was seen* but never reaches finality —
a dropped or replaced transaction — is the rarer **stuck** case: because a payment was spotted, it's
spared the fast reap and held all the way to the backstop. That extra time is what lets a buyer who
pays at the very edge of their window still get credited; the quoted `expires_at` is the pay-by
deadline, and nullsink keeps watching past it to the reap horizons above.

## The up-front hold

Before forwarding, nullsink debits a **hold**: an upper bound on what the request could cost. It
forwards only if the hold clears, then refunds the difference once the real cost is known. The
hold must be a *sound* upper bound, or a balance could be driven negative. There are two
estimators (`hold.ts`, selected by `HOLD_ESTIMATOR`):

- **Byte bound** (`byteBoundHold`) — prices the request's UTF-8 byte length as if every byte were
  a token, plus the capped output, across every context card reachable below that byte count. It
  takes the maximum candidate bound rather than assuming later tiers are always dearer. It needs no
  upstream call and is *provably* sound: token counts can't exceed byte counts, and the output is
  capped by `max_tokens`. It's loose — at worst it over-reserves and triggers a spurious
  "insufficient balance."
- **count_tokens** (default) — asks the provider's *free* token counter for an input-size estimate
  (Anthropic `POST /v1/messages/count_tokens`; OpenAI `POST /v1/responses/input_tokens`; Tinfoil
  `POST /v1/chat/completions/input_tokens`). The counter measures the input only — it says nothing
  about output — so nullsink pads that count, then prices input plus the `max_tokens` output cap
  across every context card the padded count can reach.
  The count is a documented estimate, so it's padded (~10% + 64 tokens) and **capped at the byte
  bound**; on any failure — bad response, timeout, a count below 1, or an OpenAI chat-completions
  body the endpoint won't count — it falls back to the byte bound. The byte cap and settle-time
  clamp are what keep it sound.

## Settle, and why a balance can't go negative

Once the hold is debited, every outcome converges on one settle — charge some amount, refund the
rest:

```mermaid
stateDiagram-v2
    [*] --> Gate: POST /v1/...
    Gate --> [*]: reject - no spend (400 / 401 / 402 / 413)
    Gate --> Held: checks pass - debit the hold (atomic, journaled)
    Held --> Forwarding: forward upstream with our key
    Forwarding --> Settled: clean completion - charge actual
    Forwarding --> Settled: client disconnect / deadline - charge metered partial or input floor
    Forwarding --> Settled: upstream error - charge evidenced partial, or refund with no evidence
    Forwarding --> Settled: shutdown drain - charge metered partial, or refund before usage
    Held --> Settled: crash before settle - refunded at next boot
    Settled --> [*]: refund the rest (clamped between 0 and the hold)
```

Three invariants carry the no-overdraft guarantee:

1. **The debit is atomic and conditional.** The hold is subtracted in a single statement that
   only succeeds while the balance still covers it (`ledger/db.ts`). Because the check and the
   subtraction are one operation, two concurrent requests on the same token can't both pass on a
   balance that covers only one — which is what keeps a balance from dropping below zero.
2. **The refund is bounded.** Settlement charges the smaller of the real cost and the hold, then
   refunds the difference (`handler.ts`). If the real cost somehow lands *above* the hold — rare,
   and logged — the user is charged only the hold and nullsink absorbs the gap. A negative or
   malformed cost is floored at zero. So the refund always lands between zero and the hold: it can
   neither overdraft the balance nor inflate it.
3. **A crash refunds the stranded hold.** The hold is journaled in the same transaction as the
   debit — a journal row exists exactly while a hold is outstanding. If the process dies between
   debit and settle, the next boot refunds every survivor in full (`recoverHolds`), since its
   request produced no billed response. Settlement is idempotent — it removes the journal row
   first — so a double-settle (say, a shutdown drain racing the natural finish) is a no-op and a
   refund happens at most once.

## Buffered responses

For a non-streaming request nullsink buffers the complete upstream response before settling or returning
it. A 2xx response with parseable usage bills that exact usage. A non-2xx, timeout, or connection failure
before a response refunds in full. If the provider commits 2xx headers and the body then breaks, the partial
body is never forwarded, but nullsink charges only a conservative input floor because the provider accepted
and began the request; unmeasured output is free. A clean 2xx body without parseable usage is forwarded but
refunded in full and pages as a metering anomaly.

A caller disconnect before nullsink has an upstream response to return is deliberately not propagated to the
provider. The accepted request continues so nullsink can obtain terminal usage and settle normally. This
avoids a pre-header abort becoming a full-refund billing-evasion path. Once an SSE response exists, downstream
cancellation does stop upstream generation and uses the partial-settlement policy below.

## Streaming and disconnects

For SSE responses the bytes are relayed untouched while a scanner meters usage off the stream.
Settlement runs once, on whichever happens first: a clean finish (bill exact usage), an upstream
error, a client cancel, or a force-settle deadline for a client that opens a stream but never reads it.

Settlement follows the strongest available evidence. An upstream failure after provider-reported usage
(Anthropic sends cumulative usage throughout the stream) bills only that reported partial. OpenAI normally
sends exact usage only in the terminal frame; if it fails after visible text, nullsink bills the provider
input count plus a conservative visible-text estimate. When the input counter was unavailable, it discounts
the deliberately loose byte-bound reservation to a bytes/4 estimate rather than charging the bound as usage.
An upstream failure before any usage report or visible output refunds in full.

On an early client disconnect nullsink still bills at least the input it already paid the provider to
ingest (the "input floor"). If terminal usage has not arrived, OpenAI output is estimated only from text
actually streamed, including visible `reasoning` / `reasoning_content` fields on compatible providers.
Hidden reasoning is unknowable at that point, so nullsink does not speculate about it. The output maximum
remains an admission-control reservation and can never become a charge. This intentionally accepts bounded
under-recovery on a rare early cancellation in exchange for never turning a tiny or metadata-only partial
into the maximum user bill. Graceful shutdown uses reported usage or visible-output evidence; before either,
it refunds in full. The settle deadline uses the same evidence when present and otherwise charges input only.
Exact terminal usage selects a context card from the exact normalized input total. A disconnect without that
usage selects from the counted input or bytes/4 fallback estimate instead; if that estimate remains below a
real threshold, nullsink may under-recover, but the hold/refund clamp still prevents an overdraft or a charge
above the reservation.

Failure telemetry is aggregate and stateless: provider-reported stream charges, estimated stream charges,
stream refunds, and buffered input-floor charges are counted separately. Every charged category also sums
microdollars, which measures actual user charges/exposure without pretending nullsink knows a provider's
unreported final invoice.

## Invariants

A balance can't go negative — the conditional debit and the bounded refund guarantee that on
their own, whatever the hold estimate happens to be.

Every claim above is pinned by property tests in `test/` (`billing`, `billing-failure-contract`,
`billing-terminal-state`, `hold`, `settle`, `db`) plus focused disconnect cases.
