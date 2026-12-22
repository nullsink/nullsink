export type LaunchRouteId = "home" | "fund" | "models" | "docs" | "guides" | "trust" | "privacy" | "terms";

export interface LaunchRoute {
  id: LaunchRouteId;
  label: string;
  canonicalHref: string;
  placement: "primary" | "footer";
}

export const launchRoutes = [
  { id:"home", label:"Home", canonicalHref:"/", placement:"primary" },
  { id:"fund", label:"Fund", canonicalHref:"/fund/", placement:"primary" },
  { id:"models", label:"Models", canonicalHref:"/models/", placement:"primary" },
  { id:"docs", label:"Docs", canonicalHref:"/api/", placement:"primary" },
  { id:"guides", label:"Articles", canonicalHref:"/guides/", placement:"primary" },
  { id:"trust", label:"Trust model", canonicalHref:"/trust/", placement:"footer" },
  { id:"privacy", label:"Privacy", canonicalHref:"/privacy/", placement:"footer" },
  { id:"terms", label:"Terms", canonicalHref:"/terms/", placement:"footer" },
] as const satisfies readonly LaunchRoute[];

export const launchLinks = {
  github: "https://github.com/nullsink/nullsink",
  telegram: "https://t.me/c99e",
  discord: "https://discord.gg/zE4jEcgTfS",
  matrix: "https://matrix.to/#/#nullsink:matrix.org",
  x: "https://x.com/usenullsink",
  contact: "mailto:admin@nullsink.is",
  security: "/.well-known/security.txt",
} as const;
