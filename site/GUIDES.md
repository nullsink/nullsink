# Adding and maintaining articles

The public section is called **Articles**, with **Guide** and **Update** labels. Content stays in `src/content/guides/`, and existing `/guides/` URLs are preserved. Astro builds the index and an article for each published Markdown file. The Claude Code article lives at `src/content/guides/claude-code.md`; edit that file rather than the earlier `.local/blog/` draft.

From `site/`:

```sh
cp templates/guide.md src/content/guides/your-tool.md
bun run dev
```

Fill in the metadata and body, set `draft: false` to include it in the local preview, and visit `/guides/your-tool/`. Drafts are excluded from both the index and article routes, including production builds. Keep unpublished work marked `draft: true` when committing it.

The filename determines the URL. Use stable lowercase names with hyphens. Subdirectories are supported: `coding/your-tool.md` becomes `/guides/coding/your-tool/`. Keep filenames stable after publication so existing links continue to work.

| Metadata | Required | Use |
|---|---|---|
| `title` | Yes | Article H1, listing link, and page title. |
| `description` | Yes | Listing summary, article introduction, and social/search description. |
| `kind` | No | `guide` (default) or `update`; displayed beside the topic on the listing and article. |
| `publishedAt` | Yes | Actual publication date, `YYYY-MM-DD`; newest guides appear first. This is a date label, not scheduled publishing. |
| `topic` | No | Short subject label, such as `Coding agents`. Defaults to `Setup`. |
| `updatedAt` | No | Date of the latest substantive revision; otherwise the publication date is shown. |
| `testedWith` | No | Verified client/version/platform. Omit when there is no test claim. |
| `draft` | No | Set `true` to exclude the guide. Defaults to `false`. |
| `cover` | No | Local image `src`, required descriptive `alt`, and optional plain-text `caption`. |

To include a cover, put the original image in `src/assets/guides/` and add its path relative to the Markdown file:

```yaml
cover:
  src: ../../assets/guides/your-tool.png
  alt: A short description of what the image shows.
  caption: Optional credit or caption.
```

Use a landscape image around 1600 pixels wide or larger. The article displays the whole image below a black title area; the directory uses a 3:2 thumbnail, shown prominently alongside the text on wide screens and above it on smaller screens. The image also supplies the article's share preview. Astro creates smaller image variants at build time and serves them from nullsink. No image editor or manually exported thumbnail is required. Omit `cover` to retain the cobalt article header and standard nullsink share image. The Articles index always keeps its cobalt header.

Keep a good-quality source image and let the build produce WebP for the page and JPEG for social previews. The browser selects a responsive variant; it does not download every size or the original PNG. Aim for thumbnails under 50 KB, covers under 150 KB at the largest delivered size, and social images under 300 KB. These are working performance budgets, not platform requirements; judge visible quality as well as bytes. The current social export preserves the source aspect ratio, so wide social cards may crop it. A dedicated social crop can be introduced separately without changing the article cover.

The title is rendered by the layout; do not add a body `# H1`. Use `##` for major sections, which automatically populate “On this page,” and `###` for subsections. Keep the entire walkthrough on its article page. Reading time is estimated from the prose.

The layout also generates Article structured data from this metadata, including publication/update dates, the cover when present, and nullsink as publisher. It is non-executable JSON-LD in the static HTML; no extra client JavaScript is needed. Social previews use the article title without the browser title's `| nullsink` suffix. Indexable pages permit large image previews in search.

Ordinary Markdown supplies paragraphs, lists, blockquotes, links, tables and fenced code. Code fences get a language label and a copy button; code and tables stay readable without JavaScript. Use language names such as `json`, `sh`, `python` and `text`. Do not add inline scripts or styles: the deployed site's Content Security Policy does not allow them. Use root-relative internal links such as `/fund/` and `/api/#billing`; keep real bearer keys and private evidence out of content.

Use native inline `<mark>` for a cobalt background highlight. Markdown formatting can stay inside the tags:

```md
Keep <mark>your nullsink key somewhere safe</mark>.
<mark>These settings **persist** when you reopen `claude`.</mark>
```

Keep highlights to one or two short phrases in a guide: a prerequisite the reader must remember, a costly mistake to avoid, or a key fact about returning later. Ordinary emphasis should still use `**bold**`. Avoid highlighting whole paragraphs or repeating the same point in multiple treatments. The Claude Code guide highlights key custody and the saved-settings reminder.

For an optional path or an important aside, use [GitHub's alert syntax](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts). Put the marker on its own first line and prefix every content line, including fenced code, with `>`:

````md
> [!TIP]
> **Prefer a separate Claude profile?**
>
> Explain the optional setup here. Normal **formatting**, [links](/api/), lists and code work inside the callout.
>
> ```sh
> claude-nullsink
> ```
````

Supported markers are `NOTE` (helpful context), `TIP` (an optional improvement), `IMPORTANT` (required information), `WARNING` (a costly mistake), and `CAUTION` (a consequential risk). Keep the main steps in ordinary prose and use one or two callouts at most. Plain `>` blockquotes stay ordinary quotes, suitable for example prompts. Unknown or escaped markers remain literal text.

Links written in article Markdown open web pages in a new tab by default, including links to other nullsink pages. A small arrow and screen-reader text announce this behavior. In-page `#section` links stay in the current tab; `mailto:` and other application links keep their usual behavior. Use Markdown links instead of raw HTML `<a>` tags so this default applies. The same Markdown processing is scoped to `src/content/guides/` and `src/content/blog/` for future articles; site navigation is separate.

Before shipping a guide:

```sh
bun run test
bunx playwright test e2e/guides.e2e.ts e2e/shell.e2e.ts
```

The static output, sitemap and shell checks discover generated guide pages, so adding a guide does not require maintaining another route list. The first guide's interaction tests cover code copying, section links, small-screen reflow and reading without JavaScript. The existing release process includes the built guide pages in the site archive; no production routing changes are required.
