# nullsink

Prepaid access to AI model APIs with no account required.

- Website: <https://nullsink.is>
- API reference: <https://nullsink.is/api/>
- Models and prices: <https://nullsink.is/models/>
- Trust and privacy: <https://nullsink.is/trust/>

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

Providers: Anthropic, OpenAI, and Tinfoil. Payment methods: Monero, Bitcoin, and
Bitcoin Lightning (beta). See [Fund](https://nullsink.is/fund/) for current availability.

## Development

[GitHub](https://github.com/nullsink/nullsink) is the canonical repository. Use
[GitHub Issues](https://github.com/nullsink/nullsink/issues) for new bugs and feature
requests, and [report vulnerabilities privately](SECURITY.md). See
[Contributing](CONTRIBUTING.md) for clone instructions, checks and pull requests.

[Earlier GitLab discussions](CONTRIBUTING.md#open-work-on-gitlab) and
[GitLab releases](https://gitlab.com/c99e/nullsink/-/releases) remain available at
their original links.

AGPL-3.0-or-later. See [LICENSE](LICENSE), [SECURITY.md](SECURITY.md), and
[TRADEMARK.md](TRADEMARK.md).
