import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";
import { publishedGuidePaths } from "./guide-helpers";

const canonicalPages = [
  { path: "/", current: "Home" },
  { path: "/fund/", current: "Fund" },
  { path: "/models/", current: "Models" },
  { path: "/api/", current: "Docs" },
  { path: "/guides/", current: "Articles" },
  ...publishedGuidePaths.map((path) => ({ path, current: "Articles" })),
  { path: "/trust/", current: "Trust model" },
  { path: "/privacy/", current: "Privacy" },
  { path: "/terms/", current: "Terms" },
] as const;

test.describe("canonical shell", () => {
  for (const { path, current } of canonicalPages) {
    test(`${path} exposes one current destination and one page heading`, async ({ page }) => {
      await page.goto(path);

      const primary = page.getByRole("navigation", { name: "Primary navigation" });
      const shellCurrent = page.locator(".site-nav [aria-current='page'], .site-footer [aria-current='page']");
      await expect(primary.getByRole("link", { name: "nullsink home" })).toHaveAttribute("href", "/");
      await expect(shellCurrent).toHaveCount(1);
      await expect(shellCurrent).toHaveText(current);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    });
  }

  test("skip navigation reaches the main landmark", async ({ page }) => {
    await page.goto("/");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main-content")).toBeFocused();
  });

  test("primary navigation follows the visual keyboard order", async ({ page }) => {
    await page.goto("/");
    const expected = [
      page.getByRole("link", { name: "Skip to content" }),
      page.getByRole("link", { name: "nullsink home" }),
      page.getByRole("link", { name: "Home", exact: true }),
      page.getByRole("link", { name: "Fund", exact: true }),
      page.getByRole("link", { name: "Models", exact: true }),
      page.getByRole("link", { name: "Docs", exact: true }),
      page.getByRole("link", { name: "Articles", exact: true }),
    ];
    for (const link of expected) {
      await page.keyboard.press("Tab");
      await expect(link).toBeFocused();
    }
  });

  test("unknown paths return the real noindexed 404", async ({ page }) => {
    const response = await page.goto("/definitely-missing-e2e/");
    expect(response?.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "404." })).toBeVisible();
    await expect(page.locator("meta[name='robots']")).toHaveAttribute("content", "noindex,nofollow");
    await expect(page.locator(".site-nav [aria-current='page'], .site-footer [aria-current='page']")).toHaveCount(0);
  });
});

test.describe("reflow and user preferences", () => {
  for (const { path } of canonicalPages) {
    test(`${path} reflows without page-level overflow at 320px`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 780 });
      await page.goto(path);
      if (path === "/fund/") {
        await expect(page.locator("[data-amount-input]")).toBeEnabled();
        await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "false");
      }
      await expect.poll(() => page.evaluate(() =>
        document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      )).toBe(true);
    });
  }

  test("the brand animation respects reduced motion", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await expect(page.locator(".brand-mark rect").first()).toHaveCSS("animation-name", "none");
  });

  test("the Home shell reflows at a 640px CSS viewport", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 720 });
    await page.goto("/");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
  });

  test("forced colors preserve a visible wordmark and keyboard focus", async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active" });
    await page.goto("/");
    const brand = page.getByRole("link", { name: "nullsink home" });
    await brand.focus();
    await expect(page.locator(".nav-wordmark")).toHaveCSS("forced-color-adjust", "none");
    expect(await brand.evaluate((node) => getComputedStyle(node).outlineStyle)).not.toBe("none");
  });
});

test.describe("accessibility smoke", () => {
  for (const path of [...canonicalPages.map(({ path }) => path), "/definitely-missing-e2e/"]) {
    test(`${path} has no automated WCAG A/AA violations`, async ({ page }) => {
      await page.goto(path);
      if (path === "/fund/") {
        await expect(page.locator("[data-amount-input]")).toBeEnabled();
        await expect(page.locator("[data-rail-options]")).toHaveAttribute("aria-busy", "false");
      }
      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(results.violations).toEqual([]);
    });
  }
});
