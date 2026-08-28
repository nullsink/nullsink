import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";

export const launchRoutes = [
  { id:"home", file:"index.html", href:"/", current:"primary", script:null, indexable:true },
  { id:"fund", file:"fund/index.html", href:"/fund/", current:"primary", script:"fund", indexable:true },
  { id:"models", file:"models/index.html", href:"/models/", current:"primary", script:"models", indexable:true },
  { id:"docs", file:"api/index.html", href:"/api/", current:"primary", script:"api", indexable:true },
  { id:"privacy", file:"privacy/index.html", href:"/privacy/", current:"footer", script:null, indexable:true },
  { id:"terms", file:"terms/index.html", href:"/terms/", current:"footer", script:null, indexable:true },
];

export const builtDocuments = [
  ...launchRoutes,
  { id:"not-found", file:"404.html", href:"/404/", current:null, script:null, indexable:false },
];

export function siteFile(relativePath) {
  return new URL(`../../${relativePath}`, import.meta.url);
}

export async function readSiteText(relativePath) {
  return readFile(siteFile(relativePath), "utf8");
}

export async function filesUnder(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes:true })) {
    const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
    if (entry.isDirectory()) files.push(...await filesUnder(child));
    else files.push(child);
  }
  return files;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function landmark(html, className) {
  const match = html.match(new RegExp(`<nav class="${className}"[^>]*>[\\s\\S]*?<\\/nav>`));
  assert.ok(match, `${className} landmark is missing`);
  return match[0];
}

export function scriptSources(html) {
  return [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)].map((match) => match[1]);
}

export function pageScriptPattern(name) {
  return new RegExp(`^/_assets/${name}(?:\\.astro_astro_type_script_index_\\d+_lang)?\\.[A-Za-z0-9_-]+\\.js$`);
}

export function cssRule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return source.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`))?.[0] ?? "";
}
