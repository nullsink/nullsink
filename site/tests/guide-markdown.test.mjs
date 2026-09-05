import assert from "node:assert/strict";
import test from "node:test";
import { createSatteriMarkdownProcessor } from "@astrojs/markdown-satteri";
import guideMarkdown, { editorialCallouts } from "../src/lib/guides/markdown.mjs";

const processor = await createSatteriMarkdownProcessor({
  syntaxHighlight: false,
  mdastPlugins: [editorialCallouts()],
  hastPlugins: [guideMarkdown()],
});

async function render(source, path = "guides/example.md") {
  const { code } = await processor.render(source, {
    fileURL: new URL(`file:///repo/site/src/content/${path}`),
  });
  return code;
}

test("native highlights preserve Markdown formatting and keep code samples literal", async () => {
  const html = await render("Keep <mark>the **key** and `settings.json` safe</mark>.\n\n`<mark>literal</mark>`\n\n==ordinary text==");
  assert.match(html, /<mark>the <strong>key<\/strong> and <code>settings\.json<\/code> safe<\/mark>/);
  assert.match(html, /<code>&#x3C;mark>literal&#x3C;\/mark><\/code>|<code>&lt;mark&gt;literal&lt;\/mark&gt;<\/code>/);
  assert.match(html, /==ordinary text==/);
});

test("the five GitHub alert types render labeled callouts without exposing their markers", async () => {
  for (const label of ["Note", "Tip", "Important", "Warning", "Caution"]) {
    const html = await render(`> [!${label.toUpperCase()}]\n> Keep this information.`);
    assert.ok(html.includes(`<aside class="guide-callout guide-callout-${label.toLowerCase()}" aria-label="${label}">`));
    assert.ok(html.includes(`<p class="guide-callout-title">${label}</p>`));
    assert.match(html, /<p>Keep this information\.<\/p>/);
    assert.doesNotMatch(html, /\[!/);
  }
});

test("callouts retain formatted prose, highlights, links, code-copy panels and scrollable tables", async () => {
  const html = await render([
    "> [!TIP]",
    "> **Keep settings separate.** Store <mark>your `key` safely</mark>.",
    ">",
    "> [Read the reference](/api/#billing)",
    ">",
    "> ```sh",
    "> printf '==literal== [!NOTE]'",
    "> ```",
    ">",
    "> | Name | Value |",
    "> | --- | --- |",
    "> | Config | Separate |",
  ].join("\n"));

  assert.match(html, /<strong>Keep settings separate\.<\/strong>/);
  assert.match(html, /<mark>your <code>key<\/code> safely<\/mark>/);
  assert.match(html, /<a href="\/api\/#billing" target="_blank" rel="noopener noreferrer">/);
  assert.match(html, /<span class="sr-only"> \(opens in a new tab\)<\/span>/);
  assert.match(html, /data-copy-target="guide-code-1"/);
  assert.match(html, /<code class="language-sh" id="guide-code-1">printf '==literal== \[!NOTE\]'/);
  assert.match(html, /class="guide-table-scroll"/);
  assert.match(html, /<table>/);
  assert.ok(html.indexOf("guide-code-panel") < html.indexOf("</aside>"));
  assert.ok(html.indexOf("guide-table-scroll") < html.indexOf("</aside>"));
  assert.doesNotMatch(html, /\sstyle=/);
});

test("a marker paragraph before separate content is removed without leaving an empty paragraph", async () => {
  const html = await render("> [!NOTE]\n>\n> The next paragraph.\n>\n> - One step\n> - Another step");
  assert.match(html, /<p class="guide-callout-title">Note<\/p>/);
  assert.match(html, /<p>The next paragraph\.<\/p>/);
  assert.match(html, /<li>One step<\/li>/);
  assert.doesNotMatch(html, /<p>\s*<\/p>|\[!NOTE\]/);
});

test("emoji and CRLF do not interfere with marker recognition or escaped-marker protection", async () => {
  const html = await render("é and 😀 before\r\n\r\n> [!TIP]\r\n> Unicode works.\r\n\r\n> \\[!NOTE]\r\n> This remains a quotation.");
  assert.match(html, /guide-callout-tip/);
  assert.match(html, /<blockquote>\s*<p>\[!NOTE\]\r?\nThis remains a quotation\.<\/p>/);
  assert.doesNotMatch(html, /guide-callout-note/);
});

test("ordinary, unknown, lowercase, escaped, and same-line markers stay ordinary blockquotes", async () => {
  for (const source of [
    "> Ordinary quoted advice.",
    "> [!UNKNOWN]\n> Unsupported type.",
    "> [!tip]\n> Lowercase marker.",
    "> \\[!TIP]\n> Escaped marker.",
    "> &#91;!TIP]\n> Entity-encoded marker.",
    "> [!TIP] Advice on the same line.",
    "> Mention [!TIP] within a sentence.",
  ]) {
    const html = await render(source);
    assert.match(html, /<blockquote>/);
    assert.doesNotMatch(html, /guide-callout/);
  }
});

test("alerts nested in quotations or lists are not interpreted as GitHub callouts", async () => {
  for (const source of ["> Quotation.\n>\n> > [!TIP]\n> > Nested advice.", "- A list item.\n\n  > [!TIP]\n  > Nested advice."]) {
    const html = await render(source);
    assert.match(html, /\[!TIP\]/);
    assert.doesNotMatch(html, /guide-callout/);
  }
});

test("web and relative Markdown links open new tabs with privacy and accessible destination cues", async () => {
  const html = await render([
    "[**Fund** a `key`](/fund/)",
    "[Current prices](../models/)",
    "[Local guide](./another/)",
    "[Billing](/api/#billing)",
    "[Query](?topic=setup)",
    "[External](https://example.com/docs)",
    "[Protocol relative](//example.com/docs)",
    "[Reference][docs]",
    "<https://example.com/autolink>",
    "https://example.com/bare-url",
    "",
    "[docs]: https://example.com/reference",
  ].join("\n\n"));
  const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((match) => match[0]);
  assert.equal(anchors.length, 10);
  for (const anchor of anchors) {
    assert.match(anchor, /target="_blank"/);
    assert.match(anchor, /rel="noopener noreferrer"/);
    assert.match(anchor, /<span class="sr-only"> \(opens in a new tab\)<\/span><\/a>$/);
  }
  assert.match(html, /<strong>Fund<\/strong> a <code>key<\/code>/);
});

test("section jumps, footnotes, email, and telephone links keep their existing navigation behavior", async () => {
  const html = await render([
    "[Connect](#connect) [Top](#) [Email](mailto:admin@nullsink.is) [Call](tel:+1234567)",
    "A footnote.[^note]",
    "[^note]: Reference detail.",
  ].join("\n\n"));
  assert.match(html, /href="#connect"/);
  assert.match(html, /href="mailto:admin@nullsink\.is"/);
  assert.match(html, /href="tel:\+1234567"/);
  assert.match(html, /data-footnote-backref/);
  assert.doesNotMatch(html, /target="_blank"|noopener|opens in a new tab/);
});

test("the editorial defaults cover future blog content without changing other Markdown pages", async () => {
  const source = "> [!NOTE]\n> [Read the reference](/api/)\n\n```sh\nprintf hi\n```";
  const blog = await render(source, "blog/example.md");
  assert.match(blog, /guide-callout-note/);
  assert.match(blog, /target="_blank"/);
  assert.match(blog, /guide-code-panel/);

  for (const path of ["docs/example.md", "guides-backup/example.md"]) {
    const other = await render(source, path);
    assert.match(other, /<blockquote>/);
    assert.doesNotMatch(other, /guide-callout|target="_blank"|guide-code-panel|opens in a new tab/);
  }
});
