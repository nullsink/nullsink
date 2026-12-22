import { defineConfig, devices } from "@playwright/test";

const port = 4_387;
const deploymentGate = process.env.SITE_E2E_DEPLOYMENT === "1";
const configuredBaseURL = process.env.SITE_E2E_BASE_URL?.trim();

if (deploymentGate && !configuredBaseURL) {
  throw new Error("SITE_E2E_BASE_URL is required for the deployed-site gate");
}

let baseURL = `http://127.0.0.1:${port}`;
if (configuredBaseURL) {
  const candidate = new URL(configuredBaseURL);
  if (
    candidate.username ||
    candidate.password ||
    candidate.search ||
    candidate.hash ||
    candidate.pathname !== "/" ||
    !["http:", "https:"].includes(candidate.protocol) ||
    (deploymentGate && candidate.protocol !== "https:")
  ) {
    throw new Error("SITE_E2E_BASE_URL must be an HTTP(S) origin without credentials, path, query, or fragment; the deployed-site gate requires HTTPS");
  }
  baseURL = candidate.origin;
}

export default defineConfig({
  testDir: "./e2e",
  testMatch: deploymentGate ? "**/deployment.e2e.ts" : "**/*.e2e.ts",
  testIgnore: deploymentGate ? undefined : ["**/deployment.e2e.ts"],
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [["line"], ["html", { open: "never" }]]
    : [["line"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    colorScheme: "dark",
    screenshot: "only-on-failure",
    trace: process.env.CI ? "on-first-retry" : "retain-on-failure",
    video: "off",
  },
  webServer: configuredBaseURL ? undefined : {
    command: `bun run preview --host 127.0.0.1 --port ${port}`,
    // Astro otherwise auto-detaches previews when it detects an agent process. Presence of this
    // internal flag keeps the Playwright-owned process in the foreground for deterministic teardown.
    env: { ASTRO_PREVIEW_BACKGROUND: "0" },
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
