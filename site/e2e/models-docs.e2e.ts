import { expect, test } from "./fixtures";

test.describe("Models catalogue", () => {
  test("filters by provider and model, restores history, and clears", async ({ page }) => {
    await page.goto("/models/");
    const form = page.getByRole("search", { name: "Filter model catalogue" });
    const query = page.getByLabel("Model ID or nullsink route");
    const provider = page.getByLabel("Provider", { exact: true });
    const apply = page.getByRole("button", { name: "Apply" });
    const rows = page.locator("[data-model-row]");
    const total = await rows.count();
    expect(total).toBeGreaterThan(0);

    await expect(form).toBeVisible();
    await provider.selectOption("tinfoil");
    await apply.click();
    await expect(page).toHaveURL(/\?provider=tinfoil$/);
    await expect(page.locator("[data-provider-rack]:visible")).toHaveCount(1);
    await expect(page.locator("[data-provider-rack]:visible")).toHaveAttribute("data-provider-rack", "tinfoil");

    const providerModelIds = await page.locator("[data-model-row]:visible [data-model-code]").allTextContents();
    const modelId = providerModelIds[0];
    // Model search matches substrings: a base ID can also match variants such as GLM-5.3 Flash.
    const matchingModelIds = providerModelIds.filter((id) => id.includes(modelId));
    await query.fill(modelId);
    await apply.click();
    await expect(page.locator("[data-model-row]:visible [data-model-code]")).toHaveText(matchingModelIds);
    await expect(page.locator("[data-result-count]")).toContainText(`${matchingModelIds.length} of ${total}`);

    await query.fill("no-model-can-have-this-id");
    await apply.click();
    await expect(page.locator("[data-model-row]:visible")).toHaveCount(0);
    await expect(page.locator("[data-catalogue-empty]")).toBeVisible();

    await page.goBack();
    await expect(query).toHaveValue(modelId);
    await expect(page.locator("[data-model-row]:visible [data-model-code]")).toHaveText(matchingModelIds);
    await page.goBack();
    await expect(query).toHaveValue("");
    await expect(provider).toHaveValue("tinfoil");

    await page.goForward();
    await expect(query).toHaveValue(modelId);
    await expect(page.locator("[data-model-row]:visible [data-model-code]")).toHaveText(matchingModelIds);
    await page.goForward();
    await expect(query).toHaveValue("no-model-can-have-this-id");
    await expect(page.locator("[data-catalogue-empty]")).toBeVisible();

    await page.getByRole("link", { name: "Clear" }).click();
    await expect(page).toHaveURL(/\/models\/$/);
    await expect(page.locator("[data-model-row]:visible")).toHaveCount(total);
    await expect(query).toBeFocused();
  });

  test("clipboard denial selects the exact visible model ID", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await page.goto("/models/");

    const button = page.locator("[data-copy-model]").first();
    const modelId = await button.getAttribute("data-copy-model");
    expect(modelId).toBeTruthy();
    await button.click();
    await expect(button).toHaveText("Selected");
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(modelId);
    await expect(page.locator("[data-copy-status]")).toContainText("selected for manual copying");
  });

  test("the static catalogue remains readable when its module is missing", async ({ page }) => {
    await page.route(/\/_assets\/.*\.js$/, (route) => route.abort());
    await page.goto("/models/");
    await expect(page.locator("[data-catalogue-form]")).toBeHidden();
    expect(await page.locator("[data-model-row]").count()).toBeGreaterThan(0);
    await expect(page.locator("[data-provider-rack]").first()).toBeVisible();
  });
});

test.describe("API documentation", () => {
  test("wire selection is reflected in the URL and browser history", async ({ page }) => {
    await page.goto("/api/");
    await expect(page.locator("[data-wire-panel='chat']")).toBeVisible();
    await expect(page.locator("[data-wire-panel='messages']")).toBeHidden();

    await page.getByRole("link", { name: /Messages/ }).click();
    await expect(page).toHaveURL(/\/api\/\?wire=messages#first-request$/);
    await expect(page.locator("[data-wire-panel='messages']")).toBeVisible();
    await expect(page.locator("[data-wire-panel='chat']")).toBeHidden();

    await page.goBack();
    await expect(page.locator("[data-wire-panel='chat']")).toBeVisible();
    await expect(page.locator("[data-wire-choice='chat']")).toHaveAttribute("aria-current", "page");
  });

  test("clipboard denial selects the complete command", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await page.goto("/api/");

    const target = page.locator("#first-command-chat");
    const expected = await target.innerText();
    const copy = page.getByRole("button", { name: "Copy Complete curl request" }).first();
    await copy.click();
    await expect(copy).toHaveText("Retry");
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(expected);
    await expect(page.locator("[data-copy-status]")).toContainText("selected for manual copying");
  });

  test("the static manual remains readable when its module crashes", async ({ page }) => {
    await page.route(/\/_assets\/.*\.js$/, (route) => route.fulfill({
      contentType: "text/javascript",
      body: "throw new Error('synthetic docs module crash')",
    }));
    await page.goto("/api/");
    await expect(page.getByRole("heading", { name: "First request", exact: true })).toBeVisible();
    await expect(page.locator("[data-wire-panel]")).toHaveCount(3);
    await expect(page.locator("[data-wire-panel='chat']")).toBeVisible();
    await expect(page.locator("[data-wire-panel='responses']")).toBeVisible();
    await expect(page.locator("[data-wire-panel='messages']")).toBeVisible();
  });
});

test.describe("no-JavaScript fallbacks", () => {
  test("Home remains a complete navigable document", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Fund", exact: true })).toHaveAttribute("href", "/fund/");
    await context.close();
  });

  test("Models exposes the complete static catalogue without misleading controls", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    const page = await context.newPage();
    await page.goto("/models/");
    await expect(page.locator("[data-catalogue-form]")).toBeHidden();
    expect(await page.locator("[data-model-row]").count()).toBeGreaterThan(0);
    expect(await page.locator("[data-model-row][hidden]").count()).toBe(0);
    await expect(page.locator("[data-copy-model]").first()).toBeHidden();
    await context.close();
  });

  test("Docs exposes every request wire without requiring its picker", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    const page = await context.newPage();
    await page.goto("/api/");
    await expect(page.locator("[data-wire-panel]")).toHaveCount(3);
    for (const key of ["chat", "responses", "messages"]) {
      await expect(page.locator(`[data-wire-panel='${key}']`)).toBeVisible();
    }
    await expect(page.locator("[data-copy-target]").first()).toBeHidden();
    await context.close();
  });
});
