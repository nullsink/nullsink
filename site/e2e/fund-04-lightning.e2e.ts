import type { Page } from "@playwright/test";
import { test, expect, FUND_MOCK_DEMO_KEY, type FundMockFixture } from "./fixtures";
import { containsRawKey, expectAxeClean, openFund, requestNewQuote, revealGeneratedKey } from "./fund-helpers";

async function beginLightningKey(page: Page): Promise<void> {
  await openFund(page);
  await page.locator("[data-rail-option][value='lightning']").check();
  await page.locator("[data-terms-input]").check();
  await page.locator("[data-fund-button]").click();
  await expect(page.locator("[data-stage='save']")).toBeVisible();
}

async function expectNoReusableInstructions(page: Page): Promise<void> {
  await expect(page.locator("[data-payable]")).toBeHidden();
  await expect(page.locator("[data-payment-qr-panel]")).toBeHidden();
  await expect(page.locator("[data-payment-qr-code] svg")).toHaveCount(0);
  await expect(page.locator("[data-wallet-link]")).not.toHaveAttribute("href", /^lightning:/);
  await expect(page.locator("[data-new-quote-button]")).toBeHidden();
}

function expectKeyPrivacy(fundMock: FundMockFixture, token: string): void {
  expect(fundMock.requests.filter((request) => request.path !== "/balance").some((request) => containsRawKey(request, token))).toBe(false);
  for (const request of fundMock.requestsFor("/balance")) {
    expect(request.headers["x-api-key"]).toBe(token);
    expect(request.url).not.toContain(token);
    expect(request.body ?? "").not.toContain(token);
    expect(Object.entries(request.headers).some(([name, value]) => name !== "x-api-key" && value.includes(token))).toBe(false);
  }
}

// These deliberately non-payable fixtures exercise browser contracts and QR rendering.
// Actual wallet decoding, signature verification, and payment handoff remain receiver qualification gates.
test.describe("Fund Lightning", () => {
  test("unavailable Lightning stays visible and disabled while on-chain choices remain usable", async ({ page, fundMock }) => {
    await fundMock.setMode("lightning_unavailable");
    await openFund(page);
    const lightning = page.locator("[data-rail-option][value='lightning']");
    await expect(lightning).toBeVisible();
    await expect(lightning).toBeDisabled();
    await expect(lightning.locator("xpath=..")).toContainText("Bitcoin Lightning");
    await expect(lightning.locator("xpath=..")).toContainText(/unavailable/i);
    await expect(page.locator("[data-rail-option][value='monero']")).toBeEnabled();
    await expect(page.locator("[data-rail-option][value='monero']")).toBeChecked();
    const bitcoin = page.locator("[data-rail-option][value='bitcoin']");
    await expect(bitcoin).toBeEnabled();
    await expect(bitcoin.locator("xpath=..").locator("strong")).toHaveText("Bitcoin");
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
    await expectAxeClean(page);
  });

  test("admission closing after selection creates no invoice and does not retry", async ({ page, fundMock }) => {
    await beginLightningKey(page);
    // Close admission when the POST reaches the receiver, after the form's latest discovery.
    // Periodic discovery can otherwise observe the change first and correctly disable this button.
    await page.route(/\/buy$/, async (route) => {
      await fundMock.setMode("lightning_unavailable");
      await route.fallback();
    });
    await requestNewQuote(page, fundMock);
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    await expect(page.locator("[data-save-error]")).toContainText(/payment method.*unavailable/i);
    await expect(page.locator("[data-save-error]")).toContainText("No payment instructions were created");
    await expect(page.locator("[data-stage='pay']")).toBeHidden();
    await expect(page.locator("[data-quote-address]")).toHaveText("—");
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
    expect(fundMock.snapshot().orders).toHaveLength(0);
    await expect(page.locator("[data-wallet-link]")).not.toHaveAttribute("href", /^lightning:/);
  });

  test("new key invoice supports exact copy, QR, and wallet URI, then waits for authoritative credit", async ({ page, fundMock }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (value: string) => { (window as unknown as { __fundCopied: string }).__fundCopied = value; } },
      });
    });
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await beginLightningKey(page);
    const token = await revealGeneratedKey(page);
    const quoteResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/buy");
    await requestNewQuote(page, fundMock, "waiting");
    const quote = await (await quoteResponse).json();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-quote-address-label]")).toHaveText("Lightning invoice");
    await expect(page.locator("[data-quote-address]")).toHaveText(quote.pay_to);
    expect(quote).toMatchObject({ amount: "0.00016177000", unit: "BTC" });
    await expect(page.locator("[data-quote-amount]")).toHaveText("16177 sats");
    await expect(page.locator("[data-copy-amount]")).toHaveText("Copy sats");
    await page.locator("[data-copy-amount]").click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __fundCopied: string }).__fundCopied)).toBe("16177");
    await expect(page.locator("[data-copy-address]")).toHaveText("Copy invoice");
    await page.locator("[data-copy-address]").click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __fundCopied: string }).__fundCopied)).toBe(quote.pay_to);
    await expect(page.locator("[data-wallet-link]")).toHaveAttribute("href", `lightning:${quote.pay_to}`);
    await expect(page.locator("[data-payment-qr-code] svg")).toHaveCount(1);
    await expect(page.locator("[data-quote-confirmations-row]")).toBeHidden();
    await expect(page.locator("[data-quote-expiry]")).not.toHaveText("—");
    await expect(page.locator("[data-payment-rule]")).toContainText(/invoice/i);
    await expect(page.locator("[data-payment-status]")).toHaveAttribute("data-state", "waiting");
    await expect(page.locator("[data-payment-status]")).toContainText("No payment detected yet");
    await expect.poll(() => fundMock.requestsFor("/order-status").length).toBeGreaterThan(0);
    const buy = JSON.parse(fundMock.requestsFor("/buy")[0]!.body!);
    expect(buy).toMatchObject({ rail: "lightning", credit_usd: 10, hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const read of fundMock.requestsFor("/order-status")) {
      expect(JSON.parse(read.body!)).toEqual({ hash: buy.hash, payment_ref: quote.payment_ref });
    }
    await expectAxeClean(page);

    await fundMock.setMode("lightning_accepted");
    await page.locator("[data-check-button]").click();
    await expect(page.locator("[data-pay-title]")).toHaveText("Payment in progress");
    await expect(page.locator("[data-payment-status]")).toContainText(/progress|pending/i);
    await expect(page.locator("[data-detected-summary]")).toContainText(/do not resend/i);
    await expect(page.locator("[data-detected-confirmations-row]")).toBeHidden();
    await expect(page.locator("[data-detected-amount-row]")).toBeHidden();
    await expect(page.locator("[data-detected-expected]")).toHaveText("16177 sats");
    await expectNoReusableInstructions(page);
    await expect(page.locator("[data-stage='complete']")).toBeHidden();

    await fundMock.setMode("lightning_settled");
    await page.locator("[data-check-button]").click();
    await expect(page.locator("[data-payment-status]")).toContainText(/closed.*balance/i);
    await expect(page.locator("[data-stage='complete']")).toBeHidden();
    await expectNoReusableInstructions(page);

    await fundMock.setMode("credited");
    await page.locator("[data-check-button]").click();
    await expect(page.locator("[data-stage='complete']")).toBeVisible();
    await expect(page.locator("[data-final-title]")).toHaveText("Balance checked");
    await expect(page.locator("[data-final-balance]")).toHaveText("$10.000000");
    await expect(page.locator("[data-final-order-row]")).toBeHidden();
    await expect(page.locator("[data-final-intro]")).not.toContainText(/confirmations/i);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
    expectKeyPrivacy(fundMock, token);
    expect(requests.some((url) => url.includes(token) || url.includes(buy.hash) || url.includes(quote.payment_ref) || url.includes(quote.pay_to))).toBe(false);
    expect(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }))).toEqual({ local: {}, session: {} });
    await expect(page).toHaveURL(/\/fund\/$/);
    await expectAxeClean(page);
  });

  test("a long invoice stays readable on mobile and clipboard denial selects the complete invoice", async ({ page, fundMock }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await beginLightningKey(page);
    await requestNewQuote(page, fundMock, "lightning_long_invoice");
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    const invoice = await page.locator("[data-quote-address]").innerText();
    expect(invoice.length).toBeGreaterThan(1_800);
    expect(invoice.length).toBeLessThanOrEqual(8_192);
    await expect(page.locator("[data-payment-qr-code] svg")).toHaveCount(1);
    await expect(page.locator("[data-wallet-link]")).toHaveAttribute("href", `lightning:${invoice}`);
    await page.locator("[data-copy-address]").click();
    await expect(page.locator("[data-quote-address]")).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(invoice);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expectAxeClean(page);
  });

  test("an expired Lightning invoice hides payment tools and cannot be replaced even after another check", async ({ page, fundMock }) => {
    await beginLightningKey(page);
    await requestNewQuote(page, fundMock, "expired");
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-expired-notice]")).toContainText("This invoice expired. Do not pay it.");
    await expect(page.locator("[data-expired-notice]")).toContainText(/do not resend/i);
    await expect(page.locator("[data-payment-detail]")).not.toContainText(/pay this/i);
    await expect(page.locator("[data-payment-detail]")).toContainText(/do not resend/i);
    await expectNoReusableInstructions(page);
    await page.locator("[data-new-quote-button]").dispatchEvent("click");
    await page.locator("[data-check-button]").click();
    await expectNoReusableInstructions(page);
    await expect(page.locator("[data-payment-detail]")).not.toContainText(/pay this/i);
    await expect(page.locator("[data-payment-detail]")).toContainText(/do not resend/i);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });

  test("key-only Lightning recovery keeps invoice identity and never offers expiry replacement", async ({ page, fundMock }) => {
    await fundMock.setMode("expired");
    await openFund(page);
    await page.locator("[data-rail-option][value='lightning']").check();
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await expect(page.locator("[data-amount-input]")).toBeEnabled();
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-recover-button]").click();
    await expect(page.locator("[data-stage='recover']")).toBeVisible();
    await expect(page.locator("[data-recovery-status]")).toHaveAttribute("data-state", "waiting");
    await expect(page.locator("[data-recovery-detail]")).toContainText("Lightning invoice has expired");
    await expect(page.locator("[data-recovery-expiry]")).toHaveText("Expired");
    await expect(page.locator("[data-recovery-new-quote]")).toBeHidden();
    await expect(page.locator("[data-recovery-context]")).toContainText("payment instructions cannot be restored here");
    await expect(page.locator("[data-wallet-link]")).not.toHaveAttribute("href", /^lightning:/);
    const recoveryRequest = JSON.parse(fundMock.requestsFor("/order-status").at(-1)!.body!);
    expect(Object.keys(recoveryRequest)).toEqual(["hash"]);
    await fundMock.setMode("lightning_accepted");
    await page.locator("[data-recovery-check]").click();
    await expect(page.locator("[data-recovery-status]")).toContainText(/progress|pending/i);
    await expect(page.locator("[data-recovery-detail]")).toContainText(/do not resend/i);
    await expect(page.locator("[data-recovery-new-quote]")).toBeHidden();
    await expect(page.locator("[data-recovery-expiry-row]")).toBeHidden();
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
    expectKeyPrivacy(fundMock, FUND_MOCK_DEMO_KEY);
  });

  test("an expired legacy recovery response with unknown rail cannot enable replacement", async ({ page, fundMock }) => {
    await page.route(/\/order-status$/, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ state: "waiting", unit: "BTC", received: "0", expected: "0.001", confirmations: 0, required: 3, expires_at: Date.now() - 1_000 }),
    }));
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-recover-button]").click();
    await expect(page.locator("[data-stage='recover']")).toBeVisible();
    await expect(page.locator("[data-recovery-expiry]")).toHaveText("Expired");
    await expect(page.locator("[data-recovery-new-quote]")).toBeHidden();
    await page.locator("[data-recovery-new-quote]").dispatchEvent("click");
    await expect(page.locator("[data-stage='recover']")).toBeVisible();
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
  });
});
