# Sealed Tinfoil chat on staging

This Go client makes one buffered chat request through `/sealed/v1/chat/completions`. It verifies Tinfoil on the operator’s device, encrypts a synthetic prompt and decrypts the reply. It reads the key’s prepaid balance before the call and after settlement, then prints the reply and the change in balance.

1. Use a dedicated staging relay, ledger and ingress route for this example. The relay shares `TINFOIL_API_KEY` across ordinary and sealed Tinfoil requests. Give this relay its own provider key and send only the example’s traffic through it so provider usage is attributable to the test. Fund a dedicated operator key on its ledger and set `TINFOIL_SEALED_OPERATOR_KEY_HASH` to the lowercase SHA-256 hex digest of that key.
2. On the client, set `NULLSINK_STAGING_ORIGIN` to the relay’s HTTPS origin and `NULLSINK_API_KEY` to the funded operator key. Keep the key idle during the test so the balance change measures this single call.
3. From this directory, run the example with Go 1.27.4 or newer. The client needs network access to the staging relay and Tinfoil’s verification infrastructure.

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

The command reads [Tinfoil’s catalog](https://inference-gateway.tinfoil.sh/catalog) and asks the SDK to verify one replica for `gpt-oss-120b`. It checks that the attested configuration belongs to `tinfoil-inference/gpt-oss-120b` and prints the verified encryption key’s SHA-256 fingerprint. This check needs network access only. It sends no prompt, requires no API key and places no hold. The buffered chat example above continues to use the router.

## Checking sealed pilot totals

On the staging relay, read the proxy journal after a metrics flush.

```sh
journalctl -u nullsink-proxy.service --since '2 hours ago' --no-pager --grep='^\[metrics\].*sealed[:-]'
```

- `sealed:dispatched=N` counts attempts to send a funded request to Tinfoil. A transport failure can count before the provider receives the request.
- `sealed:reported=N` counts ledger-confirmed settlements with a valid provider report, including zero-cost reports. The accompanying `sealed:debited-microusd=N` sums the actual prepaid debits after the hold cap. One million microdollars is one US dollar.
- `sealed-refund:<reason>=N` counts confirmed full refunds with unknown provider cost. `sealed-trailer:duplicate-pair=N` counts accepted identical trailer pairs. Each such pair contributes one reported settlement.

The proxy aggregates these fields in memory across sealed traffic, without keys, request IDs or message content. It flushes active windows hourly by default (`METRICS_FLUSH_MS`) and on graceful shutdown. Dispatch and settlement can fall in different windows, and a crash can lose the unflushed counts. Sum each field across the pilot’s windows. Compare the debit total with the prepaid key’s balance change and check provider spend separately for the pilot’s dedicated Tinfoil key.
