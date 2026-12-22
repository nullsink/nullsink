import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import corePackage from "../../core/package.json";
import { brandMarkGeometry } from "../src/data/brand";
import { launchRoutes } from "../src/data/launch-site";

const pages = [
  ["home", "index", "home"],
  ["fund", "fund", "fund"],
  ["models", "models", "models"],
  ["docs", "api", "api"],
  ["trust", "trust", "legal"],
  ["privacy", "privacy", "legal"],
  ["terms", "terms", "legal"],
  ["not-found", "404", "not-found"],
] as const;

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("canonical terminal launch architecture", () => {
  test("has one canonical route contract for the launch surface", () => {
    expect(launchRoutes.map(({ id }) => id)).toEqual(["home", "fund", "models", "docs", "guides", "trust", "privacy", "terms"]);
    expect(Object.fromEntries(launchRoutes.map((route) => [route.id, route.canonicalHref]))).toEqual({
      home:"/",
      fund:"/fund/",
      models:"/models/",
      docs:"/api/",
      guides:"/guides/",
      trust:"/trust/",
      privacy:"/privacy/",
      terms:"/terms/",
    });
  });

  test("TerminalLayout exclusively owns the shared launch frame", () => {
    const layout = source("../src/layouts/TerminalLayout.astro");
    const brandMark = source("../src/components/chrome/BrandMark.astro");

    expect(layout).toContain('import "../styles/terminal-shell.css"');
    expect(layout).toContain('import corePackage from "../../../core/package.json"');
    expect(layout).toContain('import BrandMark from "../components/chrome/BrandMark.astro"');
    expect(layout.match(/<BrandMark \/>/g)).toHaveLength(1);
    expect(layout).toContain('<a class="nav-brand" href="/" aria-label="nullsink home">');
    expect(layout).toContain('class="nav-mark" aria-hidden="true"');
    expect(layout).toContain('<span class="nav-wordmark">nullsink</span>');
    expect(layout).toContain('</a>\n        <ul>');
    expect(layout).not.toMatch(/brand-name|brand-separator|>NULLSINK</);
    expect(brandMark).toContain("brandMarkGeometry.map");
    expect(brandMarkGeometry).toHaveLength(7);
    expect(layout).toContain('class="site-nav"');
    expect(layout).toContain('class="masthead"');
    expect(layout).toContain('class="site-footer"');
    expect(layout).not.toMatch(/footer-brand|footer-version/);
    expect(layout).toContain('id="main-content" tabindex="-1"');
    expect(layout).toContain('class="skip" href="#main-content"');
    expect(layout).toContain('route.canonicalHref');
    expect(layout).toContain('currentPrimary === route.id ? "page"');
    expect(layout).toContain('currentFooter === route.id ? "page"');
    expect(layout).toContain('content={noindex ? "noindex,nofollow" : "index,follow,max-image-preview:large"}');
    expect(layout).toContain("const canonical = !noindex");
    expect(layout).toContain('href="/favicon.svg"');
    expect(layout).toContain('href="/favicon.ico"');
    expect(layout).toContain('href="/apple-touch-icon.png"');
    expect(layout).toContain('name="twitter:card" content="summary_large_image"');
    expect(layout).toContain('const version = `v${corePackage.version}`');
    expect(`v${corePackage.version}`).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(layout).not.toMatch(/BaseLayout|SiteHeader|SiteFooter|ThemeSwitch|theme\.js|data-theme/);
    expect(layout).not.toMatch(/<style\b|\sstyle=|<script(?!\b[^>]*\bsrc=)/i);
  });

  for (const [id, filename, stylesheet] of pages) {
    test(`${id} delegates its document shell to TerminalLayout`, () => {
      const page = source(`../src/pages/${filename}.astro`);

      expect(page).toContain('import TerminalLayout from "../layouts/TerminalLayout.astro"');
      expect(page).toContain("<TerminalLayout");
      expect(page).toContain(`import "../styles/pages/${stylesheet}.css"`);
      expect(page).not.toMatch(/BaseLayout|LegalLayout|SiteHeader|SiteFooter|ThemeSwitch|theme\.js|data-theme/);
      expect(page).not.toMatch(/<style\b|\sstyle=/i);
      expect(page.match(/<h1\b/g)).toHaveLength(1);
      expect(page).toContain('slot="hero"');

      if (id === "not-found") expect(page).toContain("noindex={true}");
      else expect(page).not.toContain("noindex={true}");
    });
  }

  test("only interactive launch pages request a page-scoped client module", () => {
    const expected = new Map([
      ["fund", "../scripts/fund.ts"],
      ["models", "../scripts/models.ts"],
      ["api", "../scripts/api-docs.ts"],
    ]);

    for (const [, filename] of pages) {
      const page = source(`../src/pages/${filename}.astro`);
      const script = expected.get(filename);
      if (script) {
        expect(page).toContain('slot="scripts"');
        expect(page).toContain(`src="${script}"`);
      } else {
        expect(page).not.toContain('slot="scripts"');
        expect(page).not.toMatch(/<script\b/i);
      }
    }
  });

  test("the funding mock affordance is explicit and development-only", () => {
    const page = source("../src/pages/fund.astro");

    expect(page).toContain('import.meta.env.DEV && process.env.FUND_MOCK === "1"');
    expect(page).toContain('data-fund-mock');
    expect(page).toContain('MOCK MODE / NO REAL MONEY');
    expect(page).toContain('href="/__fund-mock/"');
  });

  test("page styles cannot re-own shared navigation, brand, or footer geometry", () => {
    for (const stylesheet of ["home", "fund", "models", "api", "legal", "not-found"]) {
      const css = source(`../src/styles/pages/${stylesheet}.css`);
      expect(css).not.toMatch(/\.site-nav\s*\{|\.site-footer\s*\{|\.nav-(?:brand|mark|wordmark)\s*\{|\.brand-mark\s*\{|@keyframes ns-pulse/);
    }
  });
});
