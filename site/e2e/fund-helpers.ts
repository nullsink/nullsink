import type { Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  type FundMockFixture,
  type RecordedFundRequest,
} from "./fixtures";

export async function openFund(page: Page): Promise<void> {
  await page.goto("/fund/");
  await expect(page.locator("[data-fund-init]")).toBeHidden();
  await expect(page.locator("[data-amount-input]")).toBeEnabled();
  await expect(page.locator("[data-fund-button]")).toBeEnabled();
  await expect(page.locator("[data-amount-min]")).toHaveText("$5");
  await expect(page.locator("[data-amount-max]")).toHaveText("$2,000");
  await expect(page.locator("[data-price-fee]")).toHaveText("10%");
  await expect(page.locator("[data-price-total]")).toHaveText("$11.00");
}

export async function beginNewKey(page: Page): Promise<void> {
  await openFund(page);
  await page.locator("[data-terms-input]").check();
  await page.locator("[data-fund-button]").click();
  await expect(page.locator("[data-stage='save']")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Save key" })).toBeFocused();
}

export async function revealGeneratedKey(page: Page): Promise<string> {
  await page.locator("[data-toggle-key]").click();
  const token = await page.locator("[data-generated-key]").innerText();
  expect(token.startsWith("0sink_")).toBe(true);
  return token;
}

export async function requestNewQuote(page: Page, fundMock: FundMockFixture, mode = "waiting"): Promise<void> {
  await fundMock.setMode(mode);
  await page.locator("[data-saved-input]").check();
  await page.locator("[data-continue-button]").click();
}

export async function expectAxeClean(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(results.violations).toEqual([]);
}

export function containsRawKey(request: RecordedFundRequest, token: string): boolean {
  return request.url.includes(token)
    || Boolean(request.body?.includes(token))
    || Object.values(request.headers).some((value) => value.includes(token));
}
