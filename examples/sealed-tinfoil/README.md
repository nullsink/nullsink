# Sealed Tinfoil chat on staging

This Go client makes one buffered chat request to an enabled nullsink staging relay. It verifies the Tinfoil router on the customer device, encrypts the prompt with the verified enclave key and sends it through `/sealed/v1/chat/completions`. The client decrypts and prints the reply. It needs network access to the staging relay and Tinfoil's verification infrastructure.

From this directory, use Go 1.27.3 or newer. Set `NULLSINK_STAGING_ORIGIN` to the relay's HTTPS origin and supply the allowlisted operator credential in `NULLSINK_API_KEY` through your environment. Run the example with

```sh
go run .
```

The staging operator funds this transport pilot directly through Tinfoil. Prepaid ledger settlement belongs to the next phase. In the staging proxy environment, configure `TINFOIL_API_KEY` and set `TINFOIL_SEALED_OPERATOR_KEY_HASH` to the lowercase SHA-256 hex digest of a dedicated random operator key. Give the client only that operator key.

The example uses a fixed synthetic prompt. It declines redirects and disables automatic inference retries. A proxy restart can interrupt a reply. Start a fresh client for the next operator test if the enclave key rotates.
