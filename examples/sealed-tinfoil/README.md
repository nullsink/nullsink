# Sealed Tinfoil chat on staging

This Go client makes one buffered chat request through `/sealed/v1/chat/completions`. It verifies Tinfoil on the operator’s device, encrypts a synthetic prompt and decrypts the reply. It reads the key’s prepaid balance before the call and after settlement, then prints the reply and the change in balance.

1. Fund a dedicated key on staging. In the staging proxy environment, set `TINFOIL_SEALED_OPERATOR_KEY_HASH` to the lowercase SHA-256 hex digest of this key and configure the provider credential in `TINFOIL_API_KEY`.
2. On the client, set `NULLSINK_STAGING_ORIGIN` to the relay’s HTTPS origin and `NULLSINK_API_KEY` to the funded operator key. Keep the key idle during the test so the balance change measures this single call.
3. From this directory, run the example with Go 1.27.3 or newer. The client needs network access to the staging relay and Tinfoil’s verification infrastructure.

```sh
go run .
```

The relay reserves credit before sending the request. It charges provider-reported usage and releases the remaining credit. If the connection ends without a usable report, the relay releases the full hold. An interrupted call can still incur provider costs for the staging operator. The client declines redirects and disables automatic inference retries.

A conflicting report, unexpected fee, price mismatch or breached token limit pauses sealed admission for this proxy process. Investigate before restarting the proxy to resume. Use one tool-free test call at a time because Tinfoil’s per-generation limits allow additional hosted work.
