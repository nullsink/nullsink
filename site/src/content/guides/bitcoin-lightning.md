---
title: Pay for AI API access with Bitcoin Lightning
description: Lightning funding is now available on nullsink in beta. Pay an invoice, add prepaid credit, and use it with your existing tools.
kind: update
topic: Payments
cover:
  src: ../../assets/guides/bitcoin-lightning-cover.png
  alt: A diver in a black swimsuit leaping from a yellow board into a cobalt blue pool.
publishedAt: 2026-09-12
updatedAt: 2026-09-15
draft: false
---

Lightning adds another way to fund the same prepaid API balance, alongside Monero and on-chain Bitcoin. If you already use nullsink, you keep your key and client settings. If you are starting fresh, you can create an API key without a nullsink account or card.

## From a Lightning wallet to API credit

To fund your key with Lightning:

1. Open [Fund](/fund/). Choose the amount of API credit and **Bitcoin Lightning**; review the service fee and funding rules.
2. Accept the terms and select **Create key**. Save the API key somewhere private and confirm that you saved it; anyone with it can spend its balance, and nullsink cannot recover it.
3. Select **Request Lightning invoice**. Scan or open the invoice in your Lightning wallet and pay it once, before it expires; your wallet may also charge a routing fee.
4. Wait for the funding page to confirm that credit has reached your balance, then use your key as usual.

If you already have an API key, enter it in **Existing key** before choosing your funding details. You can then request an invoice for that key without creating a new one.

Use a Lightning wallet for the invoice; it is not an on-chain Bitcoin address. If a payment is still processing, check its status instead of sending another payment. An expired unpaid invoice needs a fresh quote.

The balance pays for metered API usage across [supported models](/models/). It does not purchase a flat-rate subscription. To put it to work, follow the connection steps in our [Claude Code guide](/guides/claude-code/#connect-claude-code) or send a request using the [API documentation](/api/).

## What beta means

Start with a small amount. Lightning availability depends on our ability to receive payments, and checkout can be temporarily unavailable. The funding page shows the current options, amounts, and payment deadline.

The payment method does not change the inference privacy boundary: nullsink processes your request and sends it to the selected model provider. Paying through Lightning does not make prompts invisible to that provider; see the [trust model](/trust/) and [Privacy Policy](/privacy/).

[Open Fund](/fund/) · [Connect Claude Code](/guides/claude-code/#connect-claude-code)
