import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import { guideDocuments, readSiteText, scriptSources, siteFile } from "./helpers/static-output.mjs";

test("the guides directory exposes every published article as an ordinary static link", async () => {
  const html = await readSiteText("dist/guides/index.html");

  assert.match(html, /<h1\b[^>]*>Articles\.?<\/h1>/);
  assert.deepEqual(scriptSources(html), []);
  assert.ok(guideDocuments.some(({ href }) => href === "/guides/claude-code/"));
  for (const guide of guideDocuments) {
    assert.ok(html.includes(`href="${guide.href}"`), `${guide.href} is missing from the guides directory`);
  }
  assert.doesNotMatch(html, /href="\/guides\/guide\/"/);
});

test("published Markdown renders complete articles, linked contents, and accessible code controls", async () => {
  for (const guide of guideDocuments) {
    const html = await readSiteText(`dist/${guide.file}`);
    const article = html.match(/<article\b[^>]*class="[^"]*\bguide-content\b[^"]*"[^>]*>[\s\S]*?<\/article>/)?.[0];
    assert.ok(article, `${guide.href} has no rendered Markdown article`);
    assert.match(html, /<nav\b[^>]*aria-label="On this page"/);
    assert.match(article, /<h2\b[^>]*id="[^"]+"/);

    for (const match of article.matchAll(/<h2\b[^>]*id="([^"]+)"/g)) {
      assert.ok(html.includes(`href="#${match[1]}"`), `${guide.href} omits ${match[1]} from its contents`);
    }
    for (const match of article.matchAll(/<button\b[^>]*data-copy-target="([^"]+)"[^>]*>/g)) {
      assert.match(match[0], /\bhidden(?:\s|>)/);
      assert.ok(match[0].includes(`aria-controls="${match[1]}"`));
      assert.ok(article.includes(`id="${match[1]}"`));
    }
    assert.match(html, /data-copy-status/);
    assert.doesNotMatch(html, /<style\b|\sstyle=/i);
    assert.doesNotMatch(html, /\.local\/blog|guide-skeleton|claude-code-example\.md/);
  }
});

test("the Claude Code guide keeps connection settings and optional controls in a single document", async () => {
  const html = await readSiteText("dist/guides/claude-code/index.html");
  assert.match(html, /ANTHROPIC_BASE_URL/);
  assert.match(html, /ANTHROPIC_AUTH_TOKEN/);
  assert.match(html, /ANTHROPIC_MODEL/);
  assert.match(html, /PASTE_YOUR_NULLSINK_KEY/);
  assert.match(html, /~\/.claude\/settings\.json/);
  assert.match(html, /id="connect-claude-code"/);
  assert.match(html, /id="optional-settings"/);
  assert.match(html, /DISABLE_TELEMETRY/);
  assert.match(html, /id="troubleshooting"/);
  assert.match(html, /id="what-this-setup-keeps-private"/);
  assert.match(html, /role="region"[^>]*data-scroll-region|data-scroll-region[^>]*role="region"/);
  assert.match(html, /<table\b/);
  assert.doesNotMatch(html, /0sink_[A-Za-z0-9_-]{40,}/);
});

test("guide search metadata describes the visible article and keeps social titles unbranded", async () => {
  for (const guide of guideDocuments) {
    const html = await readSiteText(`dist/${guide.file}`);
    const meta = (key) => html.match(new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"`))?.[1];
    const json = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(json, `${guide.href} needs Article structured data`);
    const article = JSON.parse(json);
    assert.equal(article["@context"], "https://schema.org");
    assert.equal(article["@type"], "Article");
    assert.equal(article.url, `https://nullsink.is${guide.href}`);
    assert.equal(article.mainEntityOfPage, article.url);
    assert.equal(article["@id"], `${article.url}#article`);
    assert.equal(article.datePublished, meta("article:published_time"));
    assert.equal(article.dateModified, meta("article:modified_time"));
    assert.deepEqual(article.publisher, { "@type": "Organization", name: "nullsink", url: "https://nullsink.is/" });

    const escaped = (value) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    assert.ok(html.includes(`<h1 id="guide-title">${escaped(article.headline)}</h1>`));
    const documentTitle = /\bnullsink\b/i.test(article.headline) ? article.headline : `${article.headline} | nullsink`;
    assert.ok(html.includes(`<title>${escaped(documentTitle)}</title>`));
    assert.equal(meta("og:title"), escaped(article.headline));
    assert.equal(meta("twitter:title"), meta("og:title"));
    assert.equal(meta("description"), escaped(article.description));
    assert.equal(meta("og:description"), meta("description"));
    assert.equal(meta("twitter:description"), meta("description"));
    if (html.includes('class="guide-cover-image"')) assert.equal(article.image, meta("og:image"));
    else assert.equal(article.image, undefined, "guides without a cover should not claim a generic logo as their article image");
  }
  const directory = await readSiteText("dist/guides/index.html");
  assert.match(directory, /<title>AI API Guides and Product Updates \| nullsink<\/title>/);
  assert.match(directory, /property="og:title" content="AI API Guides and Product Updates"/);
  assert.match(directory, /name="twitter:title" content="AI API Guides and Product Updates"/);
});

test("guide covers reserve space, load responsively, and remain decorative in directory links", async () => {
  const directory = await readSiteText("dist/guides/index.html");
  let coveredGuides = 0;

  for (const guide of guideDocuments) {
    const html = await readSiteText(`dist/${guide.file}`);
    const cover = html.match(/<img\b[^>]*class="[^"]*\bguide-cover-image\b[^"]*"[^>]*>/)?.[0];
    const card = [...directory.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
      .find((match) => match[1] === guide.href)?.[2];
    assert.ok(card, `${guide.href} must have a directory link`);
    const thumbnail = card.match(/<img\b[^>]*class="[^"]*\bguide-card-image\b[^"]*"[^>]*>/)?.[0];
    if (!cover) {
      assert.equal(thumbnail, undefined, `${guide.href} has a thumbnail without an article cover`);
      continue;
    }

    coveredGuides += 1;
    assert.match(html, /<figure\b[^>]*class="[^"]*\bguide-cover\b/);
    assert.match(cover, /\balt="[^"\s][^"]*"/);
    assert.match(cover, /\bloading="eager"/);
    assert.match(cover, /\bfetchpriority="high"/);
    assert.ok(thumbnail, `${guide.href} needs a directory thumbnail`);
    assert.match(thumbnail, /\salt(?:="")?(?=\s|>)/);
    assert.match(thumbnail, /\bloading="lazy"/);

    for (const image of [cover, thumbnail]) {
      assert.match(image, /\bwidth="[1-9]\d*"/);
      assert.match(image, /\bheight="[1-9]\d*"/);
      assert.match(image, /\bsizes="[^"]+"/);
      const source = image.match(/\bsrc="([^"]+)"/)?.[1];
      const candidates = image.match(/\bsrcset="([^"]+)"/)?.[1].split(",").map((candidate) => candidate.trim().split(/\s+/)[0]) ?? [];
      assert.ok(candidates.length >= 1, `${guide.href} should declare responsive image candidates`);
      for (const asset of new Set([source, ...candidates])) {
        assert.match(asset, /^\/_assets\/.+\.(?:avif|gif|jpe?g|png|svg|webp)$/);
        assert.ok((await stat(siteFile(`dist${asset}`))).size > 0, `${asset} is missing or empty`);
      }
    }
  }

  assert.ok(coveredGuides > 0, "the sample cover must exercise the image rendering path");
});

test("guide enhancement stays small and performs no network or storage operations", async () => {
  const html = await readSiteText("dist/guides/claude-code/index.html");
  const sources = scriptSources(html);
  assert.equal(sources.length, 1);
  const bundleUrl = siteFile(`dist${sources[0]}`);
  const bundle = await readFile(bundleUrl, "utf8");
  const file = await stat(bundleUrl);
  assert.ok(file.size <= 8 * 1024, `guide JavaScript is ${file.size} bytes; budget is 8 KiB`);
  assert.doesNotMatch(bundle, /https?:\/\//i);
  assert.doesNotMatch(bundle, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|serviceWorker|fetch\(/);
});
