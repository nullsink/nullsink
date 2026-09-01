import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import {
  cssRule,
  pageScriptPattern,
  readSiteText,
  scriptSources,
  siteFile,
} from "./helpers/static-output.mjs";

const fundSourcePaths = [
  "src/scripts/fund.ts",
  "src/scripts/fund-copy.ts",
  "src/lib/fund/presentation.ts",
];
const fundCssPaths = [
  "src/styles/pages/fund/foundation.css",
  "src/styles/pages/fund/setup.css",
  "src/styles/pages/fund/payment.css",
  "src/styles/pages/fund/result.css",
  "src/styles/pages/fund/responsive.css",
];

async function aggregateSources(paths) {
  return (await Promise.all(paths.map(readSiteText))).join("\n");
}

test("the funding route preserves the money-safe controller contract", async () => {
  const html = await readSiteText("dist/fund/index.html");
  const shellCss = await readSiteText("src/styles/terminal-shell.css");
  const fundCssEntry = await readSiteText("src/styles/pages/fund.css");
  const fundCss = await aggregateSources(fundCssPaths);
  const fundSource = await aggregateSources(fundSourcePaths);
  const source = scriptSources(html)[0];

  for (const path of fundCssPaths) {
    const importPath = path.replace("src/styles/pages/", "./");
    assert.ok(fundCssEntry.includes(`@import "${importPath}";`), `${importPath} is not imported by fund.css`);
  }
  assert.ok(source, "the page-scoped funding module is missing");
  assert.match(source, pageScriptPattern("fund"));
  assert.match(html, /Before you fund/);
  assert.match(html, /<span class="rule-highlight rule-highlight--danger">Crypto payments are final<\/span> and generally non-refundable\./);
  assert.match(html, /<span class="rule-emphasis">Credit is for API use only<\/span>; it cannot be cashed out or moved to another key\./);
  assert.match(html, /Each address is single-use; <span class="rule-emphasis">pay the full quoted amount in one transaction<\/span>\./);
  assert.match(html, /<span class="rule-highlight rule-highlight--danger">Lose your key and you lose access to the credit<\/span>\./);
  assert.match(html, /Confirmation time varies by coin and network conditions\./);
  assert.equal(html.match(/rule-highlight--danger/g)?.length, 2, "only irreversible funding warnings should use the danger highlight");
  assert.doesNotMatch(html, /Arrow keys switch|terminal-rail-instructions/);
  assert.match(html, /data-rail-field aria-describedby="terminal-rail-hint"/);
  assert.match(html, /data-key-input type="password"/);
  assert.match(html, /data-existing-key-toggle[^>]*aria-pressed="false" disabled>Show key<\/button>/);
  assert.match(html, /class="fund-field__optional">optional<\/small>/);
  assert.match(html, /data-generated-key aria-label="Your key, hidden"/);
  assert.match(html, /data-toggle-key[^>]*>Show key<\/button>/);
  assert.match(html, /data-amount-limits hidden>[\s\S]*?data-amount-min[\s\S]*?data-amount-max/);
  assert.match(html, /class="fund-field__limit"><span>MIN<\/span>/);
  assert.match(html, /class="fund-field__limit"><span>MAX<\/span>/);
  assert.doesNotMatch(html, /\[MIN\]|\[MAX\]/);
  assert.match(html, /id="terminal-amount"[\s\S]*?aria-describedby="terminal-amount-hint"/);
  assert.match(html, /id="terminal-amount-hint"[^>]*data-amount-hint/);
  assert.match(html, /data-rail-options aria-busy="true"/);
  assert.doesNotMatch(html, /fund-overview|data-fund-overview|Live funding capabilities/);
  assert.match(html, /<output[^>]*id="terminal-amount-hint"[^>]*data-amount-hint[^>]*for="terminal-amount"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
  assert.match(html, /data-price-fee-group>[\s\S]*?<strong data-price-fee>Loading…<\/strong>/);
  assert.match(html, /data-price-total-group>[\s\S]*?data-price-total>—/);
  assert.match(html, /data-price-message hidden/);
  const amountModulePosition = html.indexOf('class="fund-field fund-field--amount"');
  const amountOutputPosition = html.indexOf("data-amount-hint", amountModulePosition);
  const railFieldPosition = html.indexOf("data-rail-field", amountOutputPosition);
  assert.ok(amountModulePosition >= 0 && amountModulePosition < amountOutputPosition && amountOutputPosition < railFieldPosition,
    "the amount, price preview, and rail chooser must retain their readable order");
  assert.match(html, /data-amount-presets hidden>[\s\S]*?class="sr-only">Preset credit amounts<\/span>[\s\S]*?role="group" aria-labelledby="terminal-amount-presets-label"/);
  assert.match(html, /data-terms-input type="checkbox" form="terminal-setup-form"/);
  const fundingRulesPosition = html.indexOf('class="funding-rules"');
  const termsInputPosition = html.indexOf("data-terms-input", fundingRulesPosition);
  const setupFormPosition = html.indexOf('id="terminal-setup-form"');
  assert.ok(fundingRulesPosition >= 0 && fundingRulesPosition < termsInputPosition && termsInputPosition < setupFormPosition,
    "terms consent must follow the summarized rules while remaining associated with the setup form");
  assert.doesNotMatch(html, /data-rail-select|<select id="fund-rail"/);
  assert.doesNotMatch(html, /No payment address yet/);
  assert.match(html, /<figure[^>]*data-payment-qr-panel[^>]*hidden>[\s\S]*?data-payment-qr-code/);
  assert.doesNotMatch(html, /data-payment-qr-toggle|Show QR|Hide QR|Exact payment URI|Scan with a compatible wallet/);
  assert.match(html, /class="fund-detected__kicker">Do not resend<\/span>/);
  assert.match(html, /class="sr-only" data-detected-relation>Payment detected<\/span>/);
  assert.doesNotMatch(html, /Payment detected \/ do not resend/);
  assert.match(html, /Current balance is not a receipt for this individual top-up/);
  assert.match(html, /<span>Requested credit<\/span>/);
  assert.doesNotMatch(html, /Order amount|confirmed order amount/i);
  assert.match(html, /Balance and open payment/);
  assert.doesNotMatch(html, /recovery-kicker|Read only/);
  assert.match(html, /<strong>Save this key now\. The following screens will not show it\. nullsink cannot recover it\.<\/strong>/);
  assert.match(html, /data-fund-init[^>]*>[\s\S]*?funding could not initialize/i);
  assert.match(html, /data-recovery-balance/);
  assert.match(html, /data-recovery-check[^>]*>Refresh<\/button>/);
  assert.match(html, /data-recovery-new-quote[^>]*>I did not pay — return to funding<\/button>/);
  assert.match(html, /data-return-from-recovery[^>]*>Return<\/button>/);
  assert.match(html, /data-clear-complete[^>]*>Return<\/button>/);
  assert.match(html, /Funding requires JavaScript to generate and hash a key, request a live quote, and automatically check payment status\. No order was created\./);
  assert.match(html, /This quote expired\. Do not pay this address/);
  assert.match(html, /data-expired-notice[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*tabindex="-1"/);
  assert.match(html, /data-detected-summary[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*tabindex="-1"/);
  assert.doesNotMatch(html, /0sink_[A-Za-z0-9_-]{47}/);
  assert.doesNotMatch(html, /DEMO \/ NO REAL MONEY|MOCK (?:FUNDING|MODE)|simulated|data-fund-mock/i);

  const requiredHooks = [
    "fund-init", "setup-form", "key-input", "existing-key-toggle", "key-hint", "amount-input",
    "amount-hint", "amount-limits", "amount-min", "amount-max", "amount-presets", "amount-preset-list", "price-fee-group", "price-fee",
    "price-total-group", "price-total", "price-message",
    "rail-field", "rail-options", "rail-hint", "terms-input", "fund-button",
    "recover-button", "setup-error", "generated-key", "toggle-key", "copy-key", "saved-input",
    "continue-button", "save-error", "payable", "pay-title", "pay-intro", "expired-notice",
    "quote-amount", "quote-amount-value", "quote-unit", "quote-address", "quote-expiry", "quote-confirmations", "copy-amount",
    "copy-address", "wallet-link", "payment-qr-panel", "payment-qr-code",
    "detected-summary", "detected-relation", "detected-amount",
    "detected-expected", "detected-confirmations", "payment-status", "payment-detail", "check-button",
    "new-quote-button", "pay-error", "recovery-context", "recovery-status", "recovery-detail", "recovery-balance",
    "recovery-expiry-row", "recovery-expiry", "recovery-error", "recovery-check", "recovery-new-quote",
    "return-from-recovery", "final-title", "final-intro", "final-order-row", "final-order",
    "final-balance", "final-note", "clear-from-save", "clear-complete", "copy-status",
  ];
  for (const hook of requiredHooks) assert.match(html, new RegExp(`data-${hook}(?:[\\s=>])`), `missing data-${hook}`);

  const bundleUrl = new URL(`../dist${source}`, import.meta.url);
  const bundle = await readFile(bundleUrl, "utf8");
  const file = await stat(bundleUrl);
  assert.ok(file.size <= 32 * 1024, `funding JavaScript is ${file.size} bytes; budget is 32 KiB`);
  assert.doesNotMatch(bundle, /https?:\/\//i);
  assert.doesNotMatch(bundle, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|serviceWorker|Math\.random/);

  const qrImports = [...bundle.matchAll(/import\(["'`](\.\/payment-qr\.[A-Za-z0-9_-]+\.js)["'`]\)/g)];
  assert.equal(qrImports.length, 1, "the Fund bundle must contain one lazy, same-origin QR chunk import");
  const qrBundleUrl = new URL(qrImports[0][1], bundleUrl);
  const assetDirectory = siteFile("dist/_assets/");
  assert.ok(qrBundleUrl.href.startsWith(assetDirectory.href), "the QR chunk must remain under the local asset directory");
  const qrBundle = await readFile(qrBundleUrl, "utf8");
  const qrFile = await stat(qrBundleUrl);
  assert.ok(qrFile.size <= 16 * 1024, `payment QR JavaScript is ${qrFile.size} bytes; budget is 16 KiB`);

  const qrRemoteUrls = [...new Set(qrBundle.match(/https?:\/\/[^\s"'`<>\\]+/gi) ?? [])];
  assert.deepEqual(qrRemoteUrls, ["http://www.w3.org/2000/svg"], "only the SVG XML namespace may resemble a remote URL");
  const qrWithoutSvgNamespace = qrBundle.replaceAll("http://www.w3.org/2000/svg", "");
  assert.doesNotMatch(qrWithoutSvgNamespace, /https?:\/\/|["'`]\/\/[^/"'`]/i);
  assert.doesNotMatch(qrBundle, /["'`]\s*(?:data|blob):|createObjectURL/i);
  assert.doesNotMatch(
    qrBundle,
    /\b(?:fetch|XMLHttpRequest|WebSocket|WebTransport|EventSource|RTCPeerConnection|sendBeacon|postMessage|importScripts|BroadcastChannel|Worker|SharedWorker)\b|navigator\.(?:sendBeacon|share|clipboard)|\bnew\s+Image\b|(?:window|document|globalThis)\.location|location\.(?:assign|replace)|setAttribute\(["'`](?:src|href|action)["'`]/i,
    "the QR chunk must not contain an outbound or cross-context data sink",
  );
  assert.doesNotMatch(qrBundle, /innerHTML|outerHTML|insertAdjacentHTML|DOMParser|document\.write/i);
  assert.doesNotMatch(qrBundle, /localStorage|sessionStorage|indexedDB|document\.cookie|serviceWorker/i);
  assert.match(shellCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.ok(cssRule(fundCss, ".fund-status > p"), "payment safety detail has no style rule");
  assert.doesNotMatch(cssRule(fundCss, ".fund-status > p"), /display:\s*none/);
  assert.ok(cssRule(fundCss, ".completion-note"), "completion safety note has no style rule");
  assert.doesNotMatch(cssRule(fundCss, ".completion-note"), /display:\s*none/);
  assert.match(fundCss, /\.existing-key__control button:focus-visible/);
  assert.match(fundCss, /\.quote-row \+ \.quote-row\s*\{[^}]*border-top:/);
  assert.match(fundCss, /\.fund-copy\s*\{[^}]*border-left:/);
  assert.match(fundCss, /\.fund-price-preview\s*\{[^}]*display:\s*grid[^}]*min-height:\s*54px[^}]*color:\s*var\(--muted\)[^}]*font-size:\s*10px/);
  assert.match(fundCss, /\.fund-price-preview__fee > :first-child,\s*\.fund-price-preview__total > :first-child\s*\{[^}]*font-size:\s*10px[^}]*font-weight:\s*900/);
  assert.match(fundCss, /\.fund-price-preview strong\s*\{[^}]*padding:\s*2px 4px[^}]*color:\s*var\(--paper\)[^}]*font-size:\s*13px[^}]*font-weight:\s*900/);
  assert.match(fundCss, /\.fund-price-preview__total strong\s*\{[^}]*background:\s*var\(--signal\)[^}]*color:\s*var\(--ink\)/);
  assert.match(fundCss, /\.amount-presets__list button\[aria-pressed="true"\]\s*\{[^}]*background:\s*var\(--signal\)[^}]*color:\s*var\(--ink\)/);
  assert.match(fundCss, /\.fund-field > label \.fund-field__optional\s*\{[^}]*background:\s*var\(--signal\)[^}]*color:\s*var\(--ink\)/);
  assert.match(fundCss, /\.fund-field > label \.fund-field__limits\s*\{[^}]*color:\s*var\(--paper\)/);
  assert.match(fundCss, /\.fund-field__limit > span\s*\{[^}]*background:\s*var\(--signal\)[^}]*color:\s*var\(--ink\)/);
  assert.match(fundCss, /\.terminal\s*\{[^}]*--fund-danger-highlight:\s*#ff2633/);
  assert.match(fundCss, /\.rule-highlight--danger\s*\{[^}]*background:\s*var\(--fund-danger-highlight\)[^}]*color:\s*var\(--ink\)/);
  assert.match(fundCss, /\.rule-emphasis\s*\{[^}]*color:\s*var\(--signal\)[^}]*font-weight:\s*900/);
  assert.match(fundCss, /\.key-warning strong\s*\{[^}]*background:\s*var\(--fund-danger-highlight\)[^}]*color:\s*var\(--ink\)/);
  assert.doesNotMatch(cssRule(fundCss, ".fund-price-preview"), /background:|border:/);
  assert.doesNotMatch(cssRule(fundCss, ".fund-price-preview__total"), /border:/);
  assert.match(fundCss, /@media \(forced-colors: active\)[\s\S]*?\.fund-price-preview__total strong\s*\{[^}]*forced-color-adjust:\s*none[^}]*background:\s*Highlight[^}]*color:\s*HighlightText/);
  assert.match(fundCss, /@media \(forced-colors: active\)[\s\S]*?\.fund-copy:focus-visible[\s\S]*?outline:\s*3px solid Highlight/);
  assert.match(fundSource, /copyGenerations/);
  assert.match(fundSource, /clearTimeout\(priorTimer\)/);
  assert.match(fundSource, /setExistingKeyVisible/);
  assert.match(fundSource, /existingKeyToggle\.disabled = empty/);
  assert.match(fundSource, /syncAmountPresetSelection\(amount\)/);
  assert.match(fundSource, /keyInput\.focus\(\{ preventScroll: true \}\)/);
  assert.match(fundSource, /This order was recorded before its payment address was shown/);
  assert.match(fundSource, /A failed balance check does not remove credit/);
  assert.match(fundSource, /cannot verify this top-up while the key is in use/);
  assert.match(fundSource, /Quote expired; no payment is currently detected/);
  assert.doesNotMatch(fundSource, /This balance cannot confirm that this order was paid/);
  assert.doesNotMatch(fundSource, /No payment was detected before expiry/);
  assert.match(fundSource, /input\.type = "radio"/);
  assert.doesNotMatch(fundSource, /fundingOverview|setFundingOverview|data-fund-overview/);
  assert.match(fundSource, /rail\.confirmations === 1 \? "confirmation" : "confirmations"/);
  assert.match(fundSource, /fundingPricePreview\(amount, rails\.purchase\.markup_multiplier\)/);
  assert.match(fundSource, /const \[, , total\] = fundingPricePreview/);
  assert.match(fundSource, /showAmountPreview\(formatFundingFeePercent\(rails\.purchase\.markup_multiplier\), total\)/);
  assert.match(fundSource, /amountMin\.textContent = USD_PRESET\.format\(min\)/);
  assert.match(fundSource, /amountMax\.textContent = USD_PRESET\.format\(max\)/);
  assert.match(fundSource, /status\.state !== "waiting" \|\| status\.expires_at === undefined/);
  assert.doesNotMatch(fundSource, /10%|FUNDING_FEE_PERCENT|USD_CREDIT\.format\(serviceFee\)/);
  assert.match(fundSource, /USD_CREDIT\.format\(total\)/);
  assert.match(fundSource, /priceFeeGroup\.hidden = true[\s\S]*?priceTotalGroup\.hidden = true[\s\S]*?priceMessage\.hidden = false/);
  assert.match(fundSource, /priceMessage\.hidden = true[\s\S]*?priceFeeGroup\.hidden = false[\s\S]*?priceTotalGroup\.hidden = false/);
  assert.match(fundSource, /showAmountMessage\("Service fee unavailable\.", true\)/);
  assert.match(
    fundSource,
    /catch \{[\s\S]*?railOptions\.replaceChildren\(\);[\s\S]*?railOptions\.setAttribute\("aria-busy", "false"\);[\s\S]*?Payment methods and limits are unavailable\. Funding is disabled\. Reload this page to try again\./,
    "a failed rails read must end its busy state and explain the reload recovery",
  );
  assert.doesNotMatch(html, /data-retry-rails|Retry loading/);
  assert.doesNotMatch(fundSource, /retryRailsButton|data-retry-rails/);
  assert.match(fundSource, /maskToken\(token\)/);
  assert.match(fundSource, /const returnFocus = payable\.contains\(document\.activeElement\)/);
  assert.match(fundSource, /if \(returnFocus\) expiredNotice\.focus\(\{ preventScroll: true \}\)/);
  assert.match(fundSource, /if \(returnFocus\) detectedSummary\.focus\(\{ preventScroll: true \}\)/);
  assert.doesNotMatch(fundSource, /Opening the balance and payment check/);
  assert.match(fundSource, /if \(visible\) generatedKey\.removeAttribute\("aria-label"\)/);
  assert.doesNotMatch(fundSource, /data-clear-from-pay/);
  for (const path of ["/rails", "/buy", "/order-status", "/balance"]) assert.ok(bundle.includes(path));
});
