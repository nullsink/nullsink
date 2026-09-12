---
title: Pay for AI API access with Bitcoin Lightning
description: Lightning funding is coming to nullsink in beta. Pay an invoice, add prepaid credit, and use it with your existing tools.
kind: update
topic: Payments
cover:
  src: ../../assets/guides/bitcoin-lightning-cover.png
  alt: A diver in a black swimsuit leaping from a yellow board into a cobalt blue pool.
# Draft for review. Confirm customer activation and the actual publication date.
publishedAt: 2026-09-12
draft: true
---

Lightning adds another way to fund the same prepaid API balance, alongside Monero and on-chain Bitcoin. If you already use nullsink, you keep your key and client settings. If you are starting fresh, you can create a key without a nullsink account or card.

## From a Lightning wallet to API credit

Once Lightning checkout is enabled, the flow is:

1. Open [Fund](/fund/), create or reuse a key, and save it somewhere safe.
2. Choose **Bitcoin Lightning** and the amount of API credit; review the quoted payment amount and service fee.
3. Scan or open the invoice in your Lightning wallet and pay it once, before it expires; your wallet may also charge a routing fee.
4. Wait for the funding page to confirm that credit has reached your balance, then use your key as usual.

Use a Lightning wallet for the invoice; it is not an on-chain Bitcoin address. If a payment is still processing, check its status instead of sending another payment. An expired unpaid invoice needs a fresh quote.

The balance pays for metered API usage across [supported models](/models/). It does not purchase a flat-rate subscription. To put it to work, follow the connection steps in our [Claude Code guide](/guides/claude-code/#connect-claude-code) or send a request using the [API documentation](/api/).

## What beta means

Start with a small amount. Lightning availability depends on our ability to receive payments, and checkout can be temporarily unavailable. The funding page shows the current options, amounts, and payment deadline.

The payment method does not change the inference privacy boundary: nullsink processes your request and sends it to the selected model provider. Paying through Lightning does not make prompts invisible to that provider; see [Privacy](/privacy/).

[Open Fund](/fund/) · [Connect Claude Code](/guides/claude-code/#connect-claude-code)
