const element = (tagName, properties, children) => ({ type: "element", tagName, properties, children });
const text = (value) => ({ type: "text", value });
const isEditorial = (ctx) => /\/content\/(?:guides|blog)\//.test(ctx.fileURL?.pathname ?? "");
const alertNames = { NOTE: "Note", TIP: "Tip", IMPORTANT: "Important", WARNING: "Warning", CAUTION: "Caution" };

// Transform Markdown before the HTML visitors so code, tables, and links inside
// a callout receive the same enhancements as the rest of the article.
export function editorialCallouts() {
  return {
    name: "nullsink-editorial-callouts",
    blockquote(node, ctx) {
      if (!isEditorial(ctx) || ctx.parent(node)?.type !== "root") return;
      const paragraph = node.children[0];
      const first = paragraph?.children?.[0];
      if (paragraph?.type !== "paragraph" || first?.type !== "text") return;
      const marker = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/.exec(first.value);
      if (!marker) return;

      // Escaped markers have the same parsed text. Sätteri positions count
      // Unicode code points, so ordinary JS string indexing fails after emoji.
      const source = (ctx.data.nullsinkSourceCharacters ??= Array.from(ctx.source));
      if (source[first.position?.start.offset] !== "[") return;

      const kind = marker[1].toLowerCase();
      const label = alertNames[marker[1]];
      ctx.setProperty(node, "data", {
        ...node.data,
        hName: "aside",
        hProperties: { className: ["guide-callout", `guide-callout-${kind}`], ariaLabel: label },
      });
      const remaining = first.value.slice(marker[0].length);
      if (!remaining && paragraph.children.length === 1) ctx.removeNode(paragraph);
      else ctx.setProperty(first, "value", remaining);
      ctx.prependChild(node, {
        type: "paragraph",
        data: { hProperties: { className: ["guide-callout-title"] } },
        children: [text(label)],
      });
    },
  };
}

function opensNewTab(href) {
  if (typeof href !== "string") return false;
  const value = href.trim();
  if (!value || value.startsWith("#")) return false;
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(value)?.[1].toLowerCase();
  return !scheme || scheme === "http" || scheme === "https";
}

// Native Sätteri visitors keep editorial content usable without client JS or
// inline styles. Ordinary Markdown links include reference links and autolinks.
export default function guideMarkdown() {
  return {
    name: "nullsink-guide-content",
    element: {
      filter: ["h1", "pre", "table", "a"],
      visit(node, ctx) {
        if (!isEditorial(ctx)) return;
        if (node.tagName === "a") {
          if (!opensNewTab(node.properties?.href)) return;
          ctx.setProperty(node, "target", "_blank");
          const current = node.properties?.rel;
          const rel = Array.isArray(current) ? current : typeof current === "string" ? current.split(/\s+/) : [];
          ctx.setProperty(node, "rel", [...new Set([...rel, "noopener", "noreferrer"])]);
          ctx.appendChild(node, element("span", { className: ["sr-only"] }, [text(" (opens in a new tab)")]));
          return;
        }
        if (node.tagName === "h1") throw new Error("Guide titles belong in frontmatter. Start body sections with ##.");
        if (node.tagName === "table") {
          const index = (ctx.data.nullsinkTableCount = (ctx.data.nullsinkTableCount ?? 0) + 1);
          ctx.wrapNode(node, element("div", { className: ["guide-table-scroll"], tabIndex: 0, role: "region", ariaLabel: `Table ${index}; scroll horizontally`, dataScrollRegion: true }, []));
          return;
        }
        const code = node.children.find((child) => child.type === "element" && child.tagName === "code");
        if (!code) return;
        const language = code.properties?.className?.find((name) => name.startsWith("language-"))?.slice(9);
        const label = ({ sh: "Terminal", bash: "Terminal", zsh: "Terminal", json: "JSON", text: "Text" })[language] || language || "Code";
        const index = (ctx.data.nullsinkCodeCount = (ctx.data.nullsinkCodeCount ?? 0) + 1);
        const id = `guide-code-${index}`;
        const codeElement = element("code", { ...code.properties, id }, [text(ctx.textContent(code))]);
        ctx.replaceNode(node, element("div", { className: ["guide-code-panel"] }, [
          element("div", { className: ["guide-code-head"] }, [
            element("span", {}, [text(label)]),
            element("button", { type: "button", hidden: true, dataCopyTarget: id, dataCopyLabel: "Copy", dataCopyAnnouncement: `Copied ${label} code.`, ariaControls: id, ariaLabel: `Copy ${label} code` }, [text("Copy")]),
          ]),
          element("pre", { ...node.properties, tabIndex: 0, role: "region", ariaLabel: `${label} code; scroll horizontally`, dataScrollRegion: true }, [codeElement]),
        ]));
      },
    },
  };
}
