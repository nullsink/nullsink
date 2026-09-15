import type { Page } from "@playwright/test";
import { test, expect, FUND_MOCK_DEMO_KEY } from "./fixtures";
import { expectAxeClean, openFund, revealGeneratedKey } from "./fund-helpers";
import type { RailsResponse } from "../src/lib/fund/contracts";

function configuration(): RailsResponse {
  return {
    default: "monero",
    purchase: { min_usd: 5, max_usd: 2_000, markup_multiplier: 1.1 },
    rails: [
      { name: "monero", unit: "XMR", confirmations: 10, payment_kind: "address", available: true },
      { name: "bitcoin", unit: "BTC", confirmations: 3, payment_kind: "address", available: true },
      { name: "lightning", unit: "BTC", confirmations: 0, payment_kind: "lightning_invoice", available: true },
    ],
  };
}

async function pauseClock(page: Page): Promise<void> {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
}

async function setVisible(page: Page, visible: boolean): Promise<void> {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "visible" : "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
}

test.describe("Funding availability recovery", () => {
  test("refresh preserves inputs and selection, updates terms, and revalidates without clamping", async ({ page, fundMock }, testInfo) => {
    const config = configuration();
    await page.route(/\/rails$/, (route) => route.fulfill({ json: config }));
    await page.clock.install();
    await openFund(page);
    await expect(page.locator(".fund-rail-option--loading")).toHaveCount(0);
    await expect(page.locator("[data-rail-options] > *")).toHaveCount(config.rails.length);
    await page.locator("[data-rail-field]").screenshot({ path: testInfo.outputPath("loaded-payment-methods.png") });
    await pauseClock(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-amount-input]").fill("42.50");
    const lightning = page.locator("[data-rail-option][value='lightning']");
    await lightning.check();
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-amount-input]").focus();
    config.rails[2]!.available = false;
    config.purchase = { min_usd: 50, max_usd: 100, markup_multiplier: 1.2 };
    await page.clock.runFor(5_001);
    await expect(lightning).toBeDisabled();
    await expect(lightning).toBeChecked();
    await expect(page.locator("[data-rail-hint]")).toBeVisible();
    await expect(page.locator("[data-fund-button]")).toBeDisabled();
    await expect(page.locator("[data-amount-input]")).toHaveValue("42.50");
    await expect(page.locator("[data-amount-input]")).toBeFocused();
    await expect(page.locator("[data-amount-input]")).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("[data-amount-min]")).toHaveText("$50");
    await expect(page.locator("[data-amount-max]")).toHaveText("$100");
    await expect(page.locator("[data-key-input]")).toHaveValue(FUND_MOCK_DEMO_KEY);
    await expect(page.locator("[data-terms-input]")).toBeChecked();
    config.rails[2]!.available = true;
    await page.clock.runFor(5_001);
    await expect(lightning).toBeEnabled();
    await expect(lightning).toBeChecked();
    await expect(page.locator("[data-rail-hint]")).toBeHidden();
    await expect(page.locator("[data-fund-button]")).toBeDisabled();
    await page.locator("[data-amount-input]").fill("75");
    await expect(page.locator("[data-price-fee]")).toHaveText("20%");
    await expect(page.locator("[data-price-total]")).toHaveText("$90.00");
    await expect(page.locator("[data-fund-button]")).toBeEnabled();
    await expect(page.locator("[data-rail-options] > *")).toHaveCount(config.rails.length);
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
  });

  test("saved key recovers in place and changed limits can be edited without replacing the key", async ({ page, fundMock }, testInfo) => {
    const config = configuration();
    await page.route(/\/rails$/, (route) => route.fulfill({ json: config }));
    await page.clock.install();
    await openFund(page);
    await page.locator("[data-rail-option][value='lightning']").check();
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "false");
    const key = await revealGeneratedKey(page);
    await page.locator("[data-saved-input]").check();
    await pauseClock(page);
    config.rails[2]!.available = false;
    await page.clock.runFor(5_001);
    await expect(page.locator("[data-continue-button]")).toBeDisabled();
    await expect(page.locator("[data-save-availability]")).toContainText("temporarily unavailable");
    await expect(page.locator("[data-generated-key]")).toHaveText(key);
    await expect(page.locator("[data-saved-input]")).toBeChecked();
    config.rails[2]!.available = true;
    config.purchase.markup_multiplier = 1.2;
    await page.clock.runFor(5_001);
    await expect(page.locator("[data-continue-button]")).toBeEnabled();
    await expect(page.locator("[data-save-availability]")).toContainText("20% fee · $12.00 total");
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
    config.purchase.min_usd = 20;
    await page.clock.runFor(5_001);
    await expect(page.locator("[data-continue-button]")).toBeDisabled();
    await expect(page.locator("[data-save-availability]")).toContainText("Purchase limits changed");
    // Rendering and axe use animation frames/timers; return to normal time after scheduler checks.
    await page.clock.resume();
    await page.screenshot({ path: testInfo.outputPath("saved-key-updated-limits-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("saved-key-updated-limits-mobile.png"), fullPage: true });
    await expectAxeClean(page);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator("[data-edit-from-save]").click();
    await expect(page.locator("[data-key-input]")).toHaveValue(key);
    await expect(page.locator("[data-amount-input]")).toHaveValue("10");
    await expect(page.locator("[data-terms-input]")).toBeChecked();
    await page.locator("[data-amount-input]").fill("25");
    await page.locator("[data-setup-form]").evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    await expect(page.locator("[data-generated-key]")).toHaveText(key);
    await expect(page.locator("[data-saved-input]")).toBeChecked();
    await expect(page.locator("[data-save-availability]")).toContainText("$25.00 credit");
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
    await page.locator("[data-continue-button]").click();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
    expect(JSON.parse(fundMock.requestsFor("/buy")[0]!.body!)).toMatchObject({ credit_usd: 25, rail: "lightning" });
  });

  test("editing to a new key requires saving that exact replacement key", async ({ page, fundMock }) => {
    await openFund(page);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    const firstKey = await revealGeneratedKey(page);
    await page.locator("[data-saved-input]").check();
    await page.locator("[data-edit-from-save]").click();
    await page.locator("[data-key-input]").fill("");
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    const nextKey = await revealGeneratedKey(page);
    expect(nextKey).not.toBe(firstKey);
    await expect(page.locator("[data-saved-input]")).not.toBeChecked();
    await page.locator("[data-continue-button]").click();
    await expect(page.locator("[data-save-error]")).toContainText("Confirm that you saved the key");
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
  });

  test("initial failure and all unavailable methods recover automatically", async ({ page, fundMock }) => {
    const config = configuration();
    for (const rail of config.rails) rail.available = false;
    let fail = true;
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
    await page.route(/\/rails$/, async (route) => {
      await initialGate;
      return fail
        ? route.fulfill({ status: 503, json: { error: "unavailable" } })
        : route.fulfill({ json: config });
    });
    await page.clock.install();
    await page.goto("/fund/");
    await expect(page.locator("[data-rail-hint]")).toContainText("Loading payment methods and limits");
    await expect(page.locator("[data-rail-hint]")).toBeVisible();
    releaseInitial();
    await expect(page.locator("[data-rail-hint]")).toContainText("Retrying automatically");
    await expect(page.locator("[data-rail-hint]")).toBeVisible();
    await pauseClock(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    fail = false;
    await page.clock.runFor(5_001);
    const monero = page.locator("[data-rail-option][value='monero']");
    await expect(monero).toBeChecked();
    await expect(monero).toBeDisabled();
    await expect(page.locator(".fund-rail-option--loading")).toHaveCount(0);
    await expect(page.locator("[data-rail-options] > *")).toHaveCount(config.rails.length);
    await expect(page.locator("[data-fund-button]")).toBeDisabled();
    config.rails[0]!.available = true;
    await page.clock.runFor(5_001);
    await expect(monero).toBeEnabled();
    await expect(monero).toBeChecked();
    await expect(page.locator("[data-fund-button]")).toBeEnabled();
    await expect(page.locator("[data-key-input]")).toHaveValue(FUND_MOCK_DEMO_KEY);
    await expect(page.locator("[data-terms-input]")).toBeChecked();
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
  });

  test("failed refresh retains the form, honors Retry-After across visibility changes, and recovers", async ({ page }) => {
    const config = configuration();
    let reads = 0;
    let fail = false;
    await page.route(/\/rails$/, (route) => {
      reads += 1;
      return fail
        ? route.fulfill({ status: 429, headers: { "retry-after": "20" }, json: { error: "rate_limited" } })
        : route.fulfill({ json: config });
    });
    await page.clock.install();
    await openFund(page);
    await pauseClock(page);
    await page.locator("[data-amount-input]").fill("123.45");
    await page.locator("[data-rail-option][value='lightning']").check();
    fail = true;
    await page.clock.runFor(5_001);
    await expect(page.locator("[data-fund-button]")).toBeDisabled();
    await expect(page.locator("[data-rail-hint]")).toContainText("Retrying automatically");
    await expect(page.locator("[data-rail-hint]")).toBeVisible();
    expect(reads).toBe(2);
    fail = false;
    await setVisible(page, false);
    await page.clock.runFor(5_000);
    await setVisible(page, true);
    await page.clock.runFor(14_000);
    expect(reads).toBe(2);
    await page.clock.runFor(1_001);
    await expect(page.locator("[data-fund-button]")).toBeEnabled();
    expect(reads).toBe(3);
    await expect(page.locator("[data-amount-input]")).toHaveValue("123.45");
    await expect(page.locator("[data-rail-option][value='lightning']")).toBeChecked();
  });

  test("one in-flight read and a hidden pause ignore late responses", async ({ page }) => {
    const config = configuration();
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/rails$/, async (route) => {
      reads += 1;
      if (reads === 2) {
        await gate;
        return route.fulfill({ json: { ...config, purchase: { ...config.purchase, markup_multiplier: 1.5 } } });
      }
      return route.fulfill({ json: config });
    });
    await page.clock.install();
    await openFund(page);
    await page.locator("[data-rail-option][value='lightning']").check();
    await expect(page.locator("[data-rail-hint]")).toBeHidden();
    const fieldHeight = await page.locator("[data-rail-field]").evaluate((field) => field.getBoundingClientRect().height);
    await pauseClock(page);
    await page.clock.runFor(5_001);
    await expect.poll(() => reads).toBe(2);
    await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator("[data-rail-hint]")).toBeHidden();
    expect(await page.locator("[data-rail-field]").evaluate((field) => field.getBoundingClientRect().height)).toBe(fieldHeight);
    await page.clock.runFor(5_000);
    expect(reads).toBe(2);
    await setVisible(page, false);
    release();
    await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("[data-price-fee]")).toHaveText("10%");
    await page.clock.runFor(10_000);
    expect(reads).toBe(2);
    await setVisible(page, true);
    await page.clock.runFor(1);
    await expect.poll(() => reads).toBe(3);
    await expect(page.locator("[data-price-fee]")).toHaveText("10%");
  });

  test("a read from the old setup stage cannot overwrite the saved-key stage", async ({ page, fundMock }) => {
    const config = configuration();
    let reads = 0;
    let releaseOld!: () => void;
    let releaseCurrent!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const currentGate = new Promise<void>((resolve) => { releaseCurrent = resolve; });
    await page.route(/\/rails$/, async (route) => {
      reads += 1;
      if (reads === 2) {
        await oldGate;
        return route.fulfill({ json: { ...config, purchase: { ...config.purchase, markup_multiplier: 1.5 } } });
      }
      if (reads === 3) await currentGate;
      return route.fulfill({ json: config });
    });
    await page.clock.install();
    await openFund(page);
    await pauseClock(page);
    await page.clock.runFor(5_001);
    await expect.poll(() => reads).toBe(2);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    releaseOld();
    await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "false");
    await page.clock.runFor(1);
    await expect.poll(() => reads).toBe(3);
    await expect(page.locator("[data-save-availability]")).toContainText("10% fee · $11.00 total");
    await expect(page.locator("[data-price-fee]")).toHaveText("10%");
    releaseCurrent();
    await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("[data-stage='save']")).toBeVisible();
    expect(fundMock.requestsFor("/buy")).toHaveLength(0);
  });

  test("discovery stops on payment and recovery screens and refreshes when returning", async ({ page, fundMock }) => {
    await page.clock.install();
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await pauseClock(page);
    const paymentReads = fundMock.requestsFor("/rails").length;
    await page.clock.runFor(10_001);
    expect(fundMock.requestsFor("/rails")).toHaveLength(paymentReads);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await page.clock.runFor(1);
    await expect(page.locator("[data-amount-input]")).toBeEnabled();
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-recover-button]").click();
    await expect(page.locator("[data-stage='recover']")).toBeVisible();
    const recoveryReads = fundMock.requestsFor("/rails").length;
    await page.clock.runFor(10_001);
    expect(fundMock.requestsFor("/rails")).toHaveLength(recoveryReads);
    await page.locator("[data-return-from-recovery]").click();
    await page.clock.runFor(1);
    await expect.poll(() => fundMock.requestsFor("/rails").length).toBe(recoveryReads + 1);
    await expect(page.locator("[data-key-input]")).toHaveValue(FUND_MOCK_DEMO_KEY);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });
});
