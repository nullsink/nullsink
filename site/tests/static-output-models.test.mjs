import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import {
  pageScriptPattern,
  readSiteText,
  scriptSources,
} from "./helpers/static-output.mjs";

test("the Models route contains the compact committed model projection", async () => {
  const html = await readSiteText("dist/models/index.html");
  const modelsSource = await readSiteText("src/scripts/models.ts");
  const modelsCss = await readSiteText("src/styles/pages/models.css");
  const snapshot = JSON.parse(await readSiteText("src/data/models.json"));
  const modelIds = snapshot.providers.flatMap((provider) => provider.models);
  const renderedModelGroups = [...html.matchAll(/<tbody data-model-row/g)];
  const source = scriptSources(html)[0];

  assert.equal(renderedModelGroups.length, modelIds.length);
  for (const id of modelIds) assert.ok(html.includes(`<code data-model-code>${id}</code>`), `${id} is missing from /models`);
  for (const provider of ["tinfoil", "anthropic", "openai"]) assert.match(html, new RegExp(`data-provider-rack="${provider}"`));
  assert.match(html, /<form[^>]*data-catalogue-form[^>]* hidden>/);
  assert.match(html, /<select id="catalogue-provider"[^>]*data-catalogue-provider>/);
  assert.match(html, /<button class="submit" type="submit">Apply<\/button>/);
  assert.match(modelsCss, /\.filters > :is\(\.submit, \.clear\):focus-visible\s*\{[^}]*outline:\s*0/);
  assert.match(modelsCss, /\.filters > \.submit:focus-visible\s*\{[^}]*box-shadow:\s*inset 0 0 0 3px var\(--ink\)/);
  assert.match(modelsCss, /\.filters > \.clear:focus-visible\s*\{[^}]*box-shadow:\s*inset 0 0 0 3px var\(--signal\)/);
  assert.match(modelsCss, /\.copy-model\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--surface-2\) 55%, var\(--line\)\)[^}]*color:\s*var\(--paper\)/);
  assert.match(modelsCss, /\.copy-model:hover,\s*\.copy-model:focus-visible\s*\{[^}]*background:\s*var\(--line\)[^}]*color:\s*var\(--signal\)/);
  assert.match(modelsCss, /@media \(forced-colors: active\)[\s\S]*?\.filters > :is\(\.submit, \.clear\):focus-visible\s*\{[^}]*outline:\s*3px solid Highlight[^}]*outline-offset:\s*-3px/);
  assert.doesNotMatch(html, /provider-jump|data-provider-jumps?/);
  assert.match(html, /TEE-hosted/);
  assert.match(html, /First-party API/);
  assert.match(html, /Open-weight models/);
  assert.match(html, /Proprietary models/);
  assert.match(html, /\/v1\/messages/);
  assert.match(html, /\/v1\/chat\/completions/);
  assert.match(html, /\/v1\/responses/);
  assert.match(html, /<table class="rate-matrix/);
  assert.match(html, /Prompt cache/);
  assert.match(html, /Model \/ rate card/);
  assert.match(html, /Short context · ≤ 272K input/);
  assert.match(html, /Long context · &gt; 272K input/);
  assert.doesNotMatch(html, />Base rate</);
  assert.match(html, /For supported models, prompts over 272K input use long-context rates for the full request\./);
  assert.match(html, /href="https:\/\/developers\.openai\.com\/api\/docs\/pricing"/);
  assert.equal(html.match(/Official pricing ↗/g)?.length, 1);
  assert.match(modelsCss, /\.rate-note\s*\{/);
  assert.match(modelsCss, /\.rate-matrix \.context-tier-row > th,/);
  assert.match(html, /priced IDs/);
  assert.match(html, /href="https:\/\/models\.dev\/"/);
  assert.match(html, /Base model and price data comes from/);
  assert.match(html, /normalizes complete rate cards into its committed pricebook/);
  assert.match(html, /class="catalogue-rate-unit">All rates shown are USD per 1M tokens\.<\/span>/);
  assert.match(modelsCss, /\.catalogue-rate-unit\s*\{[^}]*background:\s*var\(--signal\)[^}]*color:\s*var\(--ink\)[^}]*font-weight:\s*900/);
  assert.match(html, /nullsink chooses the providers shown and projects their configured IDs/);
  assert.match(html, /live configured IDs and rates/);
  assert.match(html, /upstream availability may still change/i);
  assert.match(html, /nullsink routes?/);
  assert.doesNotMatch(html, /Compatible routes?/);
  assert.match(html, /data-copy-model=/);
  assert.ok(source, "the page-scoped Models module is missing");
  assert.match(source, pageScriptPattern("models"));

  const bundleUrl = new URL(`../dist${source}`, import.meta.url);
  const bundle = await readFile(bundleUrl, "utf8");
  const file = await stat(bundleUrl);
  assert.ok(file.size <= 8 * 1024, `Models JavaScript is ${file.size} bytes; budget is 8 KiB`);
  assert.doesNotMatch(bundle, /https?:\/\//i);
  assert.doesNotMatch(bundle, /localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|serviceWorker|fetch\(/);
  assert.match(modelsSource, /window\.history\.pushState/);
  assert.match(modelsSource, /navigator\.clipboard/);
  assert.match(modelsSource, /selectModelId/);
  assert.match(modelsSource, /priced IDs/);
  assert.match(modelsSource, /applyFilters\(initialFilters\);\s*catalogueForm\.hidden = false;/);
  assert.doesNotMatch(modelsSource, /providerJumps?|jumpLinks|provider-jump/);
  assert.doesNotMatch(modelsCss, /\.provider-jump/);
});
