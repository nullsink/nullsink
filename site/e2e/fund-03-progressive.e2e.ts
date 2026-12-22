import { test, expect, FUND_MOCK_DEMO_KEY } from "./fixtures";
import { beginNewKey, expectAxeClean, openFund, requestNewQuote } from "./fund-helpers";

test.describe("Fund progressive boundaries", () => {
  test("no JavaScript produces a truthful inert funding notice", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    let endpointRequests = 0;
    await context.route(/\/(?:rails|buy|order-status|balance)$/, async (route) => {
      endpointRequests += 1;
      await route.abort();
    });
    const page = await context.newPage();
    await page.goto("/fund/");
    expect(await page.locator("body").innerText()).toContain("Funding requires JavaScript to generate and hash a key, request a live quote, and automatically check payment status. No order was created.");
    await expect(page.locator("[data-fund-init]")).toBeHidden();
    await expect(page.locator("[data-fund-app]")).toBeHidden();
    expect(endpointRequests).toBe(0);
    await context.close();
  });

  test("a missing Fund module leaves a visible initialization failure", async ({ page }) => {
    let endpointRequests = 0;
    await page.route(/\/(?:rails|buy|order-status|balance)$/, async (route) => {
      endpointRequests += 1;
      await route.fallback();
    });
    await page.route(/\/_assets\/.*\.js$/, (route) => route.abort());
    await page.goto("/fund/");
    await expect(page.locator("[data-fund-init]")).toBeVisible();
    await expect(page.locator("[data-fund-init]")).toContainText(/funding could not initialize/i);
    await expect(page.locator("[data-fund-app]")).toBeHidden();
    expect(endpointRequests).toBe(0);
    await expectAxeClean(page);
  });

  test("Fund clipboard denial reveals, focuses, and selects each exact value", async ({ page, fundMock }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await beginNewKey(page);
    await page.locator("[data-copy-key]").click();
    await expect(page.locator("[data-generated-key]")).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toMatch(/^0sink_/);
    await expect(page.locator("[data-generated-key]")).not.toHaveAttribute("aria-label", /hidden/);
    await expect(page.locator("[data-copy-status]")).toContainText("visible value is selected");

    await requestNewQuote(page, fundMock, "waiting");
    await expect(page.locator("[data-stage='pay']")).toBeVisible();

    const amount = await page.locator("[data-quote-amount-value]").innerText();
    await page.locator("[data-copy-amount]").click();
    await expect(page.locator("[data-quote-amount-value]")).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(amount);

    const address = await page.locator("[data-quote-address]").innerText();
    await page.locator("[data-copy-address]").click();
    await expect(page.locator("[data-quote-address]")).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(address);
  });

  test("existing-key submission has a synchronous in-flight lock", async ({ page, fundMock }) => {
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    let balanceAttempts = 0;
    let releaseBalance!: () => void;
    const balanceGate = new Promise<void>((resolve) => { releaseBalance = resolve; });
    await page.route(/\/balance$/, async (route) => {
      balanceAttempts += 1;
      await balanceGate;
      await route.fallback();
    });

    try {
      await page.locator("[data-setup-form]").evaluate((form: HTMLFormElement) => {
        form.requestSubmit();
        form.requestSubmit();
      });
      await expect.poll(() => balanceAttempts).toBe(1);
      await expect(page.locator("[data-setup-form]")).toHaveAttribute("aria-busy", "true");
      await expect(page.locator("[data-fund-button]")).toBeDisabled();
    } finally {
      releaseBalance();
    }

    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    expect(fundMock.requestsFor("/balance")).toHaveLength(1);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });

  test("a late recovery response cannot overwrite a returned setup flow", async ({ page }) => {
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    let releaseBalance!: () => void;
    const balanceGate = new Promise<void>((resolve) => { releaseBalance = resolve; });
    await page.route(/\/balance$/, async (route) => {
      await balanceGate;
      await route.fallback();
    });

    try {
      await page.locator("[data-recover-button]").click();
      await expect(page.locator("[data-stage='recover']")).toBeVisible();
      await page.locator("[data-return-from-recovery]").click();
      await expect(page.locator("[data-stage='setup']")).toBeVisible();
      await expect(page.locator("[data-key-input]")).toHaveValue(FUND_MOCK_DEMO_KEY);
    } finally {
      releaseBalance();
    }

    await page.waitForTimeout(50);
    await expect(page.locator("[data-stage='setup']")).toBeVisible();
    await expect(page.locator("[data-stage='recover']")).toBeHidden();
  });

  test("new-key submission acquires the same lock before local key generation", async ({ page }) => {
    await page.addInitScript(() => {
      const original = Crypto.prototype.getRandomValues;
      let calls = 0;
      Object.defineProperty(window, "__fundRandomCalls", { configurable: true, get: () => calls });
      Crypto.prototype.getRandomValues = function <T extends ArrayBufferView | null>(array: T): T {
        calls += 1;
        return Reflect.apply(original, this, [array]) as T;
      };
    });
    await openFund(page);
    await page.locator("[data-terms-input]").check();
    const before = await page.evaluate(() => Number((window as unknown as { __fundRandomCalls: number }).__fundRandomCalls));
    await page.locator("[data-setup-form]").evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    await expect.poll(() => page.evaluate(
      (baseline) => Number((window as unknown as { __fundRandomCalls: number }).__fundRandomCalls) - baseline,
      before,
    )).toBe(1);
  });
});
