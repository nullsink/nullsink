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

Use one dedicated relay, one persistent pilot ledger, a capped `TINFOIL_API_KEY` and a funded operator key. The relay shares its provider key with ordinary inference routes, which can spend outside the gateway allowance. Keep the public gateway closed. Allow only these paths on private ingress, with Caddy’s default disconnect propagation and a 32 MiB chat upload limit.

| Method | Private ingress path | Purpose |
| --- | --- | --- |
| GET | `/sealed-gateway/catalog` | Discover replicas for the pinned project |
| GET | `/sealed-gateway/.well-known/tinfoil-attestation` | Fetch fresh evidence for a catalog host or an issued routing label |
| GET | `/sealed-gateway/replica-attestation` | Optional gateway selection with a fresh nonce. Keep closed by default. |
| POST | `/sealed-gateway/v1/chat/completions` | Reserve credit and forward sealed chat |
| GET | `/balance` | Read the operator’s prepaid balance |

### Isolate the pilot before the first boot

Keep ingress closed. Use a dedicated host or separate pilot units with private directories. Run one ledger instance. Starting it, even for migration, unlinks existing sockets at its configured paths. In copied systemd units, point `EnvironmentFile`, `ExecStart` and service dependencies at the pilot’s credentials, binaries and ledger.

- **Ledger** — Set a dedicated `DB_PATH` and unused `LEDGER_SOCK` and `CREDIT_SOCK` paths. If adapting the systemd unit, change `StateDirectory`, `RuntimeDirectory` and the paths in `ExecStartPost` too. Give the relay access only to the metering socket.
- **Relay** — Use the same `LEDGER_SOCK`, `HOST=127.0.0.1` and an unused `PORT`. Set `TINFOIL_SEALED_GATEWAY_OPERATOR_KEY_HASH` to the lowercase SHA-256 digest of the operator’s nullsink key. Leave `TINFOIL_SEALED_OPERATOR_KEY_HASH` unset.

### Set the allowance before opening ingress

The allowance limits **active plus unresolved provider attempts**. Successful metered calls can continue. Cap provider spend separately. Preserve the database across batches, restarts and key changes. **If the allowance is already initialized, start at step 3.**

1. With the relay stopped, run the matching ledger once to migrate its database, then stop it. Confirm zero open holds and reconcile any earlier work.
2. On a fresh, reconciled pilot ledger, initialize the allowance **once** as the ledger owner. Point the shell’s `DB_PATH` at the same dedicated database. This example allows two units. A repeated insert fails.

   ```sh
   sqlite3 -bail "${DB_PATH:?}" 'INSERT INTO gateway_allowance (singleton, ceiling) VALUES (1, 2);'
   ```

3. Keep ingress closed. Start the matching ledger, then the gateway relay. The relay starts a new session, which recovers abandoned holds. Before opening ingress, verify the private route allowlist and check for zero active holds, no fault and the expected remaining units.

   ```sh
   sqlite3 -readonly -header "${DB_PATH:?}" 'SELECT * FROM gateway_allowance_status;'
   ```

The gateway relay requires a ledger with an initialized allowance. That ledger rejects ordinary session startup before taking over live holds. Ordinary requests within a gateway session still bypass the allowance.

Each admitted chat POST reserves one unit and its full funds together. A valid receipt, even for zero debit, or a request known to be unsent returns the unit. A replacement POST needs its own unit.

- A settled interruption or reroute without a receipt releases the funds and permanently consumes the unit. Other calls may continue while capacity remains.
- **Recovering an abandoned gateway hold pauses new gateway requests.** The ledger refunds the hold once and keeps the unit consumed. A successful reply missing its final receipt, an invalid or conflicting receipt, or usage above the limits also triggers a pause. The pause survives restarts.
- A pause or exhaustion blocks new gateway holds and returns HTTP 503 with retries disabled. The ledger checks available funds first, so insufficient balance can return 402 even when capacity is exhausted. Admitted calls can still settle.

`active` counts open gateway holds, `unresolved` counts permanently consumed units and `remaining` shows unused capacity. `rejected` counts ledger refusals for exhaustion or fault. If `fault` is set, close ingress, stop the relay and reconcile the ledger and dedicated key offline. Only after review may the ledger owner clear the fault or increase the cumulative ceiling. Preserve every consumed unit. There is no online reset.

### Restore or roll back safely

Close private ingress and stop the relay first. Upgrade or roll back the ledger, relay and client together. Start the matching ledger first. A compatible socket alone cannot confirm that recovery pauses are enforced. Keep the pilot closed on versions that lack recovery pauses, the allowance or output limits.

Backups retain aggregate counters, the gateway flag on open holds and current-session settlement outcomes. A new session clears live retry records. Snapshots contain no prompts, responses, provider receipts or raw keys.

Use [restore.sh](../../core/deploy/restore.sh) **in dry-run mode only** for a two-service pilot. `--apply` ignores `DB_PATH` and cycles three services, defaulting to the ordinary deployment. On a fully isolated three-service installation, verify `BALANCES_DB_PATH`, `PENDING_DB_PATH`, database owners and groups, `LEDGER_UNIT`, `PROXY_UNIT` and `PAYMENTS_UNIT` before applying. Applying a backup pauses a restored allowance. Raw copies lack this safeguard. Reconcile attempts since the snapshot and verify the counters and version compatibility before reopening.

### Run the client

Set `NULLSINK_STAGING_ORIGIN` to the private HTTPS origin and `NULLSINK_API_KEY` to the operator’s raw nullsink key on the client. Each command below submits a billable chat. Run one at a time when checking provider spend.

```sh
go run . -gateway                                 # buffered, default limit of 1,024
go run . -gateway -stream -max-output-tokens 256  # streamed, limit of 256
```

By default each command reads one catalog snapshot and the SDK selects and challenges a listed replica. The relay authenticates catalog and `.well-known` requests locally and sends no credentials upstream for these reads.

### Optional gateway selection

To let Tinfoil suggest a replica for the dedicated provider key before encryption, set `TINFOIL_SEALED_GATEWAY_PICK=1` on the isolated gateway relay, allow the exact private GET path `/sealed-gateway/replica-attestation` and add `-gateway-pick` to a `-gateway` command. This still submits a billable chat. The standalone `verify-gateway` command continues to check public catalog discovery only.

The relay replaces the operator credential with the dedicated Tinfoil key for the selection GET. It forwards the pinned model, fresh nonce, up to two excluded replicas and the SDK’s optional cache prefix. The SDK uses the same prefix for chat. The prefix can link requests with matching inputs in the same cache scope.

This example's short prompt sends no prefix. Each gateway CLI process uses a fresh SDK cache secret. To measure cache reuse, use one controlled client with a long repeated prefix and a stable secret per user or session. A change of replica can still cause a cache miss.

The client blocks timestamped selection locally to require the [SDK’s nonce fallback](https://github.com/tinfoilsh/tinfoil-go/blob/v0.18.3/internal/gateway/gateway.go#L611-L680). The SDK verifies the evidence against the nonce and pinned project before sending the prompt. A failed selection stops the command. Selection GETs place no holds.

The gateway can identify a replica by an [opaque routing label](https://github.com/tinfoilsh/tinfoil-go/blob/v0.18.3/internal/gateway/routed.go#L54-L57). The relay checks the project and remembers up to 64 labels in memory for this operator and model. A selection or a settled reroute can issue a label for five minutes. Proof requests, exclusions and chat must use the exact issued value. The relay never connects to a label. Catalog hostnames still require catalog membership.

After expiry, eviction or a relay restart, start a fresh client to select again. Check any prior chat outcome before sending another paid request.

To revert, omit `-gateway-pick`, remove the optional private GET path and unset `TINFOIL_SEALED_GATEWAY_PICK` on the relay.

### Choose a gateway output limit

The limit includes reasoning. A small limit can leave no visible answer. The Go client defaults to 1,024 and sends the same limit in the encrypted `max_completion_tokens` field and the `X-Nullsink-Max-Output-Tokens` header, including on a resealed retry. TLS protects the header in transit. The relay sees the limit and cannot compare it with the encrypted field.

Each gateway chat POST requires exactly one such header with a decimal integer from 1 through 1,024, without leading zeros. Missing or invalid limits and caller-supplied Tinfoil output, completion count or usage controls return HTTP 400 before a hold. The relay sends the ciphertext to the fixed gateway with the selected replica, pinned model, one completion and `X-Tinfoil-Max-Output-Tokens` set to the visible limit. [Tinfoil’s sidecar](https://github.com/tinfoilsh/inference/blob/v0.1.17/sidecar/headers.go#L95-L105) applies that limit in place of the encrypted one.

Older clients omit the required header. Older relays ignore it and can allow more output than requested. The router keeps its fixed limit.

### How the gateway pilot charges

Every forwarded POST reserves the same **$0.020275** for the full pilot limits, even at one output token. Actual usage determines the debit. If a receipt reports more output than requested, the relay refunds the entire hold and persists a gateway fault in the ledger.

The [model sidecar](https://github.com/tinfoilsh/inference/blob/v0.1.21/sidecar/main.go#L732-L760) reports `prompt`, `completion` and `total` when it has usage. It can also supply `cached_prompt_tokens` and `uncached_prompt_tokens` together. Starting with v0.1.21 it can include `model` without a price. If present, the model must match `gpt-oss-120b`.

For an encrypted HTTP 200, nullsink accepts these counts in a JSON response header or a final event stream trailer. A receipt with a model and no price must arrive exactly once. Prompt and completion counts must be positive, internally consistent and within the pilot limits. If the cache split is missing, every possible split must yield the same debit.

The relay pins the gateway route to `gpt-oss-120b`. [Tinfoil bills by the model header](https://github.com/tinfoilsh/inference/pull/7) that the relay sets. Nullsink trusts Tinfoil for the counts outside the encrypted body and applies its committed rate card. Compare the debit with the dedicated key’s actual spend to detect pricing drift.

The router still requires a matching model and `cost_usd`. If the gateway supplies any price or fee field, the same checks apply. A partial quote, unknown field, mismatched model or conflicting report releases the hold and pauses the pilot.

The streaming example displays the reply as it arrives, then waits for HTTP end-of-stream before reading the balance. A provider can send its billing trailer after the SSE `[DONE]` event. A client that closes at that event can interrupt settlement.

The gateway CLI sends one initial POST and allows at most one replacement. On a valid HTTP 412, the relay settles the first attempt before returning a replacement. A catalog request can switch only to another listed host. A request using a routing label can switch only to another gateway-issued label. The SDK verifies that replica and reseals the request. A second 412 ends the command. For bounded batches, keep an independent staging gate that limits POSTs across commands and clients.

The relay counts a reroute without a receipt as `sealed-refund:gateway_reroute`. Tinfoil can still bill an interrupted request up to the output limit. Check the isolated key’s spend against relay debits for the same window and confirm zero open holds. To disable the gateway, close private ingress and stop the dedicated relay.

## Checking sealed pilot totals

Set `PROXY_UNIT` to the dedicated relay’s systemd unit and read its journal after a metrics flush.

```sh
journalctl -u "${PROXY_UNIT:?}" --since '2 hours ago' --no-pager --grep='^\[metrics\].*sealed[:-]'
```

- `sealed:dispatched=N` counts attempts to send a funded request to Tinfoil. A transport failure can count before the provider receives the request.
- `sealed:reported=N` counts ledger-confirmed settlements with a valid provider report, including zero-cost reports. The accompanying `sealed:debited-microusd=N` sums the actual prepaid debits after the hold cap. One million microdollars is one US dollar.
- `sealed-refund:<reason>=N` counts confirmed full refunds with unknown provider cost. `sealed-trailer:duplicate-pair=N` counts accepted identical trailer pairs. Each such pair contributes one reported settlement.

The proxy aggregates these fields in memory across sealed traffic, without keys, request IDs or message content. It flushes active windows hourly by default (`METRICS_FLUSH_MS`) and on graceful shutdown. Dispatch and settlement can fall in different windows, and a crash can lose the unflushed counts. Sum each field across the pilot’s windows. Compare the debit total with the prepaid key’s balance change and check provider spend separately for the pilot’s dedicated Tinfoil key.
