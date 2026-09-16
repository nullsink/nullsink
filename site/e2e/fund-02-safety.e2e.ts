import { test, expect } from "./fixtures";
import { beginNewKey, expectAxeClean, requestNewQuote } from "./fund-helpers";

test.describe("Fund money-safety scenarios", () => {
  for (const scenario of [
    { mode: "confirming", relation: "Exact payment detected" },
    { mode: "partial", relation: "Partial payment detected" },
    { mode: "overpaid", relation: "Payment above the quote detected" },
  ] as const) {
    test(`${scenario.mode} payments remove reusable instructions`, async ({ page, fundMock }) => {
      await beginNewKey(page);
      await requestNewQuote(page, fundMock, scenario.mode);
      await expect(page.locator("[data-detected-summary]")).toBeVisible();
      await expect(page.locator("[data-detected-relation]")).toHaveText(scenario.relation);
      await expect(page.locator("[data-detected-relation]")).toHaveClass("sr-only");
      await expect(page.locator("[data-pay-title]")).toHaveText(scenario.relation);
      await expect(page.locator("[data-payable]")).toBeHidden();
      await expect(page.locator("[data-payment-status]")).toContainText(/confirming/i);
      await expect(page.locator("[data-detected-summary]")).toContainText(/do not resend/i);
    });
  }

  test("an expired quote is visibly unpayable before replacement", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "expired");
    await expect(page.locator("[data-payable]")).toBeHidden();
    await expect(page.locator("[data-payment-qr-panel]")).toBeHidden();
    await expect(page.locator("[data-payment-qr-code] svg")).toHaveCount(0);
    await expect(page.locator("[data-expired-notice]")).toBeVisible();
    await expect(page.locator("[data-expired-notice]")).toContainText("Do not pay this address");
    await expect(page.locator("[data-new-quote-button]")).toBeVisible();
  });

  test("a replacement quote cannot cross an in-flight status check", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "expired");
    const replacement = page.locator("[data-new-quote-button]");
    await expect(replacement).toBeVisible();

    let markStatusHeld!: () => void;
    let releaseStatus!: () => void;
    const statusHeld = new Promise<void>((resolve) => { markStatusHeld = resolve; });
    const statusRelease = new Promise<void>((resolve) => { releaseStatus = resolve; });
    let holdNextStatus = true;
    await page.route(/\/order-status$/, async (route) => {
      if (!holdNextStatus) {
        await route.fallback();
        return;
      }
      holdNextStatus = false;
      markStatusHeld();
      await statusRelease;
      await route.fallback();
    });

    await fundMock.setMode("finalizing");
    await page.locator("[data-check-button]").click();
    await statusHeld;
    try {
      await expect(replacement).toBeDisabled();
      await replacement.dispatchEvent("click");
      expect(fundMock.requestsFor("/buy")).toHaveLength(1);
    } finally {
      releaseStatus();
    }
    await expect(page.locator("[data-detected-summary]")).toBeVisible();
    await expect(page.locator("[data-payable]")).toBeHidden();
    await expect(replacement).toBeHidden();
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });

  test("closed-before-credit never claims completion", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "closed_pending");
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-payment-status]")).toHaveText("Order closed. Waiting for a visible balance…");
    await expect(page.locator("[data-stage='complete']")).toBeHidden();
  });

  test("a closed order with visible balance remains attribution-safe", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "closed");
    await expect(page.locator("[data-stage='complete']")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Balance checked" })).toBeVisible();
    await expect(page.locator("[data-final-order-row]")).toBeHidden();
    await expect(page.locator("[data-final-note]")).toBeHidden();
  });

  test("status outage keeps the quote context and prohibits a resend", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "status_unavailable");
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-pay-error]")).toContainText("Do not send another payment");
    await expect(page.locator("[data-quote-address]")).toContainText("MOCK_ONLY_DO_NOT_PAY_");
  });

  test("balance outage cannot downgrade a confirmed payment", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "balance_unavailable");
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-pay-error]")).toContainText("Payment confirmed. Balance verification is temporarily unavailable.");
    await expect(page.locator("[data-pay-error]")).toContainText("do not send another payment");
  });

  test("unavailable rails fail closed while retrying discovery", async ({ page, fundMock }) => {
    await fundMock.setMode("rails_unavailable");
    await page.goto("/fund/");
    await expect(page.locator("[data-amount-input]")).toBeDisabled();
    await expect(page.locator("[data-rail-field]")).toHaveAttribute("disabled", "");
    await expect(page.locator("[data-fund-button]")).toBeDisabled();
    await expect(page.locator("[data-amount-limits]")).toBeHidden();
    await expect(page.locator("[data-rail-hint]")).toContainText("Retrying automatically");
    await expect(page.getByRole("button", { name: /retry loading/i })).toHaveCount(0);
  });

  test("a rate-limited quote creates no order and shows no payment address", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await fundMock.setMode("quote_rate_limited");
    await page.locator("[data-saved-input]").check();
    await page.locator("[data-continue-button]").click();
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    await expect(page.locator("[data-save-error]")).toContainText("busy");
    expect(fundMock.snapshot().orders).toHaveLength(0);
  });

  test("payment QR loads locally with every live quote", async ({ page, fundMock }) => {
    const qrAssetRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (/^\/_assets\/payment-qr\.[^/]+\.js$/.test(url.pathname)) qrAssetRequests.push(request.url());
    });

    await beginNewKey(page);
    const panel = page.locator("[data-payment-qr-panel]");
    const qr = page.locator("[data-payment-qr-code] svg");
    expect(qrAssetRequests).toHaveLength(0);
    await requestNewQuote(page, fundMock, "waiting");

    await expect(page.locator("[data-payment-qr-toggle]")).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(qr).toHaveCount(1);
    const readableOrder = await page.locator("[data-payable]").evaluate((payable) => {
      const quote = payable.querySelector(".quote");
      const panel = payable.querySelector("[data-payment-qr-panel]");
      if (!quote || !panel) return false;
      return Boolean(quote.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(readableOrder).toBe(true);

    await page.locator("[data-copy-amount]").focus();
    await page.keyboard.press("Tab");
    await expect(page.locator("[data-copy-address]")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("[data-wallet-link]")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("[data-check-button]")).toBeFocused();

    await expect(qr).toHaveAttribute("role", "img");
    await expect(qr).toHaveAttribute("aria-label", "QR code for the exact payment URI");
    await expect(qr.locator("rect")).toHaveAttribute("fill", "#ffffff");
    await expect(qr.locator("path")).toHaveAttribute("fill", "#0b0b0c");
    await expect(qr.locator("path")).toHaveAttribute("d", /^M/);
    await expect.poll(() => qrAssetRequests.length).toBeGreaterThan(0);
    for (const requestUrl of qrAssetRequests) {
      expect(new URL(requestUrl).origin).toBe(new URL(page.url()).origin);
    }
    const viewBox = (await qr.getAttribute("viewBox"))?.split(" ").map(Number);
    expect(viewBox).toHaveLength(4);
    expect(viewBox?.[0]).toBe(0);
    expect(viewBox?.[1]).toBe(0);
    expect(viewBox?.[2]).toBeGreaterThan(0);
    expect(viewBox?.[2]).toBe(viewBox?.[3]);
    const desktopQrBox = await panel.boundingBox();
    const desktopQuoteBox = await page.locator(".quote").boundingBox();
    expect(desktopQrBox).not.toBeNull();
    expect(desktopQuoteBox).not.toBeNull();
    if (!desktopQrBox || !desktopQuoteBox) throw new Error("the desktop payment instructions have no layout box");
    expect(desktopQrBox.x + desktopQrBox.width).toBeLessThanOrEqual(desktopQuoteBox.x);
    expect(desktopQrBox.y).toBeLessThan(desktopQuoteBox.y + desktopQuoteBox.height);
    expect(desktopQuoteBox.y).toBeLessThan(desktopQrBox.y + desktopQrBox.height);
    await expectAxeClean(page);

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileQrBox = await panel.boundingBox();
    const mobileQuoteBox = await page.locator(".quote").boundingBox();
    expect(mobileQrBox).not.toBeNull();
    expect(mobileQuoteBox).not.toBeNull();
    if (!mobileQrBox || !mobileQuoteBox) throw new Error("the mobile payment instructions have no layout box");
    expect(mobileQrBox.y).toBeGreaterThan(mobileQuoteBox.y + mobileQuoteBox.height);
    await expectAxeClean(page);
  });

  for (const scenario of ["confirming", "closed_pending"] as const) {
    test(`payment QR is removed when an order becomes ${scenario}`, async ({ page, fundMock }) => {
      await beginNewKey(page);
      await requestNewQuote(page, fundMock, "waiting");
      await expect(page.locator("[data-payment-qr-panel]")).toBeVisible();

      await fundMock.setMode(scenario);
      await page.locator("[data-check-button]").click();
      await expect(page.locator("[data-payment-qr-panel]")).toBeHidden();
      await expect(page.locator("[data-payment-qr-code] svg")).toHaveCount(0);
      await expect(page.locator("[data-stage='pay']")).toBeVisible();
      await expect(page.locator("[data-payable]")).toBeHidden();
    });
  }

  test("a QR chunk failure leaves the exact payment instructions usable", async ({ page, fundMock }) => {
    let blockedQrRequests = 0;
    await page.route(/\/_assets\/payment-qr\.[^/]+\.js$/, async (route) => {
      blockedQrRequests += 1;
      await route.abort();
    });
    await beginNewKey(page);
    await requestNewQuote(page, fundMock, "waiting");

    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-quote-amount-value]")).not.toHaveText("—");
    await expect(page.locator("[data-quote-address]")).not.toHaveText("—");
    const amount = await page.locator("[data-quote-amount-value]").innerText();
    const address = await page.locator("[data-quote-address]").innerText();
    const walletUri = await page.locator("[data-wallet-link]").getAttribute("href");

    await expect(page.locator("[data-pay-error]")).toContainText("payment QR could not be generated");
    expect(blockedQrRequests).toBeGreaterThan(0);
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-payable]")).toBeVisible();
    await expect(page.locator("[data-quote-amount-value]")).toHaveText(amount);
    await expect(page.locator("[data-quote-address]")).toHaveText(address);
    await expect(page.locator("[data-copy-amount]")).toBeEnabled();
    await expect(page.locator("[data-copy-address]")).toBeEnabled();
    await expect(page.locator("[data-wallet-link]")).toHaveAttribute("href", walletUri ?? "");
    await expect(page.locator("[data-payment-qr-toggle]")).toHaveCount(0);
    await expect(page.locator("[data-payment-qr-panel]")).toBeHidden();
    await page.locator("[data-check-button]").click();
    await expect(page.locator("[data-pay-error]")).toContainText("payment QR could not be generated");
  });

  test("an unverifiable quote response is not retried and moves to safe recovery", async ({ page }) => {
    await beginNewKey(page);
    let buyAttempts = 0;
    await page.route(/\/buy$/, async (route) => {
      buyAttempts += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: "not-a-quote" }),
      });
    });

    await page.locator("[data-saved-input]").check();
    await page.locator("[data-continue-button]").click();
    await expect(page.locator("[data-stage='recover']")).toBeVisible();
    await expect(page.locator("[data-recovery-context]")).toContainText("may have created an order");
    await expect(page.locator("[data-recovery-context]")).toContainText("Nothing was automatically retried");
    await expect(page.locator("[data-recovery-new-quote]")).toBeHidden();
    expect(buyAttempts).toBe(1);
  });
});
