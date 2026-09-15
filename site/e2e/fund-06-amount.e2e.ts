import { test, expect, FUND_MOCK_DEMO_KEY } from "./fixtures";
import { expectAxeClean, openFund } from "./fund-helpers";

test("amount arrows move by a dollar, preserve cents, and respect purchase limits", async ({ page, fundMock }, testInfo) => {
  await openFund(page);
  const amount = page.locator("[data-amount-input]");
  const increase = page.getByRole("button", { name: "Increase credit amount by $1" });
  const decrease = page.getByRole("button", { name: "Decrease credit amount by $1" });
  const fund = page.locator("[data-fund-button]");
  const preset10 = page.getByRole("button", { name: "$10", exact: true });

  await increase.click();
  await expect(amount).toHaveValue("11");
  await expect(preset10).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-price-total]")).toHaveText("$12.10");
  await decrease.click();
  await expect(amount).toHaveValue("10");
  await expect(preset10).toHaveAttribute("aria-pressed", "true");

  await amount.fill("10.25");
  await amount.press("ArrowUp");
  await expect(amount).toHaveValue("11.25");
  await amount.press("ArrowDown");
  await expect(amount).toHaveValue("10.25");
  await decrease.click();
  await expect(amount).toHaveValue("9.25");
  await increase.click();
  await expect(amount).toHaveValue("10.25");
  expect(await amount.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
  await expect(fund).toBeEnabled();

  await amount.fill("5.25");
  await decrease.click();
  await expect(amount).toHaveValue("5");
  await amount.press("ArrowDown");
  await expect(amount).toHaveValue("5");
  await amount.fill("1999.75");
  await amount.press("ArrowUp");
  await expect(amount).toHaveValue("2000");
  await increase.click();
  await expect(amount).toHaveValue("2000");

  for (const invalid of ["10.005", "4.99", "2000.01", ""]) {
    await amount.fill(invalid);
    await expect(amount).toHaveAttribute("aria-invalid", "true");
    await expect(fund).toBeDisabled();
  }
  expect(fundMock.requestsFor("/buy")).toHaveLength(0);
  await amount.fill("10.25");
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath("amount-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 320, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("amount-mobile.png"), fullPage: true });
  await expectAxeClean(page);
  await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
  await page.locator("[data-terms-input]").check();
  await fund.click();
  await expect(page.locator("[data-stage='pay']")).toBeVisible();
  expect(JSON.parse(fundMock.requestsFor("/buy")[0]?.body ?? "{}")).toMatchObject({ credit_usd: 10.25 });
});

test("amount arrows use refreshed fractional limits", async ({ page }) => {
  const config = {
    default: "monero",
    purchase: { min_usd: 5, max_usd: 2000, markup_multiplier: 1.1 },
    rails: [{ name: "monero", unit: "XMR", confirmations: 10, payment_kind: "address", available: true }],
  };
  await page.route(/\/rails$/, (route) => route.fulfill({ json: config }));
  await page.clock.install();
  await openFund(page);
  const amount = page.locator("[data-amount-input]");
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await amount.fill("10.25");
  config.purchase.min_usd = 10.50;
  config.purchase.max_usd = 20.75;
  await page.clock.runFor(5001);
  await expect(amount).toHaveValue("10.25");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.press("ArrowUp");
  await expect(amount).toHaveValue("11.25");
  await amount.press("ArrowDown");
  await expect(amount).toHaveValue("10.5");
  await amount.fill("20.25");
  await page.getByRole("button", { name: "Increase credit amount by $1" }).click();
  await expect(amount).toHaveValue("20.75");
  await amount.press("ArrowUp");
  await expect(amount).toHaveValue("20.75");
  await amount.press("ArrowDown");
  await expect(amount).toHaveValue("19.75");
});
