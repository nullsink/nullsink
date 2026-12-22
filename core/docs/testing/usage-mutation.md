# Usage event contracts and focused mutation testing

Review scope: the three usage implementation files changed by MR !52. Mutation testing checks
whether the selected tests detect changes to existing code. It cannot prove that
an event type missing from the implementation has been considered.

## Event-contract check

Checked against primary provider documentation on 2026-09-05:

| Event family | Billing expectation | Regression coverage |
| --- | --- | --- |
| Anthropic text, thinking and partial tool JSON deltas | Estimate delivered output until final reported usage is available. | `usage-evidence`, `usage-stream-regressions` |
| Anthropic final usage with a stop reason | Keep the exact count even before the separate `message_stop`; do not sum cumulative reports. | `usage-stream-regressions`, `usage-settlement-regressions` |
| Anthropic citations, signatures, redacted thinking and pings | Do not infer generated tokens from citation or encrypted-blob length. Preserve reported counts, including hidden output. | `usage-event-contract` |
| OpenAI Chat / Tinfoil finish reason, null usage and `[DONE]` | These do not substitute for the final usage chunk. Count visible reasoning on compatible hosts, without summing aliases. | `usage-evidence`, `usage-event-contract` |
| Responses text, refusal, reasoning text, function/custom-tool input deltas | Count incremental output; not duplicated done snapshots, summaries, IDs or obfuscation. | `usage-evidence`, `usage-stream-regressions` |
| Responses completed, failed and incomplete | Accept valid terminal usage even when an estimate is larger. Preserve failure classification separately. | `usage-evidence`, `usage-settlement-regressions` |
| Cache counts and malformed numeric fields | Keep provider-specific cache arithmetic; do not coerce malformed counts to free usage. | `usage-cache-conformance`, `usage-evidence` |

Sources: [Anthropic streaming](https://platform.claude.com/docs/en/build-with-claude/streaming),
[citation costs](https://platform.claude.com/docs/en/build-with-claude/citations#token-costs),
[thinking](https://platform.claude.com/docs/en/build-with-claude/thinking),
[OpenAI Chat streaming](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events),
[Responses events](https://developers.openai.com/api/reference/resources/responses/streaming-events),
[Tinfoil usage reporting](https://docs.tinfoil.sh/guides/web-search#optional-usage-reporting),
and [vLLM reasoning fields](https://docs.vllm.ai/en/latest/features/reasoning_outputs/).

## Known limits, separate from the mutation score

- `response.mcp_call_arguments.delta` and `response.shell_call_command.delta` are
  documented incremental output events but are not counted by the current
  Responses fallback. The request gate now rejects native `mcp`, `shell`, and
  `local_shell` tools in both top-level tools and the recognized input-item tool
  lists; see [tool admission and billing](../tool-support.md). Scanner support
  remains absent. Supporting these modes needs bounded accounting and dedicated
  tests; a high mutation score alone does not establish that support.
- Full thinking can be billed without appearing in the visible stream. If final
  usage never arrives, the character-based estimate cannot recover those exact
  counts. Signatures and encrypted data are not a token-count substitute.
- Tests exercise the providers' single-line JSON SSE payloads with LF/CRLF and
  arbitrary byte fragmentation. General multiline-data / bare-CR SSE handling
  is not implemented or established by this campaign.
- Fixtures are synthetic. No live account requests, historical traffic audit or
  provider-invoice reconciliation are part of this run.

## Run

Use Node 20+ and the project's Bun installation. Install normal workspace
dependencies first if this is a fresh checkout. Run from this branch's `core`
directory, not the monorepo root or another branch. The dedicated configuration
does not change the broader `stryker.config.json` campaign.

Baseline and sandbox compatibility check:

```sh
bun run typecheck &&
usage_tool_prefix="$(mktemp -d)" &&
npm exec --prefix "$usage_tool_prefix" --yes --ignore-scripts \
  --package @stryker-mutator/core@9.6.1 --package typescript@6.0.3 \
  -- stryker run stryker.usage.config.json --dryRunOnly
```

Actual campaign (run manually):

```sh
usage_tool_prefix="$(mktemp -d)" &&
npm exec --prefix "$usage_tool_prefix" --yes --ignore-scripts \
  --package @stryker-mutator/core@9.6.1 --package typescript@6.0.3 \
  -- stryker run stryker.usage.config.json
```

The empty npm prefix isolates tool discovery from workspace dependencies while
the command still runs in `core`. Otherwise npm can omit TypeScript from its
tool cache because it sees the workspace copy, which Stryker cannot import.
This installs both pinned tools together without changing project dependencies
or the lockfile. Dependency lifecycle scripts are disabled.

The configuration mutates only `src/cost/usage/{anthropic,openai,types}.ts` and
runs eight explicit usage suites, including the existing scanner and reasoning
disconnect controls, with two workers and a 10-second
timeout allowance beyond the baseline-derived timeout. Typechecking is deliberately
outside the mutation command so type errors do not masquerade as assertion kills.
Use `--concurrency 1` on a busy machine or when investigating instability.

Stryker edits copies under `.stryker-tmp`, not the working source files. The
existing test preload forces ledger paths to in-memory databases, and upstream
calls are mocked. Reports stay local; no dashboard uploader is enabled. Stryker
does not honor `.gitignore`, so this configuration separately excludes local
environment files, databases, sockets, build binaries and old reports.

The dry run instruments the sandbox but activates no mutants. Only the actual
campaign establishes which mutations the tests catch. Do not edit this branch
or run another Stryker campaign in the same `core` directory while it is running.

Reports are written to:

- `reports/mutation-usage/mutation.html` for inspection.
- `reports/mutation-usage/mutation.json` for follow-up analysis.

## Read the result

1. Check that the initial baseline passed and exactly three production files
   were selected. A missing dependency, empty test command or bad baseline is a
   setup failure, not a mutation result.
2. Inspect every survivor in count validation, cache splitting, partial/final
   precedence and output accumulation. Add a behavioral test for a meaningful
   survivor; document genuinely equivalent mutations instead of adding brittle
   tests just to increase the score.
3. Investigate timeouts and suspicious kills separately. The command runner can
   classify any nonzero exit, including an import failure or runtime crash, as
   `Killed`; that is not proof an assertion caught the intended behavior.
   Re-run suspicious cases with one worker and inspect the failure before
   interpreting them.
4. The Bun command runner exposes one whole-command pass/fail, not per-test
   coverage or killing-test attribution. `coverageAnalysis` must stay `off`;
   an absent `NoCoverage` category does not mean every line is covered. Its
   `Ran 1 tests` dry-run message represents the entire Bun command, not one Bun test.
5. Do not require a cosmetic 100% score or suppress mutation operators to get
   one. Resolve meaningful survivors and the known contract gaps independently,
   then run the normal full suite and CI on the resulting code.

Tool semantics: [Stryker configuration](https://stryker-mutator.io/docs/stryker-js/configuration/).

## First campaign and assertion follow-up

The user-run campaign against `ba5be69` selected 580 mutants: 464 killed,
15 timed out and 101 survived (82.59% score, including timeouts). The report's
embedded production sources match that revision. The timeout mutations change
SSE loop conditions or buffer advancement; they are not assertion kills.

The follow-up adds 13 tests and strengthens terminal-state assertions for:

- Malformed optional cache containers with otherwise valid token counts.
- Equal cumulative output counts with updated input/cache usage and cost.
- Resolved model attribution across reported and estimated usage paths.
- Responses failure classification independently of its valid usage result.
- Anthropic output without a final usage delta, malformed start recovery,
  ignored SSE metadata and ignored content deltas.

The focused command now also includes existing `usage-scanner` and
`reasoning-disconnect` tests rather than duplicating their model and fallback
coverage. Some remaining survivors are equivalent: for example, removing a
`typeof` check before `Number.isSafeInteger` does not admit non-numbers.

The measured rerun against `3ab508e` on September 7 selected the same 580 mutants:
506 killed, 15 timed out and 59 survived (89.83%, including timeouts). All 42
status changes were previous survivors becoming killed; no previous kill or
timeout regressed. The 15 timeouts are unchanged SSE-loop mutations, not assertion
kills. Remaining survivors include equivalent mutations and assertion gaps, so
this is not a claim of complete coverage or proof that no contract is missing.

These results measure the assertion follow-up only, not the later native-tool
admission changes. Rejecting unsupported modes is a separate request-gate policy;
it does not add scanner support for their events.

Follow-up validation on Bun 1.4.2: 189 focused tests, 850 full core tests and core
typechecking passed. The dry run selected the same 580 mutants and passed with
none activated. Socket integration tests require local socket-listen permissions.
