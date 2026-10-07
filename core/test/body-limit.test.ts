import { expect, test } from "bun:test";
import { createProxyHandler } from "../src/handler";
import { readBoundedText } from "../src/http/body";

function streamedRequest(bytes: Uint8Array, headers: RequestInit["headers"] = {}): Request {
  let offset = 0;
  return new Request("https://proxy.local/v1/messages", {
    method: "POST",
    headers,
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === bytes.byteLength) return controller.close();
        controller.enqueue(bytes.subarray(offset, ++offset));
      },
    }),
  });
}

test("bounded text preserves UTF-8 across chunks and counts bytes at the exact limit", async () => {
  const text = '{"input":"€🙂"}';
  const bytes = new TextEncoder().encode(text);
  expect(await readBoundedText(streamedRequest(bytes), bytes.byteLength)).toBe(text);
  expect(await readBoundedText(streamedRequest(bytes), bytes.byteLength - 1)).toBeNull();
  expect(await readBoundedText(new Request("https://proxy.local"), 0)).toBe("");
});

test("bounded text cancels overage without reading the remaining upload or awaiting cancellation", async () => {
  let pulls = 0;
  let cancelled = false;
  const req = new Request("https://proxy.local/v1/messages", {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(9));
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => {});
      },
    }, { highWaterMark: 0 }),
  });
  expect(await readBoundedText(req, 8)).toBeNull();
  expect(pulls).toBe(1);
  expect(cancelled).toBe(true);
});

test("an interrupted body is not misclassified as a size rejection", async () => {
  const interrupted = new Error("synthetic read failure");
  const req = new Request("https://proxy.local/v1/messages", {
    method: "POST",
    body: new ReadableStream({ start(controller) { controller.error(interrupted); } }),
  });
  await expect(readBoundedText(req, 8)).rejects.toBe(interrupted);
});

for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) {
  test(`${path} enforces actual bytes before holds/provider calls and preserves auth-before-buffer`, async () => {
    let holdCalls = 0;
    let upstreamCalls = 0;
    const unexpectedProviderCall = async () => { upstreamCalls++; throw new Error("unexpected provider call"); };
    const handler = createProxyHandler({
      anthropic: { apiKey: "synthetic", baseUrl: "https://unused.invalid", version: "2023-06-01", estimateHold: unexpectedProviderCall },
      openai: { apiKey: "synthetic", baseUrl: "https://unused.invalid", estimateHold: unexpectedProviderCall },
      upstreamTimeoutMs: 1000,
      maxMessagesBodyBytes: 16,
      balances: {
        getBalance: async () => 1000,
        openHold: async () => { holdCalls++; return true; },
        settleHold: async () => true,
      },
      upstreamFetch: unexpectedProviderCall as unknown as typeof fetch,
    });
    for (const contentLength of [undefined, "1"]) {
      const headers = new Headers({ authorization: "Bearer synthetic-token" });
      if (contentLength) headers.set("content-length", contentLength);
      const request = streamedRequest(new TextEncoder().encode("{}" + " ".repeat(15)), headers);
      const response = await handler(new Request(`https://proxy.local${path}`, request));
      expect(response.status).toBe(413);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.has("nullsink-billing-outcome")).toBe(false);
      expect((await response.json() as { error: { message: string } }).error.message).toBe("payload_too_large");
    }
    const exact = streamedRequest(new TextEncoder().encode("{}" + " ".repeat(14)), { authorization: "Bearer synthetic-token" });
    const exactResponse = await handler(new Request(`https://proxy.local${path}`, exact));
    expect(exactResponse.status).toBe(400); // The whole body parsed; the intentionally absent model is invalid.
    expect((await exactResponse.json() as { error: { message: string } }).error.message).toBe("unsupported_model");
    const unauthenticated = streamedRequest(new Uint8Array(17));
    expect((await handler(new Request(`https://proxy.local${path}`, unauthenticated))).status).toBe(401);
    expect(holdCalls).toBe(0);
    expect(upstreamCalls).toBe(0);
  });
}
