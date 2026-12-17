# Sealed Tinfoil chat on staging

This Go client makes one buffered chat request through `/sealed/v1/chat/completions`. It verifies Tinfoil on the operator’s device, encrypts a synthetic prompt and decrypts the reply. It reads the key’s prepaid balance before the call and after settlement, then prints the reply and the change in balance.

1. Use a dedicated staging relay, ledger and ingress route for this example. The relay shares `TINFOIL_API_KEY` across ordinary and sealed Tinfoil requests. Give this relay its own provider key and send only the example’s traffic through it so provider usage is attributable to the test. Fund a dedicated operator key on its ledger and set `TINFOIL_SEALED_OPERATOR_KEY_HASH` to the lowercase SHA-256 hex digest of that key.
2. On the client, set `NULLSINK_STAGING_ORIGIN` to the relay’s HTTPS origin and `NULLSINK_API_KEY` to the funded operator key. Keep the key idle during the test so the balance change measures this single call.
3. From this directory, run the example with Go 1.27.5 or newer. The client needs network access to the staging relay and Tinfoil’s verification infrastructure.

```sh
go run .
```

The client declines redirects and disables retries in the OpenAI SDK. Tinfoil’s transport can independently reverify the enclave and replay a request once if it recognizes a key rejection. The relay maps the provider’s stale-key rejection to HTTP 502, so that response does not trigger a replay.

The router client uses a fresh prompt-cache secret for each run by default. To share the same operator cache across runs, set `TINFOIL_USER_CACHE_SECRET` to a stable, opaque random value.

The relay reserves credit before sending the request. It prices reported tokens using its rate card, compares that amount with the provider’s total after rounding both down to whole microdollars, and releases unused credit. A zero-token report must show exactly zero cost.

If a successful response finishes without a usage report, the relay releases the full hold and pauses further sealed requests. An interrupted response without a usable report also releases the hold and can still incur provider costs. A conflicting report, unexpected fee, price mismatch or breached token limit pauses sealed admission for this proxy process. Investigate before restarting the proxy to resume. Use one tool-free test call at a time because Tinfoil’s per-generation limits allow additional hosted work.

## Verify a direct-to-model gateway replica

To check the separate gateway path from your device, run:

```sh
go run ./cmd/verify-gateway
```

The command reads [Tinfoil’s catalog](https://inference-gateway.tinfoil.sh/catalog) and asks the SDK to verify one replica for `gpt-oss-120b`. It pins the project to `tinfoil-inference/gpt-oss-120b` and checks the attested configuration against that exact project. This check needs network access only. It sends no prompt, requires no API key and places no hold. The buffered chat example above continues to use the router.

The fingerprint is the SHA-256 digest of the verified public key that EHBP would use to seal a request. The SDK requires an `hpke` key and prefers the hybrid MLKEM768-X25519 `hpke-pq` key when present. The check fails if the selected key is invalid.

## Run a gateway chat on private staging

Give the isolated staging relay its own capped `TINFOIL_API_KEY` and funded operator account. Set `TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH` to the lowercase SHA-256 digest of the operator’s nullsink key. This enables the gateway independently of the router pilot. Point the private HTTPS ingress at that relay for the following paths. Keep Caddy’s default disconnect propagation and the 32 MiB chat upload limit. The standard public ingress omits all three gateway paths.

| Method | Private ingress path | Purpose |
| --- | --- | --- |
| GET | `/sealed-gateway/catalog` | Discover replicas for the pinned project |
| GET | `/sealed-gateway/.well-known/tinfoil-attestation` | Fetch nonce-bound evidence for a listed replica |
| POST | `/sealed-gateway/v1/chat/completions` | Reserve credit and forward sealed chat |
| GET | `/balance` | Read the operator’s prepaid balance |

Set `NULLSINK_STAGING_ORIGIN` to the private HTTPS origin and `NULLSINK_API_KEY` to the operator’s raw nullsink key on the client. Each command below submits a billable chat. Run one at a time when checking provider spend.

```sh
go run . -gateway                                 # buffered, default limit of 1,024
go run . -gateway -stream -max-output-tokens 256  # streamed, limit of 256
```

Each gateway command reads one catalog snapshot and supplies the validated model entry to the SDK. This keeps discovery on the two GET paths above. The SDK challenges each candidate with a fresh nonce and verifies its evidence before sending the prompt. The relay authenticates both discovery requests locally and sends no credentials upstream for either read.

### Choose a gateway output limit

The limit includes reasoning. A small limit can leave no visible answer. The Go client defaults to 1,024 and sends the same limit in the encrypted `max_completion_tokens` field and the `X-Nullsink-Max-Output-Tokens` header, including on a resealed retry. TLS protects the header in transit. The relay sees the limit and cannot compare it with the encrypted field.

Each gateway chat POST requires exactly one such header with a decimal integer from 1 through 1,024, without leading zeros. Missing or invalid limits and caller-supplied Tinfoil output, completion count or usage controls return HTTP 400 before a hold. The relay sends the ciphertext to the fixed gateway with the selected replica, pinned model, one completion and `X-Tinfoil-Max-Output-Tokens` set to the visible limit. [Tinfoil’s sidecar](https://github.com/tinfoilsh/inference/blob/v0.1.17/sidecar/headers.go#L95-L105) applies that limit in place of the encrypted one.

Close private ingress before upgrading or rolling back the relay and client together. Older clients omit the required header. Older relays ignore it and can allow more output than requested. The router keeps its fixed limit.

### How the gateway pilot charges

Every forwarded POST reserves the same **$0.020275** for the full pilot limits, even at one output token. Actual usage determines the debit. If a receipt reports more output than requested, the relay refunds the entire hold and pauses gateway requests in that process. A restart clears this pause.

The [model sidecar](https://github.com/tinfoilsh/inference/blob/v0.1.17/sidecar/main.go#L732-L758) reports `prompt`, `completion` and `total` when it has usage. It can also supply `cached_prompt_tokens` and `uncached_prompt_tokens` together. A buffered reply carries these counts in a header. A stream can supply them in a trailer at EOF. Neither delivery nor a provider price is guaranteed.

For an encrypted HTTP 200, nullsink accepts a counts-only header on a JSON response or a final trailer on an event stream. Both token counts must be positive, internally consistent and within the pilot limits. If the cache split is missing, every possible split must yield the same debit.

The fixed route and validated catalog select `gpt-oss-120b`. [Tinfoil bills by the model header](https://github.com/tinfoilsh/inference/pull/7) that the relay sets. Nullsink trusts Tinfoil for the counts outside the encrypted body and applies its committed rate card. Compare the debit with the dedicated key’s actual spend to detect pricing drift.

The router still requires a matching model and `cost_usd`. If the gateway supplies any model, price or fee field, the same checks apply. A partial quote, unknown field or conflicting report releases the hold and pauses the pilot.

The streaming example displays the reply as it arrives, then waits for HTTP end-of-stream before reading the balance. A provider can send its billing trailer after the SSE `[DONE]` event. A client that closes at that event can interrupt settlement.

On a valid HTTP 412 reroute, the relay settles the first attempt before returning the new replica name. The replacement must appear in the model’s current catalog. The SDK verifies that replica and reseals the request. An attempt without a receipt can still incur provider cost after its hold is refunded. The relay counts a receipt-free reroute as `sealed-refund:gateway_reroute`. Compare the isolated provider key’s spend with relay debits for the same window and check the ledger for open holds. To disable the gateway, remove its operator key hash and gracefully restart the staging relay.

## Checking sealed pilot totals

On the staging relay, read the proxy journal after a metrics flush.

```sh
journalctl -u nullsink-proxy.service --since '2 hours ago' --no-pager --grep='^\[metrics\].*sealed[:-]'
```

- `sealed:dispatched=N` counts attempts to send a funded request to Tinfoil. A transport failure can count before the provider receives the request.
- `sealed:reported=N` counts ledger-confirmed settlements with a valid provider report, including zero-cost reports. The accompanying `sealed:debited-microusd=N` sums the actual prepaid debits after the hold cap. One million microdollars is one US dollar.
- `sealed-refund:<reason>=N` counts confirmed full refunds with unknown provider cost. `sealed-trailer:duplicate-pair=N` counts accepted identical trailer pairs. Each such pair contributes one reported settlement.

The proxy aggregates these fields in memory across sealed traffic, without keys, request IDs or message content. It flushes active windows hourly by default (`METRICS_FLUSH_MS`) and on graceful shutdown. Dispatch and settlement can fall in different windows, and a crash can lose the unflushed counts. Sum each field across the pilot’s windows. Compare the debit total with the prepaid key’s balance change and check provider spend separately for the pilot’s dedicated Tinfoil key.
