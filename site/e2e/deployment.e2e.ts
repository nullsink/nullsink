import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { parseRailsResponse } from "../src/lib/fund/contracts";

const revalidated = "no-cache, max-age=0, must-revalidate";
const immutable = "public, max-age=31536000, immutable";
const expectedVersion = (JSON.parse(
  readFileSync(new URL("../../core/package.json", import.meta.url), "utf8"),
) as { version: string }).version;

test.describe("deployed static-site gate", () => {
  test("serves Fund and its local assets through the production header policy", async ({ page, request, baseURL }) => {
    expect(baseURL).toBeTruthy();
    const response = await page.goto("/fund/");
    expect(response?.status()).toBe(200);
    await expect(page.locator(".build-version")).toHaveText(`v${expectedVersion}`);

    const headers = response?.headers() ?? {};
    expect(headers["cache-control"]).toBe(revalidated);
    expect(headers["strict-transport-security"]).toContain("max-age=31536000");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["permissions-policy"]).toBeTruthy();
    expect(headers.server).toBeUndefined();

    const csp = headers["content-security-policy"] ?? "";
    for (const directive of [
      "default-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ]) expect(csp).toContain(directive);

    const scriptSource = await page.locator("script[src]").getAttribute("src");
    expect(scriptSource).toBeTruthy();
    const scriptURL = new URL(scriptSource!, baseURL);
    expect(scriptURL.origin).toBe(new URL(baseURL!).origin);

    const script = await request.get(scriptURL.href);
    expect(script.status()).toBe(200);
    expect(script.headers()["cache-control"]).toBe(immutable);
    const qrChunk = (await script.text()).match(/payment-qr\.[A-Za-z0-9_-]+\.js/)?.[0];
    expect(qrChunk).toBeTruthy();

    const qr = await request.get(new URL(`/_assets/${qrChunk}`, baseURL).href);
    expect(qr.status()).toBe(200);
    expect(qr.headers()["cache-control"]).toBe(immutable);
  });

  test("accepts the live rails response only when the complete browser contract is present", async ({ request }) => {
    const response = await request.get("/rails", { headers: { accept: "application/json" } });
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("no-store");
    const body = await response.json();
    expect(() => parseRailsResponse(body)).not.toThrow();
  });
});
