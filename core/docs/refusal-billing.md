# Refusal billing

Anthropic can return HTTP 200 with `stop_reason: "refusal"`, empty `content`, and zero output tokens while
reporting input/cache tokens. Nullsink uses the refusal category in `stop_details` to decide whether these
tokens are billable, preserving the native response and reported usage byte for byte.

Anthropic made upfront refusals free on June 2, 2026; Nullsink implemented that policy on September 8.
On September 24 Anthropic resumed charging three categories: `bio`, `frontier_llm`, and
`reasoning_extraction`. Those categories use normal reported input and cache pricing. The documented
`cyber` and `general_harms` categories and an explicit `null` category remain free.

The usage adapter applies category handling only with a valid assistant message, empty content, and valid
zero-output usage. It requires `stop_details.type: "refusal"` and a string or explicit null `category`.
Missing or malformed category details retain the existing free treatment and are counted as unclassified;
this compatibility choice can leave residual provider cost and must be investigated when it appears.
An unfamiliar string category remains free and raises a policy warning so newly introduced categories
can be checked against Anthropic's rules before changing customer charges.

Streaming reads category details from the final `message_delta.delta.stop_details`, and additionally
requires a valid final refusal delta, no content frames, no malformed JSON frames, and no upstream error
before completion. A final delta establishes the result even if cancellation, shutdown, or a deadline
closes the connection before `message_stop`. Once `message_stop` confirms completion, a later error still
marks the serve partial but cannot change the completed refusal's billing classification. Explicit
evidence prevents the missing-usage cancellation fallback from charging free refusals again.

Any content block, including thinking, signatures, redacted thinking, or tools, prevents this exemption.
Previously reported positive output cannot be erased by a later zero. Separately reported iterations or
server work also prevent it. Unknown or malformed message/usage shapes retain the existing settlement
behavior rather than gaining an exemption. The category compatibility rule applies only after the
response has independently met the upfront-refusal guards.

## Provider audit

| Case | Settlement |
| --- | --- |
| Proven Anthropic upfront refusal with category `bio`, `frontier_llm`, or `reasoning_extraction` | Normal reported input/cache pricing. |
| Proven Anthropic upfront refusal with another string category or explicit null category | Zero charge; unfamiliar strings also raise a policy warning. |
| Proven Anthropic upfront refusal with missing/malformed category details | Zero charge, counted as unclassified and as a policy warning. |
| Anthropic partial-output refusal or generated refusal text | Normal usage pricing. |
| Ordinary empty response, output/context limit, or `pause_turn` | Normal usage pricing; emptiness alone does not establish free work. |
| OpenAI refusal, content filtering, or incomplete response | Existing reported-usage pricing. Hidden reasoning/output can be billable without a visible answer. |
| Tinfoil refusal or reasoning-only output | Existing OpenAI-compatible usage pricing. No equivalent documented upfront-refusal exemption was established. |

Native Anthropic web fetch adds billed input beyond the initial reservation, despite having no tool-call
surcharge. It is rejected before spending; see [tool support](tool-support.md). Advisor calls, server-side
fallbacks, and compaction remain behind filtered beta headers. Their per-iteration usage needs its own
reservation and settlement support before those modes can be enabled.

After the ledger confirms settlement, aggregate metrics record the Anthropic settlement count and
effective debit in microdollars, plus mutually exclusive billed/free/unclassified upfront-refusal counts.
They count each settlement once, including cancellation/error paths, and never count failed ledger writes
as successful settlements. Unclassified metadata and unfamiliar named categories increment the fixed
`refusal:policy-warning=N` diagnostic consumed by the existing status check. Counts contain no prompts,
customer identifiers, or raw category values.

The refusal check uses `REFUSAL_LOG_WINDOW` (default `65 min ago`) to cover the default hourly metrics
flush; other status checks keep their usual shorter window. Warnings can take up to one metrics interval
to appear. If `METRICS_FLUSH_MS` is increased above one hour, increase this lookback to exceed that
interval as well. A status warning signals policy metadata to review, not proven provider loss.

After rollout, compare a complete UTC period of Anthropic debits with mature provider cost reporting,
allowing for reporting delay and requests spanning midnight. Aggregate counters reset with the process
or metrics window and supplement the ledger; they are not durable accounting records. No new content
logging, per-user analytics, ledger schema, retained response data, automatic retries, fallback requests,
or historical customer backbilling is introduced.

Refusal billing policy reviewed October 17, 2026; other provider contracts reviewed September 8, 2026:

- [Anthropic upfront versus partial refusal billing](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#how-refusals-are-billed)
- [Anthropic September 24 billing change](https://platform.claude.com/docs/en/release-notes/overview#september-24-2026)
- [Anthropic streaming event contract](https://platform.claude.com/docs/en/build-with-claude/streaming#event-types)
- [OpenAI invisible reasoning charges](https://developers.openai.com/api/docs/guides/reasoning#controlling-costs)
- [OpenAI output-token accounting](https://developers.openai.com/api/docs/guides/token-counting#understand-output-token-counts)
- [Tinfoil reasoning](https://docs.tinfoil.sh/guides/reasoning)

Regression coverage: `upfront-refusal-usage.test.ts`, `upfront-refusal-billing.test.ts`, and
`native-tool-admission.test.ts`, using synthetic responses and in-memory balances without paid API calls.
