import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  builtDocuments,
  filesUnder,
  landmark,
  pageScriptPattern,
  readSiteText,
  scriptSources,
  sha256,
  siteFile,
} from "./helpers/static-output.mjs";

const primaryHrefs = ["/", "/fund/", "/models/", "/api/"];
const deferredOutput = [
  "trust/index.html",
  "socials/index.html",
  "blog/index.html",
  "rss.xml",
];
const developmentRoutePattern = /\/__[a-z0-9][a-z0-9-]*(?:\/|\b)/i;
const developmentHeaderPattern = /x-nullsink-fund-mock\b/i;
const developmentCopyPattern = /DEVELOPMENT ONLY|DEMO \/ NO REAL MONEY|MOCK MODE \/ NO REAL MONEY|MOCK_ONLY_DO_NOT_PAY|nullsink-mock:/i;
const canonicalAssetDigests = {
  "favicon.ico": "68b38a420f5ef9780e2629339e05983212d51913185e95eaaaa272335e920867",
  "favicon.svg": "36ce0264b3d90bdcd658e1f8bcaa2c56cd2e5aab832d6b6e26ea7a0c839271bb",
  "apple-touch-icon.png": "642081308397f778227e283105569a2dc9fb290da2fd3b35de8317c011dbaa72",
  "og.png": "49f24cdd99d84029215f98cf706c9f47921cd03fed38d77fc9b67505ee2c9ae7",
  ".well-known/security.txt": "d12e30d49412e02bc6496416aacf8dae581e64fbc594f9579d432e6b8ff94dcf",
  ".well-known/security-pgp.asc": "98bbb3c9783af49199df624e5b0153c5df7e78c9ae4c26a7d0ea3ea05398a77c",
};

test("the terminal launch routes are the complete static document surface", async () => {
  assert.equal(
    await readSiteText("dist/.nullsink-site-contract-v1"),
    "canonical-static-site-v1\n",
    "the deploy contract marker is missing or malformed",
  );
  for (const route of builtDocuments) {
    const html = await readSiteText(`dist/${route.file}`);
    const primary = landmark(html, "site-nav");
    const footer = landmark(html, "footer-links");
    const footerElement = html.match(/<footer class="site-footer">[\s\S]*?<\/footer>/);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);

    assert.match(html, /^<!doctype html><html lang="en">/i, `${route.file} is not a terminal document`);
    assert.equal([...html.matchAll(/<h1\b/g)].length, 1, `${route.file} must have one H1`);
    assert.match(html, /<main id="main-content" tabindex="-1">/);
    assert.match(html, /<header class="masthead"/);
    assert.ok(footerElement, `${route.file} is missing its footer`);
    assert.match(html, /<a class="skip" href="#main-content">Skip to content<\/a>/);
    assert.equal([...html.matchAll(/class="brand-mark"/g)].length, 1);
    assert.equal([...html.matchAll(/<rect\b/g)].length, 7);
    assert.match(primary, /<a class="nav-brand" href="\/" aria-label="nullsink home">\s*<span class="nav-mark" aria-hidden="true">[\s\S]*?class="brand-mark"[\s\S]*?<\/span>\s*<span class="nav-wordmark">nullsink<\/span>\s*<\/a>\s*<ul>/);
    assert.doesNotMatch(html, />NULLSINK</);
    assert.match(html, /<div class="masthead-top">\s*<span class="product-label">[^<]+<\/span>/);
    assert.match(html, /<span class="build-version">v\d+\.\d+\.\d+<\/span>/);
    assert.doesNotMatch(footerElement[0], /class="(?:nav-brand|nav-mark|nav-wordmark|brand-mark|build-version)"/);
    assert.equal(new Set(ids).size, ids.length, `${route.file} contains duplicate IDs`);
    for (const match of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(ids.includes(match[1]), `${route.file} links to missing #${match[1]}`);
    }

    for (const href of primaryHrefs) assert.match(primary, new RegExp(`href="${href.replaceAll("/", "\\/")}"`));
    assert.match(footer, /href="\/privacy\/"/);
    assert.match(footer, /href="\/terms\/"/);
    assert.match(footer, /class="footer-links__row" role="group" aria-label="Site links"/);
    assert.match(footer, /class="footer-links__row" role="group" aria-label="Community links"/);
    assert.match(footer, /href="https:\/\/gitlab\.com\/c99e\/nullsink"/);
    assert.match(footer, /href="https:\/\/discord\.gg\/zE4jEcgTfS" rel="noreferrer noopener" aria-label="Join nullsink on Discord"/);
    assert.match(footer, /href="https:\/\/matrix\.to\/#\/#nullsink:matrix\.org" rel="noreferrer noopener" aria-label="Join nullsink on Matrix"/);
    assert.match(footer, /href="https:\/\/x\.com\/usenullsink" rel="noreferrer noopener" aria-label="Follow nullsink on X \(@usenullsink\)"/);
    assert.match(footer, /href="mailto:admin@nullsink\.is"/);
    assert.match(footer, /href="\/\.well-known\/security\.txt"/);

    const currentLandmark = route.current === "primary" ? primary : route.current === "footer" ? footer : "";
    const otherLandmark = route.current === "primary" ? footer : primary;
    if (route.current) {
      assert.equal([...currentLandmark.matchAll(/aria-current="page"/g)].length, 1);
      assert.match(currentLandmark, new RegExp(`href="${route.href.replaceAll("/", "\\/")}" aria-current="page"`));
      assert.doesNotMatch(otherLandmark, /aria-current="page"/);
    } else {
      assert.doesNotMatch(primary + footer, /aria-current="page"/);
    }

    if (route.indexable) {
      const canonical = route.href === "/" ? "https://nullsink.is/" : `https://nullsink.is${route.href}`;
      assert.match(html, /name="robots" content="index,follow"/);
      assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), `${route.file} has the wrong canonical URL`);
    } else {
      assert.match(html, /name="robots" content="noindex,nofollow"/);
      assert.doesNotMatch(html, /<link rel="canonical"/);
    }

    const sources = scriptSources(html);
    if (route.script) {
      assert.equal(sources.length, 1, `${route.file} must have one page-scoped script`);
      assert.match(sources[0], pageScriptPattern(route.script));
    } else {
      assert.deepEqual(sources, [], `${route.file} should be zero-script`);
    }
    assert.doesNotMatch(html, /<script(?!\b[^>]*\bsrc=)[^>]*>/i);
    assert.doesNotMatch(html, /<style\b|\sstyle=/i);
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc="(?:https?:)?\/\//i);
    assert.doesNotMatch(html, /\sdata-theme(?:=|\s)/i);
    assert.doesNotMatch(html, developmentRoutePattern);
    assert.doesNotMatch(html, developmentCopyPattern);
    assert.doesNotMatch(html, /react|__next|onClick=/i);

    if (route.href === "/") {
      assert.match(html, /<h1 id="home-title">Anonymous<br>AI API Access<\/h1>/);
      assert.doesNotMatch(html, /AI API Access\.<br>No account/);
    }
  }
});

test("deferred and development instruments never enter static output", async () => {
  const dist = siteFile("dist/");
  const files = await filesUnder(dist);
  const relativePaths = files.map((file) => decodeURIComponent(file.pathname.slice(dist.pathname.length)));

  for (const deferred of deferredOutput) {
    assert.ok(!relativePaths.includes(deferred), `${deferred} is deferred but was emitted`);
  }
  assert.ok(relativePaths.every((path) => !/(?:^|\/)__[^/]+/.test(path)), "a development route was emitted");

  for (const file of files.filter((candidate) => /\.(?:css|html|js|json|xml)$/.test(candidate.pathname))) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, developmentRoutePattern, file.pathname);
    assert.doesNotMatch(source, developmentHeaderPattern, file.pathname);
    assert.doesNotMatch(source, developmentCopyPattern, file.pathname);
  }
});

test("the sitemap contains only the indexable terminal launch routes", async () => {
  const files = await filesUnder(siteFile("dist/"));
  const pageMaps = files.filter((candidate) => /sitemap-\d+\.xml$/.test(candidate.pathname));
  assert.ok(pageMaps.length > 0, "no page sitemap was emitted");
  const locations = [];
  for (const file of pageMaps) {
    const xml = await readFile(file, "utf8");
    locations.push(...[...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]));
    assert.doesNotMatch(xml, /\/__|\/404(?:\/|\.html)|\/trust\/|\/socials\/|\/blog\//);
  }
  assert.deepEqual(locations.sort(), [
    "https://nullsink.is/",
    "https://nullsink.is/api/",
    "https://nullsink.is/fund/",
    "https://nullsink.is/models/",
    "https://nullsink.is/privacy/",
    "https://nullsink.is/terms/",
  ]);
});

test("robots.txt publishes the canonical sitemap and crawler policy", async () => {
  const robots = await readSiteText("dist/robots.txt");

  assert.match(robots, /^User-agent: \*\nAllow: \/$/m);
  assert.match(robots, /^Sitemap: https:\/\/nullsink\.is\/sitemap-index\.xml$/m);

  for (const agent of ["GPTBot", "ClaudeBot", "CCBot"]) {
    assert.match(robots, new RegExp(`^User-agent: ${agent}\\nDisallow: /$`, "m"));
  }
  for (const agent of ["OAI-SearchBot", "ChatGPT-User", "PerplexityBot", "Perplexity-User", "Claude-SearchBot", "Claude-User"]) {
    assert.match(robots, new RegExp(`^User-agent: ${agent}\\nAllow: /$`, "m"));
  }

  assert.doesNotMatch(robots, /^User-agent: Google-Extended$/m);
  assert.doesNotMatch(robots, /https:\/\/nullsink\.is\/sitemap\.xml(?:\s|$)/);
});

test("the canonical site carries the official browser and social artwork", async () => {
  for (const name of ["favicon.ico", "favicon.svg", "apple-touch-icon.png", "og.png"]) {
    const canonical = await readFile(siteFile(`dist/${name}`));
    const official = await readFile(siteFile(`public/${name}`));
    assert.equal(sha256(official), canonicalAssetDigests[name], `${name} changed without updating the brand contract`);
    assert.deepEqual(canonical, official, `${name} drifted from the official brand asset`);
  }

  for (const route of builtDocuments) {
    const html = await readSiteText(`dist/${route.file}`);
    assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="48x48">/);
    assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/);
    assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/);
    assert.match(html, /<meta property="og:image" content="https:\/\/nullsink\.is\/og\.png">/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  }
});

test("security contact files migrate byte-for-byte", async () => {
  for (const file of ["security.txt", "security-pgp.asc"]) {
    const source = await readSiteText(`public/.well-known/${file}`);
    const built = await readSiteText(`dist/.well-known/${file}`);
    assert.equal(
      sha256(source),
      canonicalAssetDigests[`.well-known/${file}`],
      `${file} changed without updating the security-contact contract`,
    );
    assert.equal(built, source);
  }
});
