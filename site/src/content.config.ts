import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const guides = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/guides" }),
  schema: ({ image }) => z.object({
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    kind: z.enum(["guide", "update"]).default("guide"),
    topic: z.string().trim().min(1).default("Setup"),
    publishedAt: z.coerce.date(),
    updatedAt: z.coerce.date().optional(),
    testedWith: z.string().trim().min(1).optional(),
    cover: z.object({
      src: image(),
      alt: z.string().trim().min(1),
      caption: z.string().trim().min(1).optional(),
    }).optional(),
    draft: z.boolean().default(false),
  }),
});

export const collections = { guides };
