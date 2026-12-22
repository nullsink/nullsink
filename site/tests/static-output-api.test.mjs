import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import {
  pageScriptPattern,
  readSiteText,
  scriptSources,
} from "./helpers/static-output.mjs";

test("the API route renders its source-backed contract with a bounded enhancement", async () => {
  const html = await readSiteText("dist/api/index.html");
  const apiCss = await readSiteText("src/styles/pages/api.css");
  const source = scriptSources(html)[0];

  assert.match(html, /API reference/i);
  assert.match(html, /\/v1\/messages/);
  assert.match(html, /\/v1\/chat\/completions/);
  assert.match(html, /\/v1\/responses/);
  assert.match(html, /max_tokens/);
  assert.match(html, /max_completion_tokens/);
  assert.match(html, /max_output_tokens/);
  assert.match(html, /GET \/v1\/models/);
  assert.match(html, /GET \/balance/);
  assert.match(html, /No key required/);
  assert.match(html, /Cache-Control: no-store/);
  assert.match(html, /all five token rates/);
  assert.match(html, /direct browser requests from other websites are not guaranteed to work/i);
  assert.match(html, /x-should-retry/);
  assert.match(html, /data-copy-target=/);
  assert.doesNotMatch(html, /Server or local agent|Local agent/);
  assert.match(html, /data-copy-target=[^>]*aria-controls=[^>]*aria-label="Copy [^"]+"/);
  assert.match(apiCss, /@media \(forced-colors:active\)[\s\S]*?\.code-panel__head button:focus-visible\s*\{[^}]*outline:\s*3px solid Highlight/);
  assert.ok(source, "the page-scoped API docs module is missing");
  assert.match(source, pageScriptPattern("api"));

  const bundleUrl = new URL(`../dist${source}`, import.meta.url);
  const bundle = await readFile(bundleUrl, "utf8");
  const file = await stat(bundleUrl);
  assert.ok(file.size <= 8 * 1024, `API docs JavaScript is ${file.size} bytes; budget is 8 KiB`);
  assert.doesNotMatch(bundle, /https?:\/\//i);
  assert.doesNotMatch(bundle, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|serviceWorker|fetch\(/);
});
