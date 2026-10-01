import { getCollection, type CollectionEntry } from "astro:content";

export async function getPublishedGuides(): Promise<CollectionEntry<"guides">[]> {
  return (await getCollection("guides", ({ data }) => !data.draft)).sort((a, b) =>
    b.data.publishedAt.getTime() - a.data.publishedAt.getTime() || a.id.localeCompare(b.id),
  );
}

export function guideHref(id: string): string {
  return `/guides/${id.split("/").map(encodeURIComponent).join("/")}/`;
}

export function guideReadTime(body = ""): number {
  const prose = body.replace(/```[\s\S]*?```/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  return Math.max(1, Math.ceil(prose.trim().split(/\s+/).length / 200));
}

export function guideDate(date: Date): string {
  return new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}
