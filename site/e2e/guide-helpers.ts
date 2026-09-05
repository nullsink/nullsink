import { readdirSync } from "node:fs";

const guideRoot = new URL("../dist/guides/", import.meta.url);

// New published Markdown pages join the shell, reflow, and accessibility checks automatically.
export const publishedGuidePaths = readdirSync(guideRoot, { recursive: true, encoding: "utf8" })
  .filter((file) => file !== "index.html" && file.endsWith("/index.html"))
  .map((file) => `/guides/${file.slice(0, -"index.html".length).split("/").map(encodeURIComponent).join("/")}`)
  .sort();
