import { test, expect, FUND_MOCK_DEMO_KEY } from "./fixtures";
import { beginNewKey, containsRawKey, expectAxeClean, openFund, revealGeneratedKey } from "./fund-helpers";

test.describe("Fund primary paths", () => {
  test("new key flow enforces save, de-duplicates a quote, and confines the raw key", async ({ page, fundMock }) => {
    await openFund(page);

    const amountInput = page.locator("[data-amount-input]");
    const amountPresets = page.locator("[data-amount-preset]");
    const preset10 = page.getByRole("button", { name: "$10", exact: true });
    const preset25 = page.getByRole("button", { name: "$25", exact: true });
    const preset100 = page.getByRole("button", { name: "$100", exact: true });
    await expect(page.locator(".rule-highlight")).toHaveCount(2);
    await expect(page.locator(".rule-highlight").first()).toHaveCSS("background-color", "rgb(51, 71, 245)");
    await expect(page.locator(".rule-highlight").first()).toHaveCSS("color", "rgb(236, 236, 230)");
    await expect(page.locator(".fund-field__optional")).toHaveCSS("background-color", "rgb(229, 255, 0)");
    await expect(page.locator(".fund-field__limit > span")).toHaveText(["MIN", "MAX"]);
    await expect(amountPresets).toHaveText(["$10", "$25", "$50", "$100"]);
    await expect(preset10).toHaveAttribute("aria-pressed", "true");
    await preset25.click();
    await expect(amountInput).toHaveValue("25");
    await expect(preset25).toHaveAttribute("aria-pressed", "true");
    await expect(preset10).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("[data-price-fee]")).toHaveText("10%");
    await expect(page.locator("[data-price-total]")).toHaveText("$27.50");
    await amountInput.fill("100");
    await expect(preset100).toHaveAttribute("aria-pressed", "true");
    await expect(preset100).toHaveCSS("background-color", "rgb(229, 255, 0)");
    await expect(page.locator("[data-price-total]")).toHaveText("$110.00");
    await amountInput.fill("25");
    await expect(preset25).toHaveAttribute("aria-pressed", "true");

    const monero = page.locator("[data-rail-option][value='monero']");
    const bitcoin = page.locator("[data-rail-option][value='bitcoin']");
    await expect(monero.locator("xpath=..")).toContainText("Private by default");
    await expect(bitcoin.locator("xpath=..")).toContainText("Public ledger");
    await amountInput.focus();
    for (const direction of ["Increase", "Decrease"]) {
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: `${direction} credit amount by $1` })).toBeFocused();
    }
    for (const amount of ["$10", "$25", "$50", "$100"]) {
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: amount, exact: true })).toBeFocused();
    }
    await page.keyboard.press("Tab");
    await expect(monero).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("[data-rail-option][value='lightning']")).toBeChecked();
    await expect(page.locator("[data-rail-option][value='lightning']")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(bitcoin).toBeChecked();
    await expect(bitcoin).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("[data-terms-input]")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator(".fund-consent a")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("[data-fund-button]")).toBeFocused();

    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.getByRole("heading", { name: "Save key" })).toBeFocused();
    await expect(page.locator(".key-warning")).toHaveText("Save this key now. The following screens will not show it. nullsink cannot recover it.");
    await expect(page.locator(".key-warning strong")).toHaveCSS("background-color", "rgb(255, 38, 51)");
    await expect(page.locator(".key-warning strong")).toHaveCSS("color", "rgb(9, 9, 10)");
    for (const target of [
      page.locator("[data-toggle-key]"),
      page.locator("[data-copy-key]"),
      page.locator("[data-saved-input]"),
      page.locator("[data-continue-button]"),
      page.locator("[data-edit-from-save]"),
      page.locator("[data-clear-from-save]"),
    ]) {
      await page.keyboard.press("Tab");
      await expect(target).toBeFocused();
    }
    const keyModuleBox = await page.locator(".key-module").boundingBox();
    expect(keyModuleBox).not.toBeNull();
    if (!keyModuleBox) throw new Error("the generated-key module has no layout box");
    expect(keyModuleBox.height).toBeLessThan(100);
    await expect(page.locator("[data-generated-key]")).toHaveAttribute("aria-label", /hidden/);
    expect(await page.locator("[data-generated-key]").innerText()).toMatch(/^0sink_•+.{4}$/);
    const token = await revealGeneratedKey(page);
    await page.locator("[data-toggle-key]").click();
    await expectAxeClean(page);

    await page.locator("[data-continue-button]").click();
    await expect(page.locator("[data-saved-input]")).toBeFocused();
    await expect(page.locator("[data-save-error]")).toContainText("Confirm that you saved the key");

    await fundMock.setMode("waiting");
    await page.locator("[data-saved-input]").check();
    await page.locator("[data-continue-button]").evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    await expect(page.locator("[data-quote-amount]")).toContainText("BTC");
    await expect(page.locator("[data-quote-address]")).toContainText("MOCK_ONLY_DO_NOT_PAY_bitcoin_");
    await expect(page.locator("[data-quote-confirmations]")).toHaveText("3 confirmations");
    await expect(page.locator("[data-wallet-link]")).toHaveAttribute("href", /^bitcoin:/);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
    expect(JSON.parse(fundMock.requestsFor("/buy")[0]?.body ?? "{}")).toMatchObject({
      credit_usd: 25,
      rail: "bitcoin",
    });
    await expectAxeClean(page);

    await fundMock.setMode("credited");
    await page.locator("[data-check-button]").click();
    await expect(page.locator("[data-stage='complete']")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Payment confirmed" })).toBeVisible();
    await expect(page.locator("[data-final-order-row]")).toContainText("Requested credit");
    await expect(page.locator("[data-final-order-row]")).toContainText("$25.00");
    await expect(page.locator("[data-stage='complete']")).not.toContainText("Order amount");
    await expectAxeClean(page);

    const balanceRequests = fundMock.requestsFor("/balance");
    expect(balanceRequests.length).toBeGreaterThan(0);
    expect(balanceRequests.some((request) => request.headers["x-api-key"] === token)).toBe(true);
    expect(fundMock.requests.filter((request) => request.path !== "/balance").some((request) => containsRawKey(request, token))).toBe(false);
    expect(balanceRequests.some((request) => request.url.includes(token) || Boolean(request.body?.includes(token)))).toBe(false);
    expect(balanceRequests.some((request) => Object.entries(request.headers)
      .some(([name, value]) => name !== "x-api-key" && value.includes(token)))).toBe(false);

    await page.locator("[data-clear-complete]").click();
    await expect(page.locator("[data-stage='setup']")).toBeVisible();
    await expect(page.locator("[data-key-input]")).toHaveValue("");
    await expect(page).toHaveURL(/\/fund\/$/);
  });

  test("an existing key can recover balance or go directly to a quote", async ({ page, fundMock }) => {
    await openFund(page);
    const key = page.locator("[data-key-input]");
    await key.fill(FUND_MOCK_DEMO_KEY);
    await expect(page.locator("[data-existing-key-toggle]")).toBeEnabled();
    await expect(page.locator("[data-fund-button]")).toHaveText("Add credit");
    await expect(page.locator("[data-recover-button]")).toBeEnabled();

    await page.locator("[data-recover-button]").click();
    await expect(page.getByRole("heading", { name: "Balance and open payment" })).toBeVisible();
    await expect(page.locator(".recovery-kicker")).toHaveCount(0);
    await expect(page.locator("[data-recovery-balance]")).toHaveText("$7.500000");
    await expect(page.locator("[data-recovery-status]")).toHaveText("No open payment");
    await expectAxeClean(page);
    await page.locator("[data-return-from-recovery]").click();
    await expect(page.locator("[data-stage='setup']")).toBeVisible();
    await expect(key).toHaveValue(FUND_MOCK_DEMO_KEY);

    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='save']")).toBeHidden();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    expect(fundMock.requestsFor("/balance").length).toBeGreaterThanOrEqual(2);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });

  test("cancel from Save clears the local key before any order exists", async ({ page, fundMock }) => {
    await beginNewKey(page);
    await page.locator("[data-clear-from-save]").click();
    await expect(page.locator("[data-stage='setup']")).toBeVisible();
    await expect(page.locator("[data-key-input]")).toHaveValue("");
    await expect(page.locator("[data-key-input]")).toBeFocused();
    await expect(page.locator("[data-generated-key]")).toHaveText("");
    expect(fundMock.snapshot().orders).toHaveLength(0);
    await expect(page).toHaveURL(/\/fund\/$/);
  });

  test("an existing key recovers its open quote after reload without buying again", async ({ page, fundMock }) => {
    await fundMock.setMode("waiting");
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);

    page.once("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await expect(page.locator("[data-amount-input]")).toBeEnabled();
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-recover-button]").click();
    await expect(page.getByRole("heading", { name: "Balance and open payment" })).toBeVisible();
    await expect(page.locator("[data-recovery-status]")).toHaveText("Open payment — nothing detected yet");
    await expect(page.locator("[data-recovery-context]")).toContainText("payment instructions cannot be restored");
    await expect(page.locator("[data-recovery-expiry-row]")).toBeVisible();
    await expect(page.locator("[data-recovery-expiry]")).toContainText(/^in /);
    await expect(page.locator("[data-recovery-new-quote]")).toBeHidden();
    await expect(page.locator("[data-wallet-link]")).not.toHaveAttribute("href", /^bitcoin:|^monero:/);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });

  test("an expired recovered order requires an explicit no-payment decision before returning", async ({ page, fundMock }) => {
    await fundMock.setMode("expired");
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);

    page.once("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await expect(page.locator("[data-amount-input]")).toBeEnabled();
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-recover-button]").click();

    await expect(page.locator("[data-recovery-status]")).toHaveText("Open payment — nothing detected yet");
    await expect(page.locator("[data-recovery-expiry]")).toHaveText("Expired");
    await expect(page.locator("[data-recovery-new-quote]")).toBeVisible();
    await expect(page.locator("[data-recovery-new-quote]")).toContainText("I did not pay");

    await page.locator("[data-recovery-new-quote]").click();
    await expect(page.locator("[data-stage='setup']")).toBeVisible();
    await expect(page.locator("[data-key-input]")).toHaveValue(FUND_MOCK_DEMO_KEY);
    expect(fundMock.requestsFor("/buy")).toHaveLength(1);
  });

  test("recovery hides quote expiry after payment is detected", async ({ page, fundMock }) => {
    await fundMock.setMode("waiting");
    await openFund(page);
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-terms-input]").check();
    await page.locator("[data-fund-button]").click();
    await expect(page.locator("[data-stage='pay']")).toBeVisible();

    await fundMock.setMode("confirming");
    page.once("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await expect(page.locator("[data-amount-input]")).toBeEnabled();
    await page.locator("[data-key-input]").fill(FUND_MOCK_DEMO_KEY);
    await page.locator("[data-recover-button]").click();

    await expect(page.locator("[data-recovery-status]")).toContainText(/confirming/i);
    await expect(page.locator("[data-recovery-expiry-row]")).toBeHidden();
  });
});
