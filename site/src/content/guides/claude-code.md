---
title: Use Claude Code with Monero
description: Pay for Claude Code with Monero using prepaid API credit. Fund an API key without a nullsink account, save your settings, and run your first coding task.
topic: Coding agents
cover:
  src: ../../assets/guides/claude-code-cover.png
  alt: Two abstract figures in cobalt, cream and black, with hands adjusting a bright yellow necktie.
publishedAt: 2026-09-05
updatedAt: 2026-09-15
testedWith: Claude Code 2.1.260 · macOS 26.6.2 · Sonnet 4.6
draft: false
---

Pay for Claude Code usage with Monero using a prepaid nullsink API key. This guide shows you how to fund it, connect Claude Code, and run your first task. No nullsink account or card is required; Anthropic still receives your prompts.

[Fund a key](/fund/) · [Already funded? Connect Claude Code](#connect-claude-code)

## Before you start

You need [Claude Code installed](https://code.claude.com/docs/en/quickstart), a Monero wallet, and <mark>somewhere safe to keep your nullsink key</mark>. This is metered API usage, billed from your prepaid balance, separately from a Claude subscription.

At verification, nullsink accepted $2–$100 of API credit per top-up with a 10% funding fee. For example, $5 of credit costs $5.50 worth of XMR, before your wallet's network fee. That is a calculation from the live funding settings; checkout supplies the actual XMR amount and payment deadline. See [current models and prices](/models/).

## Fund your key

1. Open [Fund](/fund/). Choose the amount of API credit and **Monero** as the payment method, then review the service fee and funding rules.
2. Accept the terms and select **Create key**. Save the API key somewhere private and confirm that you saved it; anyone with it can spend its balance, and nullsink cannot recover it.
3. Select **Request payment address**. Send the quoted XMR amount once to the address shown, before the payment deadline.
4. Wait for confirmation and credit delivery. Continue when the funding page shows your available balance.

If you already have an API key, enter it in **Existing key** before choosing your funding details. You can then request a quote for that key without creating a new one. Use a fresh quote for every top-up.

The live Monero setting was **10 confirmations** when checked. Use the requirement shown at checkout, and do not send another payment because the first is still confirming. You can install and configure the client while you wait.

## Connect Claude Code

Save the connection settings once, and future terminal sessions only need `claude`.

Open `~/.claude/settings.json` in your editor, creating the directory and file if they do not exist. Add the following settings, replacing the placeholder with your saved nullsink key. If the file already contains settings, merge these entries into its existing `env` object.

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://nullsink.is",
    "ANTHROPIC_AUTH_TOKEN": "PASTE_YOUR_NULLSINK_KEY",
    "ANTHROPIC_MODEL": "claude-sonnet-4-6"
  }
}
```

| Connection setting | Purpose |
|---|---|
| `ANTHROPIC_BASE_URL` | Sends inference requests through nullsink. Use this URL **without `/v1`**. |
| `ANTHROPIC_AUTH_TOKEN` | Authenticates requests using your prepaid key. |
| `ANTHROPIC_MODEL` | Selects the model used in our test. The URL and credential establish the connection; this pins the model. |

These user settings apply to the CLI across projects and survive terminal restarts. The key is stored locally in plaintext; keep this file private and outside your project repository. If you already configured another gateway or credential, remove the conflicting connection settings. [Claude Code gateway configuration](https://code.claude.com/docs/en/llm-gateway-connect#set-in-a-settings-file)

> [!TIP]
> **Prefer to keep nullsink separate from another Claude setup?**
>
> Save the same JSON at `~/.claude-nullsink/settings.json` instead. Add this alias to `~/.zshrc` for Zsh, or the startup file your Bash terminal reads, commonly `~/.bashrc`:
>
> ```sh
> alias claude-nullsink='CLAUDE_CONFIG_DIR="$HOME/.claude-nullsink" claude'
> ```
>
> Open a new terminal, then use `claude-nullsink` wherever this guide says `claude`. This keeps nullsink's local settings and session history in a separate profile. [Configuration directory reference](https://code.claude.com/docs/en/env-vars)

## Optional settings

The connection above works independently of these choices. Add any settings you want **inside the same `env` object**, using the string values shown, before launching Claude.

For client privacy controls:

| Variable | Value | Effect |
|---|---|---|
| `DISABLE_TELEMETRY` | `"1"` | Opts out of usage telemetry; also disables feature-flag fetching and features that depend on it. |
| `DISABLE_ERROR_REPORTING` | `"1"` | Opts out of client error reporting. |

These controls do not hide prompts or code sent for inference. To restore the client's defaults later, remove the entries; setting either to `"0"` still opts out. [Claude Code data usage](https://code.claude.com/docs/en/data-usage)

For model behavior and local integrations:

| Variable | Example value | When to use it |
|---|---|---|
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `"claude-haiku-4-5-20251001"` | Pin the helper model used in our test. Background helpers also consume credit. |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | `"2048"` | Limit output for most requests during a small first task. This is not a session spending cap; a low limit can cut answers short. |
| `MAX_THINKING_TOKENS` | `"0"` | Turn off thinking for the tested Sonnet setup. Leave the default for normal reasoning; behavior differs across models and providers. |
| `CLAUDE_CODE_AUTO_CONNECT_IDE` | `"false"` | Prevent automatic connection to an IDE. |

These are optional client settings, not nullsink requirements. [Environment variable reference](https://code.claude.com/docs/en/env-vars)

## Run your first task

Open a terminal in a project you want Claude to inspect and run:

```sh
claude
```

On first launch, choose a terminal theme, continue past the client notices, and approve access to the project you opened. Our fresh-profile test reached the session without a Claude account login.

Inside Claude Code, enter:

```text
/status
```

Check these fields, observed in the verified session:

```text
Auth token:          ANTHROPIC_AUTH_TOKEN
Anthropic base URL:  https://nullsink.is
Model:               claude-sonnet-4-6
```

Press Escape to return to the prompt. Start with something useful and small:

> Read this project's README and build configuration. Explain how to run its tests and identify the command I should try first. Do not change files or run commands.

Review its answer, then ask for a small change you can verify yourself. Run the relevant tests after reviewing the change.

## Check your balance and return

Use the same key on [Fund](/fund/) to check your balance or buy more credit. Compare balances after the task finishes. If other sessions use the key, their charges are included too.

In our production test, Claude fixed a small Python function, all three tests passed independently, and a resumed conversation explained the fix. Those two turns consumed about **$0.06** of credit using limited tools and output. A separate interactive file-reading check consumed about **$0.13**. These are measured examples, not quotes: client instructions, tools, model, caching and repository context all affect cost.

nullsink reserves credit before a request and returns the unused part when it settles. A positive balance can still be too small for the next reservation. [Billing details](/api/#billing)

Enter `/exit` to leave Claude. Next time, open your project and run `claude` again, or `claude-nullsink` if you chose the separate profile. <mark>You do not need to re-enter the settings or key.</mark>

To undo the default setup, remove the nullsink connection entries from your user settings and restart Claude. For the separate profile, use your ordinary `claude` command to return to your usual setup. Shell exports alone last only for their terminal session; this guide saves settings so they persist.

## Troubleshooting

| Symptom | Next step |
|---|---|
| Payment detected, credit still unavailable | Let confirmation and delivery finish; check the existing payment. Do not pay again to resolve a pending state. |
| Login prompt, wrong base URL or wrong model | Check the settings file for the profile you launched and restart. Settings-file `env` values can override shell exports; remove conflicting gateway settings. |
| Invalid key or `conflicting_credentials` | Check the saved key and remove conflicting credentials. Send one of `x-api-key` or `Authorization: Bearer`, or the same key in both. Different keys are rejected with HTTP 400. |
| Model unavailable | Check the [current catalog](/models/) and use a full model ID. Availability can change. |
| Insufficient balance | Let other active requests finish, reduce maximum output tokens, or add credit. The upfront hold can exceed the final charge; see [why credit can be insufficient](/api/#insufficient-balance). |
| Unsupported option or server tool | Return to the basic local-tool workflow. nullsink rejects Anthropic's fee-bearing server-side web-search/code-execution tools and some premium options. See [API behavior](/api/#behavior). |

For customization problems, `claude --safe-mode` temporarily disables hooks, plugins and project instructions. It is a troubleshooting option, not a connection requirement. Avoid `--setting-sources ''` with this guide: it skips the user settings you just saved. [Gateway troubleshooting](https://code.claude.com/docs/en/llm-gateway-connect)

## What this setup keeps private

nullsink requires no identity-bearing account. It receives the request in memory and forwards the content to Anthropic, including code read by Claude's tools. Identifiers in content or metadata can still reach the provider. See the [trust model](/trust/) for who can see what and the [Privacy Policy](/privacy/) for stored records and retention.

Claude Code stores local session records. Telemetry opt-outs do not change Anthropic's inference retention or guarantee that every client connection goes through nullsink; updates and integrations can make their own connections. [Claude Code data usage](https://code.claude.com/docs/en/data-usage)

We verified terminal use, ordinary file/test tools, streaming and a resumed conversation with an existing funded key. We did not make or time a new Monero payment. The production test used isolated client profiles; the persistent-settings method above follows Claude Code's documented configuration.

Open your project, connect Claude Code, and start with one small task. If you need help, contact [admin@nullsink.is](mailto:admin@nullsink.is) with your client version, model and redacted error text. Keep your API key and private source code out of support messages.
