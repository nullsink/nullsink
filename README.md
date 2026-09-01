# nullsink

Anonymous, accountless access to AI model APIs, prepaid with Bitcoin or Monero.

- Website: <https://nullsink.is>
- API reference: <https://nullsink.is/api>
- Models and prices: <https://nullsink.is/models>

## Connect a client

| Integration | Base URL |
| --- | --- |
| Anthropic Messages API | `https://nullsink.is` |
| OpenAI Chat Completions and Responses APIs | `https://nullsink.is/v1` |
| Claude Code | `ANTHROPIC_BASE_URL=https://nullsink.is` |
| Hermes, OpenClaw, Pi, and Open WebUI | OpenAI-compatible endpoint above |

Anthropic-format clients use `x-api-key`. OpenAI-compatible clients use
`Authorization: Bearer`. Every request must set a maximum output-token limit.

Open WebUI can reach Claude through the bundled
[Anthropic pipe](integrations/openwebui/anthropic_pipe.py).

Providers: Anthropic, OpenAI, and Tinfoil. Payment rails: Bitcoin and Monero.

AGPL-3.0-or-later. See [LICENSE](LICENSE), [SECURITY.md](SECURITY.md), and
[TRADEMARK.md](TRADEMARK.md).
