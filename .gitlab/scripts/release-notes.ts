#!/usr/bin/env bun
import { readFileSync } from "node:fs";

// Keep the release MR and published release on the same version's generated changelog section.
export function releaseNotes(changelog: string, version: string): string {
  const section = changelog.split(/(?=^## \[)/m).find((part) => part.startsWith(`## [${version}]`));
  if (!section) throw new Error(`CHANGELOG.md has no ${version} section`);
  return section.trim();
}

if (import.meta.main) {
  const version = process.argv[2];
  if (!version) throw new Error("release version is required");
  console.log(releaseNotes(readFileSync("CHANGELOG.md", "utf8"), version));
}
