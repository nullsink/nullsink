# nullsink

An anonymous, account-less metered reverse proxy for Anthropic and OpenAI, paid in
Monero or Bitcoin. Mint a bearer key in your browser,
fund it on-chain, and call it from the official Anthropic/OpenAI SDKs by overriding the
base URL. No account, no IP, no request logs.

Two Bun + TypeScript workspaces:

| Package | What it is |
| --- | --- |
| [`core/`](core/) | The metered proxy, payment rails, billing ledger, read-only operator CLI, and box deploy machinery. Zero runtime dependencies. |
| [`site/`](site/) | The terminal-modernist static site, funding flow, model catalogue, API docs, and legal pages (Astro). |

## Connect a client

nullsink mirrors two wire formats, so a stock SDK or agent works once you change the base URL and key:

- **Anthropic Messages** — `POST /v1/messages`, `x-api-key`, serves Claude. Base URL is the **root** `https://nullsink.is` (the SDK/CLI appends `/v1/messages`).
- **OpenAI-compatible** — `POST /v1/chat/completions` + `/v1/responses`, `Authorization: Bearer`, serves OpenAI and Tinfoil open-weight models. Base URL is `https://nullsink.is/v1`.

Full wire reference: <https://nullsink.is/api>. Model ids and prices: <https://nullsink.is/models>.

**Every request must set a max output tokens** — `max_tokens` (Anthropic) or `max_completion_tokens` (OpenAI) — or it's rejected with `max_tokens_required`.

### Claude Code

```sh
export ANTHROPIC_BASE_URL=https://nullsink.is       # root; the CLI appends /v1/messages
export ANTHROPIC_AUTH_TOKEN=0sink_YOUR_KEY          # AUTH_TOKEN, not API_KEY — a logged-in subscription shadows API_KEY
export ANTHROPIC_MODEL=claude-opus-4-8
claude
```

### Hermes agent

OpenAI-compatible custom endpoint ([Hermes docs](https://hermes-agent.nousresearch.com/docs/integrations/providers#general-setup)):

```sh
hermes model              # choose "Custom endpoint"
#   base url   https://nullsink.is/v1
#   api key    0sink_YOUR_KEY
#   model      gpt-5.5
hermes chat -q "hello"
```

### OpenClaw

OpenClaw ([docs](https://docs.openclaw.ai/concepts/model-providers#providers-via-modelsproviders-custombase-url)) speaks both formats — add one provider per format in `~/.openclaw/openclaw.json`.

OpenAI-compatible (OpenAI + open-weight):

```json5
{
  models: {
    providers: {
      nullsink: {
        baseUrl: "https://nullsink.is/v1",
        apiKey: "0sink_YOUR_KEY",
        api: "openai-completions",
        models: [{ id: "gpt-5.5", name: "gpt-5.5", reasoning: true }],
      },
    },
  },
  agents: { defaults: { model: { primary: "nullsink/gpt-5.5" } } },
}
```

Anthropic (Claude):

```json5
{
  models: {
    providers: {
      "nullsink-claude": {
        baseUrl: "https://nullsink.is",              // root — the client appends /v1/messages
        apiKey: "0sink_YOUR_KEY",
        api: "anthropic-messages",
        models: [
          {
            id: "claude-opus-4-8",
            name: "claude-opus-4-8",
            reasoning: true,
            thinkingLevelMap: { xhigh: "max" },
            compat: { forceAdaptiveThinking: true }, // REQUIRED for a custom Claude reasoning provider
          },
        ],
      },
    },
  },
  agents: { defaults: { model: { primary: "nullsink-claude/claude-opus-4-8" } } },
}
```

### Pi

Pi ([docs](https://pi.dev/docs/latest/custom-provider)) — the same two providers in `~/.pi/agent/models.json`.

OpenAI-compatible:

```json
{
  "providers": {
    "nullsink": {
      "baseUrl": "https://nullsink.is/v1",
      "api": "openai-completions",
      "apiKey": "0sink_YOUR_KEY",
      "models": [{ "id": "gpt-5.5", "reasoning": true }]
    }
  }
}
```

Anthropic (Claude):

```json
{
  "providers": {
    "nullsink-claude": {
      "baseUrl": "https://nullsink.is",
      "api": "anthropic-messages",
      "apiKey": "0sink_YOUR_KEY",
      "models": [
        {
          "id": "claude-opus-4-8",
          "name": "claude-opus-4-8",
          "reasoning": true,
          "thinkingLevelMap": { "xhigh": "max" },
          "compat": { "forceAdaptiveThinking": true }
        }
      ]
    }
  }
}
```

### Open WebUI

[Open WebUI](https://github.com/open-webui/open-webui) reaches gpt-5.5 and the open-weight models through an OpenAI connection — ⚙️ **Admin Settings → Connections → OpenAI → ＋ Add Connection** (URL `https://nullsink.is/v1`, key `0sink_YOUR_KEY`), or by env:

```sh
ENABLE_OPENAI_API=true
OPENAI_API_BASE_URLS=https://nullsink.is/v1
OPENAI_API_KEYS=0sink_YOUR_KEY
```

Claude rides a bundled pipe function. Full walkthrough — connection, pipe install, model-picker cleanup, troubleshooting: **[docs/openwebui.md](docs/openwebui.md)**.

### Gotchas

- A **reasoning** model needs `reasoning: true` on its entry, or the client treats it as non-reasoning and the thinking controls never appear.
- A **custom Claude** reasoning provider must set `compat.forceAdaptiveThinking: true`, or Opus 4.8 rejects the request with `thinking.type 'enabled' is not supported`. Built-in Claude models set this automatically; a custom nullsink provider does not.
- Anthropic-format base URL is the **root** (`https://nullsink.is`); OpenAI-format is `https://nullsink.is/v1`. Getting this wrong doubles the path (`/v1/v1/messages`).

## Docs

- [docs/architecture.md](docs/architecture.md) — how the pieces fit together
- [docs/architecture-roadmap.md](docs/architecture-roadmap.md) — shipped topology, the next app-box boundary, and its implementation gates
- [docs/trust-model.md](docs/trust-model.md) — the privacy and money-safety guarantees (and what's *not* covered)
- [docs/billing-model.md](docs/billing-model.md) — pricing, holds, settlement, no-overdraft

## Develop

Requires [Bun](https://bun.sh) 1.3.14 (the version CI builds and tests with).

```sh
bun install        # one hoisted node_modules + one root bun.lock for both packages

bun run dev        # run workspace dev tasks; core services can also run individually from core/
bun run typecheck  # type-check every workspace
bun run test       # run every workspace test suite
bun run test:e2e   # build the site, then run its opt-in Chromium + axe gate
bun run lint       # shellcheck deploy scripts + validate/fmt the Caddyfile (needs shellcheck + caddy)
bun run build      # core service binaries plus the canonical static site
bun run build:nsk  # read-only nsk operator binary
bun run financial-report -- report-YYYYMMDDTHHMMSSZ.json
```

Target one package with `bun --filter`, e.g. `bun --filter './site' dev`. The local funding backend is
available through `bun --filter './site' dev:fund-mock`; it is never emitted by a production build.
Install Chromium once with `bunx playwright install chromium` before the local browser gate; CI installs its
own pinned browser and runs that gate separately.

Install the pre-push hook for the fast typecheck and package-test subset of CI:

```sh
git config core.hooksPath .githooks
```

## Deploy

Boxes run only verified release artifacts — no source, no Bun on the box. Merging the generated
`chore(main): release` merge request runs the release job in `.gitlab-ci.yml`, creates the versioned git tag,
and publishes the self-contained linux-x64 artifacts as a GitLab Release:

- **`nullsink-ledger-linux-x64`** — the ledger trust domain: balances, holds, sessions, and applied credits.
- **`nullsink-proxy-linux-x64`** — the stateless proxy trust domain: metered `/v1` forwarding and `/balance`.
- **`nullsink-payments-linux-x64`** — the payments trust domain: `/buy`, the pay rails, and the settlement poller.
- **`nsk-linux-x64`** — optional read-only live balances and financials.
- **`deploy-<tag>.tar.gz`** — the app deploy tree (app-only systemd units, Caddyfile, deploy + backup scripts); it physically excludes the node-box bundle.
- **`nullsink-node-box-<tag>.tar.gz`** — standalone Bitcoin Core node day-two tooling; never installed on the app box.
- **`nullsink-ui-<tag>.tar.gz`** — the canonical static site (`site/dist`), including Fund, Models, API docs,
  Privacy, Terms, and the shared launch shell; Caddy serves it at the edge.
- **`SHA256SUMS`** — checksums over the seven artifacts; the box verifies with `sha256sum -c` before installing.
- **`SHA256SUMS.sigstore.json`** — GitLab OIDC/Sigstore signature bundle for authenticating the checksum manifest off-box.

On a box, `core/deploy/deploy.sh <tag>` fetches and checksum-verifies those artifacts,
atomically swaps all three binary symlinks in lockstep plus the UI symlink, refreshes the
systemd units and Caddy config, restarts them as one ordered transaction, and health-gates ledger readiness
plus both HTTP `/healthz` endpoints—rolling all symlinks back together if the release is unhealthy.
It deliberately does **not** install or upgrade Bitcoin Core, Monero, or `tinfoil-proxy`.
First-time app bootstrap remains `core/deploy/setup.sh` until the planned Ansible replacement is proven.
The node bundle has day-two upgrade and credential-rotation tools; declarative fresh-node provisioning is
tracked in issue #162.

## License

AGPL-3.0-or-later — see [LICENSE](LICENSE) (each package carries a copy). As a hosted
network service, AGPL §13 applies: run a **modified** nullsink for others and you must
offer them your source.

See [TRADEMARK.md](TRADEMARK.md) for the name and marks.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
Report security issues privately via [SECURITY.md](SECURITY.md).
