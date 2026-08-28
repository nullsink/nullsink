import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";

// Keep the funding mock behind an explicit local-dev switch.
const fundMockEnabled = process.env.FUND_MOCK === "1" && process.argv.includes("dev");
const fundMockPlugins = fundMockEnabled
  ? [(await import("./dev/fund-mock.mjs")).fundMockPlugin()]
  : [];

export default defineConfig({
  site: "https://nullsink.is",
  output: "static",
  trailingSlash: fundMockEnabled ? "ignore" : "always",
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
