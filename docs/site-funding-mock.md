# Static Site Funding Mock

The Astro site includes an opt-in development backend for testing `/fund` without a wallet, blockchain node, payment poller, or live balance service.

## Start it

From `site/` in the static-site worktree:

```sh
bun run dev:fund-mock -- --host 127.0.0.1 --port 4321
```

Open:

- `http://127.0.0.1:4321/fund/` for the real funding UI.
- `http://127.0.0.1:4321/__fund-mock/` for the development controller.

The normal `bun run dev` command has no mock backend and continues to fail closed when the live endpoints are absent.

## Boundary

- The mock is loaded only for `astro dev` when `FUND_MOCK=1`, which is set by `dev:fund-mock`. `astro build` refuses the mock path even if that environment variable is accidentally present.
- Mock mode relaxes Astro's development-only trailing-slash redirect so the real extensionless API paths reach the middleware. Normal development and production builds retain `trailingSlash: "always"`.
- It is an Astro/Vite development-server plugin. It is not a page, endpoint, or module in the static production build.
- It makes no outbound requests and keeps orders only in process memory.
- Restarting the development server clears every order.
- Every response carries `x-nullsink-fund-mock: 1` and `cache-control: no-store`.
- Quote addresses begin `MOCK_ONLY_DO_NOT_PAY_`. Wallet links use the production `monero:` or `bitcoin:` scheme so the real client contract is exercised, but their deliberately invalid mock address cannot be paid.
- The controller shows mock order labels, never bearer keys or full key hashes.

## What it exercises

The browser still runs the production `/fund` code and makes the same relative requests:

| Request | Mock behavior |
| --- | --- |
| `GET /rails` | Active mock rails and purchase limits |
| `POST /buy` | Validated hash-only quote request and unmistakably fake payment data |
| `POST /order-status` | Waiting, partial, confirming, finalizing, or closed state |
| `GET /balance` | Raw-key header hashed in the mock to locate the corresponding order |

The controller can force successful states as well as expired quotes, unavailable services, rate limiting, and a malformed status response. The automatic scenario reaches credited/closed in about 11 seconds; press **Check now** because the production UI deliberately polls slowly.

The intentionally public existing-key fixture is printed in the controller and starts with a `$7.50` balance. It must never be used outside the local mock.

## What it does not prove

The mock does not test wallet RPC, exchange-rate sources, chain detection, confirmation depth, settlement jobs, process separation, or deployment routing. Those remain Increment 5 production-like smoke tests. The mock validates browser orchestration and its HTTP contract only.
