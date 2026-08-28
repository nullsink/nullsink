import { test as base, expect, type Page } from "@playwright/test";
import {
  createFundMockEngine,
  FUND_MOCK_DEMO_KEY,
} from "../dev/fund-mock.mjs";

const FUND_ENDPOINT = /\/(?:rails|buy|order-status|balance)$/;

export interface RecordedFundRequest {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

interface FundMockSnapshot {
  mode: string;
  orders: Array<{ id: string; rail: string; creditUsd: number; ageMs: number }>;
}

export interface FundMockFixture {
  readonly requests: RecordedFundRequest[];
  setMode(mode: string): Promise<void>;
  snapshot(): FundMockSnapshot;
  requestsFor(path: string): RecordedFundRequest[];
}

async function installFundMock(page: Page): Promise<FundMockFixture> {
  const engine = createFundMockEngine();
  const requests: RecordedFundRequest[] = [];

  await page.route(FUND_ENDPOINT, async (route) => {
    const incoming = route.request();
    const url = new URL(incoming.url());
    const body = incoming.postData();
    const headers = incoming.headers();
    requests.push({ url: incoming.url(), path: url.pathname, method: incoming.method(), headers, body });

    const method = incoming.method();
    const mocked = await engine.fetch(new Request(incoming.url(), {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : body ?? undefined,
    }));

    if (!mocked) {
      await route.fallback();
      return;
    }

    await route.fulfill({
      status: mocked.status,
      headers: Object.fromEntries(mocked.headers.entries()),
      body: await mocked.text(),
    });
  });

  return {
    requests,
    async setMode(mode: string) {
      const response = await engine.fetch(new Request("http://127.0.0.1/__fund-mock/mode", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ mode }),
      }));
      if (!response || response.status !== 303) throw new Error(`Unknown Fund mock mode: ${mode}`);
    },
    snapshot: () => engine.snapshot(),
    requestsFor: (path: string) => requests.filter((request) => request.path === path),
  };
}

export const test = base.extend<{ fundMock: FundMockFixture }>({
  fundMock: [async ({ page }, use) => {
    await use(await installFundMock(page));
  }, { auto: true }],
});

export { expect, FUND_MOCK_DEMO_KEY };
