import type { Page } from "@playwright/test";
import { test, expect, FUND_MOCK_DEMO_KEY } from "./fixtures";
import { beginNewKey, expectAxeClean, openFund } from "./fund-helpers";

async function changeVisibility(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const value of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
}

for (const rail of ["monero", "lightning"]) {
  test(`${rail} status cooldown survives polling, manual checks and visibility changes`, async ({ page, fundMock }) => {
    await page.clock.install();
    await openFund(page);
    await page.locator(`[data-rail-option][value='${rail}']`).check();
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    let reads = 0;
    let unavailable = true;
    await page.route(/\/order-status$/, async (route) => {
      reads++;
      if (unavailable) await route.fulfill({ status: 429, headers: { "retry-after": "120" }, json: { error: "rate_limited" } });
      else await route.fallback();
    });
    await fundMock.setMode("waiting");
    await page.locator("[data-saved-input]").check();
    await page.locator("[data-continue-button]").click();
    await expect(page.locator("[data-pay-error]")).toContainText("Wait at least 120 seconds");
    const check = page.locator("[data-check-button]");
    await expect(check).toBeDisabled();
    await page.clock.runFor(119_000);
    await changeVisibility(page);
    // Dispatch directly as a backstop: disabled UI alone must not be the request guard.
    await check.dispatchEvent("click");
    expect(reads).toBe(1);
    unavailable = false;
    await page.clock.runFor(1001);
    await expect.poll(() => reads).toBe(2);
    await expect(check).toBeEnabled();
    await expect(page.locator("[data-pay-error]")).toBeEmpty();
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });
}

test("recovery keeps a failed balance independent from a closed status and honors its cooldown", async ({ page }) => {
  await page.clock.install();
  await openFund(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  let balanceReads = 0;
  let statusReads = 0;
  let unavailable = true;
  await page.route(/\/balance$/, async (route) => {
    balanceReads++;
    await route.fulfill(unavailable
      ? { status: 503, headers: { "retry-after": "120" }, json: { error: "proxy_error" } }
      : { json: { balance_usd: 7.5 } });
  });
  await page.route(/\/order-status$/, async (route) => {
    statusReads++;
    await route.fulfill({ json: { state: "closed" } });
  });
  await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
  await page.locator("[data-recover-button]").click();
  await expect(page.locator("[data-recovery-balance]")).toHaveText("Unavailable");
  await expect(page.locator("[data-recovery-status]")).toHaveText("No open payment");
  await expect(page.locator("[data-recovery-detail]")).not.toContainText("is current");
  await expect(page.locator("[data-recovery-error]")).toContainText("balance could not be refreshed");
  const check = page.locator("[data-recovery-check]");
  await expect(check).toBeEnabled();
  // Let each mocked status read settle before advancing through another request deadline.
  for (const elapsed of [45_001, 45_001, 28_998]) {
    await page.clock.runFor(elapsed);
    await expect(check).toBeEnabled();
  }
  await changeVisibility(page);
  await expect(check).toBeEnabled();
  await check.dispatchEvent("click");
  await expect(check).toBeEnabled();
  expect(balanceReads).toBe(1);
  expect(statusReads).toBeGreaterThan(1);
  unavailable = false;
  await page.clock.runFor(1001);
  await expect(page.locator("[data-recovery-balance]")).toHaveText("$7.500000");
  await expect(page.locator("[data-recovery-error]")).toBeEmpty();
  await expect(check).toBeEnabled();
  expect(balanceReads).toBe(2);
  await page.clock.resume();
  await expectAxeClean(page);
});

test("recovery refreshes a healthy balance while payment status is cooling down", async ({ page, fundMock }) => {
  await page.clock.install();
  await openFund(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  let balance = 7.5;
  let balanceReads = 0;
  let statusReads = 0;
  let unavailable = true;
  await page.route(/\/balance$/, async (route) => {
    balanceReads++;
    await route.fulfill({ json: { balance_usd: balance } });
  });
  await page.route(/\/order-status$/, async (route) => {
    statusReads++;
    await route.fulfill(unavailable
      ? { status: 429, headers: { "retry-after": "120" }, json: { error: "rate_limited" } }
      : { json: { state: "closed" } });
  });
  await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
  await page.locator("[data-recover-button]").click();
  await expect(page.locator("[data-recovery-balance]")).toHaveText("$7.500000");
  await expect(page.locator("[data-recovery-status]")).toHaveText("Payment status unavailable");
  await expect(page.locator("[data-recovery-error]")).toContainText("Wait at least 120 seconds");
  const check = page.locator("[data-recovery-check]");
  await expect(check).toBeEnabled();

  balance = 8.5;
  await page.clock.runFor(45_001);
  await expect(page.locator("[data-recovery-balance]")).toHaveText("$8.500000");
  expect(balanceReads).toBe(2);
  expect(statusReads).toBe(1);
  balance = 9.5;
  await check.click();
  await expect(page.locator("[data-recovery-balance]")).toHaveText("$9.500000");
  await expect(check).toBeEnabled();
  expect(balanceReads).toBe(3);
  expect(statusReads).toBe(1);
  await expect(page.locator("[data-recovery-error]")).toContainText("Wait at least 120 seconds");

  // Let the next mocked balance response finish before advancing through its request deadline.
  balance = 10.5;
  await page.clock.runFor(45_001);
  await expect(page.locator("[data-recovery-balance]")).toHaveText("$10.500000");
  await expect(check).toBeEnabled();
  expect(balanceReads).toBe(4);
  await page.clock.runFor(28_998);
  expect(statusReads).toBe(1);
  unavailable = false;
  await page.clock.runFor(1001);
  await expect(page.locator("[data-recovery-status]")).toHaveText("No open payment");
  await expect(page.locator("[data-recovery-error]")).toBeEmpty();
  expect(statusReads).toBe(2);
  expect(fundMock.requestsFor("/buy")).toHaveLength(0);
});

test("quote cooldown blocks repeat submission and never schedules another quote", async ({ page, fundMock }) => {
  await page.clock.install();
  await beginNewKey(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  let buys = 0;
  let unavailable = true;
  await page.route(/\/buy$/, async (route) => {
    buys++;
    if (unavailable) await route.fulfill({ status: 429, headers: { "retry-after": "20" }, json: { error: "rate_limited" } });
    else await route.fallback();
  });
  await page.locator("[data-saved-input]").check();
  const submit = page.locator("[data-continue-button]");
  await submit.click();
  await expect(page.locator("[data-save-error]")).toContainText("busy");
  await expect(submit).toBeDisabled();
  await submit.dispatchEvent("click");
  await page.clock.runFor(19_000);
  await changeVisibility(page);
  expect(buys).toBe(1);
  expect(fundMock.snapshot().orders).toHaveLength(0);
  unavailable = false;
  await page.clock.runFor(1001);
  await expect(submit).toBeEnabled();
  expect(buys).toBe(1);
  await submit.click();
  await expect(page.locator("[data-stage='pay']")).toBeVisible();
  expect(buys).toBe(2);
  expect(fundMock.snapshot().orders).toHaveLength(1);
});

test("rejected replacement keeps checking the previous order", async ({ page, fundMock }) => {
  await page.clock.install();
  await beginNewKey(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await fundMock.setMode("waiting");
  await page.locator("[data-saved-input]").check();
  await page.locator("[data-continue-button]").click();
  await expect(page.locator("[data-stage='pay']")).toBeVisible();
  const expiry = await page.locator("[data-quote-expiry]").getAttribute("title");
  expect(expiry).not.toBeNull();
  const now = await page.evaluate(() => Date.now());
  await page.clock.fastForward(Date.parse(expiry!) - now + 1000);
  await expect(page.locator("[data-new-quote-button]")).toBeVisible();
  await page.route(/\/buy$/, (route) => route.fulfill({ status: 429, headers: { "retry-after": "20" }, json: { error: "rate_limited" } }));
  await page.locator("[data-new-quote-button]").click();
  await expect(page.locator("[data-pay-error]")).toContainText("busy");
  const reads = fundMock.requestsFor("/order-status").length;
  await page.locator("[data-check-button]").click();
  await expect(page.locator("[data-pay-error]")).toContainText("busy");
  await page.clock.runFor(46_000);
  await expect.poll(() => fundMock.requestsFor("/order-status").length).toBeGreaterThan(reads);
  expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  await fundMock.setMode("confirming");
  await page.locator("[data-check-button]").click();
  await expect(page.locator("[data-payment-status]")).toContainText("Confirming");
  await expect(page.locator("[data-pay-error]")).toBeEmpty();
});

test("an unchanged background failure does not rewrite the alert", async ({ page, fundMock }) => {
  await page.clock.install();
  await beginNewKey(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  let reads = 0;
  await page.route(/\/order-status$/, (route) => {
    reads++;
    return route.fulfill({ status: 503, json: { error: "payments_error" } });
  });
  await fundMock.setMode("waiting");
  await page.locator("[data-saved-input]").check();
  await page.locator("[data-continue-button]").click();
  const error = page.locator("[data-pay-error]");
  await expect(error).toContainText("Payment status is temporarily unavailable");
  await error.evaluate((element) => {
    const target = element as HTMLElement & { alertChanges: number };
    target.alertChanges = 0;
    new MutationObserver(() => target.alertChanges++).observe(target, { childList: true, characterData: true, subtree: true });
  });
  await page.clock.runFor(45_001);
  await expect.poll(() => reads).toBe(2);
  expect(await error.evaluate((element) => (element as HTMLElement & { alertChanges: number }).alertChanges)).toBe(0);
});
