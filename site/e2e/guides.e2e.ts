import { expect, test } from "./fixtures";

const guidePath = "/guides/claude-code/";

test.describe("Articles", () => {
  test("the directory opens a complete article with working section links", async ({ page }) => {
    await page.goto("/guides/");
    await expect(page.getByRole("heading", { level: 1, name: /^Articles\.?$/ })).toBeVisible();
    await page.locator(`main a[href='${guidePath}']`).first().click();
    await expect(page).toHaveURL(new RegExp(`${guidePath}$`));
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Claude Code");
    await expect(page.locator("article.guide-content")).toContainText("ANTHROPIC_AUTH_TOKEN");

    const contents = page.getByRole("navigation", { name: "On this page" });
    await contents.locator("a[href='#troubleshooting']").click();
    await expect(page).toHaveURL(/#troubleshooting$/);
    await expect(page.getByRole("heading", { name: "Troubleshooting", exact: true })).toBeInViewport();
    await expect(page.locator(".site-nav [aria-current='page']")).toHaveAttribute("href", "/guides/");
  });

  test("copy writes the complete configuration without button labels", async ({ page }) => {
    let copied = "";
    await page.exposeFunction("captureGuideClipboard", (value: string) => { copied = value; });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (value: string) => (window as unknown as {
            captureGuideClipboard(value: string): Promise<void>;
          }).captureGuideClipboard(value),
        },
      });
    });
    await page.goto(guidePath);

    const copy = page.locator("article [data-copy-target]").first();
    await expect(copy).toBeVisible();
    const target = await copy.getAttribute("data-copy-target");
    expect(target).toBeTruthy();
    const expected = await page.locator(`[id='${target}']`).innerText();
    expect(expected).toContain("ANTHROPIC_BASE_URL");
    await copy.click();
    await expect.poll(() => copied).toBe(expected);
    await expect(page.locator("[data-copy-status]")).toContainText(/copied/i);

    const profileTip = page.locator(".guide-callout-tip");
    await expect(profileTip).toContainText("Prefer to keep nullsink separate");
    const profileCode = await profileTip.locator("pre code").innerText();
    expect(profileCode).toContain("alias claude-nullsink=");
    await profileTip.locator("[data-copy-target]").click();
    await expect.poll(() => copied).toBe(profileCode);
  });

  test("article links open a separate tab without losing the guide", async ({ page }) => {
    await page.goto(guidePath);
    const [destination] = await Promise.all([
      page.waitForEvent("popup"),
      page.locator("article a[href='/models/']").first().click(),
    ]);
    try {
      await expect(destination).toHaveURL(/\/models\/$/);
      await expect(destination.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`${guidePath}$`));
      expect(await destination.evaluate(() => window.opener === null)).toBe(true);
    } finally {
      await destination.close();
    }
  });

  test("clipboard denial selects the complete code for manual copying", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await page.goto(guidePath);

    const copy = page.locator("article [data-copy-target]").first();
    const target = await copy.getAttribute("data-copy-target");
    const expected = await page.locator(`[id='${target}']`).innerText();
    await copy.click();
    // Browser selection omits the Markdown renderer's final newline after the code block.
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().replace(/\n$/, "")))
      .toBe(expected.replace(/\n$/, ""));
    await expect(page.locator("[data-copy-status]")).toContainText("selected for manual copying");
  });

  test("the article stays readable and linked without JavaScript", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    try {
      const page = await context.newPage();
      await page.goto("/guides/");
      await page.locator(`main a[href='${guidePath}']`).first().click();
      await expect(page.locator("article.guide-content")).toContainText("ANTHROPIC_BASE_URL");
      await expect(page.locator("article table").first()).toBeVisible();
      await expect(page.locator("[data-copy-target]").first()).toBeHidden();
      await page.getByRole("navigation", { name: "On this page" })
        .locator("a[href='#connect-claude-code']").click();
      await expect(page).toHaveURL(/#connect-claude-code$/);
      await expect(page.getByRole("heading", { name: "Connect Claude Code", exact: true })).toBeInViewport();
    } finally {
      await context.close();
    }
  });

  test("narrow screens keep code and tables within their scroll regions", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 780 });
    await page.goto(guidePath);
    const regions = page.locator("article [data-scroll-region]");
    expect(await regions.count()).toBeGreaterThan(0);
    for (const region of await regions.all()) {
      expect(await region.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= document.documentElement.clientWidth + 1;
      })).toBe(true);
    }
    const overflowIndex = await regions.evaluateAll((elements) => elements.findIndex((element) =>
      element.scrollWidth > element.clientWidth + 1,
    ));
    expect(overflowIndex).toBeGreaterThan(-1);
    const overflowing = regions.nth(overflowIndex);
    await expect(overflowing).toHaveAttribute("tabindex", "0");
    await overflowing.focus();
    await expect(overflowing).toBeFocused();
    await expect.poll(() => page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    )).toBe(true);
  });

  test("an unknown guide returns the existing noindexed 404", async ({ page }) => {
    const response = await page.goto("/guides/definitely-missing-e2e/");
    expect(response?.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "404." })).toBeVisible();
    await expect(page.locator("meta[name='robots']")).toHaveAttribute("content", "noindex,nofollow");
  });
});
