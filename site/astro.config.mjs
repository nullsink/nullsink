import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import { satteri } from "@astrojs/markdown-satteri";
import guideMarkdown, { editorialCallouts } from "./src/lib/guides/markdown.mjs";

// Keep the funding mock behind an explicit local-dev switch.
const fundMockEnabled = process.env.FUND_MOCK === "1" && process.argv.includes("dev");
const fundMockPlugins = fundMockEnabled
  ? [(await import("./dev/fund-mock.mjs")).fundMockPlugin()]
  : [];

export default defineConfig({
  site: "https://nullsink.is",
  output: "static",
  trailingSlash: fundMockEnabled ? "ignore" : "always",
  markdown: {
    syntaxHighlight: false,
    processor: satteri({ mdastPlugins: [editorialCallouts()], hastPlugins: [guideMarkdown()] }),
  },
  integrations: [
    sitemap({
      filter: (page) => ["/404/", "/404.html"].every((suffix) => !page.endsWith(suffix)),
    }),
  ],
  build: {
    assets: "_assets",
    inlineStylesheets: "never",
  },
  compressHTML: true,
  devToolbar: {
    enabled: false,
  },
  vite: {
    plugins: fundMockPlugins,
    build: {
      assetsInlineLimit: 0,
    },
  },
});
