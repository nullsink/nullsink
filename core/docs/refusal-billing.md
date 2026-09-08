# Refusal billing

Anthropic can return HTTP 200 with `stop_reason: "refusal"`, empty `content`, and zero output tokens while
reporting input/cache tokens. Its documented upfront-refusal policy makes those counters informational:
nullsink refunds the full hold. The native response and reported usage are preserved.

The usage adapter marks a refusal unbilled only with a valid assistant message, empty content, and valid
zero-output usage. Streaming additionally requires a valid final refusal delta, no content frames, no
malformed JSON frames, and no upstream error before completion. A final delta establishes the result even
if cancellation, shutdown, or a deadline closes the connection before `message_stop`. Once `message_stop`
confirms completion, a later error still marks the serve partial but cannot revoke the refund. Explicit
evidence prevents the missing-usage cancellation fallback from charging input again.

Any content block, including thinking, signatures, redacted thinking, or tools, prevents this exemption.
Previously reported positive output cannot be erased by a later zero. Separately reported iterations or
server work also prevent it. Unknown or malformed shapes retain the existing settlement behavior rather
than gaining an exemption.

## Provider audit

| Case | Settlement |
| --- | --- |
| Proven Anthropic upfront classifier refusal | Zero charge, including informational input/cache counters. |
| Anthropic partial-output refusal or generated refusal text | Normal usage pricing. |
| Ordinary empty response, output/context limit, or `pause_turn` | Normal usage pricing; emptiness alone does not establish free work. |
| OpenAI refusal, content filtering, or incomplete response | Existing reported-usage pricing. Hidden reasoning/output can be billable without a visible answer. |
| Tinfoil refusal or reasoning-only output | Existing OpenAI-compatible usage pricing. No equivalent documented upfront-refusal exemption was established. |

Native Anthropic web fetch adds billed input beyond the initial reservation, despite having no tool-call
surcharge. It is rejected before spending; see [tool support](tool-support.md). Advisor calls, server-side
fallbacks, and compaction remain behind filtered beta headers. Their per-iteration usage needs its own
reservation and settlement support before those modes can be enabled.

No new content logging, per-user analytics, ledger schema, or retained response data is introduced.

Contracts reviewed September 8, 2026:

- [Anthropic upfront versus partial refusal billing](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#what-a-refusal-looks-like)
- [Anthropic streaming event contract](https://platform.claude.com/docs/en/build-with-claude/streaming#event-types)
- [OpenAI invisible reasoning charges](https://developers.openai.com/api/docs/guides/reasoning#controlling-costs)
- [OpenAI output-token accounting](https://developers.openai.com/api/docs/guides/token-counting#understand-output-token-counts)
- [Tinfoil reasoning](https://docs.tinfoil.sh/guides/reasoning)

Regression coverage: `upfront-refusal-usage.test.ts`, `upfront-refusal-billing.test.ts`, and
`native-tool-admission.test.ts`, using synthetic responses and in-memory balances without paid API calls.
