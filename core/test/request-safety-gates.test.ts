import { expect, test } from "bun:test";
import { createProxyHandler, type ProxyHandlerDeps } from "../src/handler";
import { byteBoundHold, type HoldEstimator } from "../src/hold";
import type { MeteringLedgerPort } from "../src/ledger/port";
import { requiredPricedModel } from "./support/priced-model";
import { OPENAI_MODEL } from "./support/openai-fixture";

const TOKEN = "pr_request_gate";
const DEFAULT_OUTPUT_CAP = 64;
const TINFOIL_MODEL = requiredPricedModel("tinfoil");

type Calls = {
  estimate: number;
  openHold: number;
  settleHold: number;
  upstream: number;
};

type ApiCase = {
  label: string;
  provider: "anthropic" | "openai" | "tinfoil";
  path: string;
  model: string;
  capField: string;
  requestBody: (capLiteral: string) => string;
  responseBody: object;
};

const apiCases: ApiCase[] = [
  {
    label: "Anthropic Messages max_tokens",
    provider: "anthropic",
    path: "/v1/messages",
    model: "claude-opus-4-8",
    capField: "max_tokens",
    requestBody: (cap) =>
      `{"model":"claude-opus-4-8","max_tokens":${cap},"messages":[{"role":"user","content":"hello"}]}`,
    responseBody: {
      model: "claude-opus-4-8",
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [],
    },
  },
  {
    label: "OpenAI Chat max_completion_tokens",
    provider: "openai",
    path: "/v1/chat/completions",
    model: OPENAI_MODEL,
    capField: "max_completion_tokens",
    requestBody: (cap) =>
      `{"model":${JSON.stringify(OPENAI_MODEL)},"max_completion_tokens":${cap},"messages":[{"role":"user","content":"hello"}]}`,
    responseBody: {
      model: OPENAI_MODEL,
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      choices: [],
    },
  },
  {
    label: "OpenAI Chat max_tokens",
    provider: "openai",
    path: "/v1/chat/completions",
    model: OPENAI_MODEL,
    capField: "max_tokens",
    requestBody: (cap) =>
      `{"model":${JSON.stringify(OPENAI_MODEL)},"max_tokens":${cap},"messages":[{"role":"user","content":"hello"}]}`,
    responseBody: {
      model: OPENAI_MODEL,
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      choices: [],
    },
  },
  {
    label: "OpenAI Responses max_output_tokens",
    provider: "openai",
    path: "/v1/responses",
    model: OPENAI_MODEL,
    capField: "max_output_tokens",
    requestBody: (cap) => `{"model":${JSON.stringify(OPENAI_MODEL)},"max_output_tokens":${cap},"input":"hello"}`,
    responseBody: {
      object: "response",
      status: "completed",
      model: OPENAI_MODEL,
      usage: { input_tokens: 1, output_tokens: 1 },
      output: [],
    },
  },
  {
    label: "Tinfoil Chat max_completion_tokens",
    provider: "tinfoil",
    path: "/v1/chat/completions",
    model: TINFOIL_MODEL,
    capField: "max_completion_tokens",
    requestBody: (cap) =>
      `{"model":${JSON.stringify(TINFOIL_MODEL)},"max_completion_tokens":${cap},"messages":[{"role":"user","content":"hello"}]}`,
    responseBody: {
      model: TINFOIL_MODEL,
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      choices: [],
    },
  },
  {
    label: "Tinfoil Chat max_tokens",
    provider: "tinfoil",
    path: "/v1/chat/completions",
    model: TINFOIL_MODEL,
    capField: "max_tokens",
    requestBody: (cap) =>
      `{"model":${JSON.stringify(TINFOIL_MODEL)},"max_tokens":${cap},"messages":[{"role":"user","content":"hello"}]}`,
    responseBody: {
      model: TINFOIL_MODEL,
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      choices: [],
    },
  },
];

const invalidCaps = [
  { label: "zero", literal: "0" },
  { label: "a negative value", literal: "-1" },
  { label: "null", literal: "null" },
  { label: "a string", literal: "\"32\"" },
  { label: "a boolean", literal: "true" },
  { label: "an array", literal: "[32]" },
  { label: "an object", literal: "{}" },
  { label: "a fractional value", literal: "1.5" },
  { label: "a value outside the safe integer range", literal: "9007199254740992" },
  { label: "an overflowing JSON number", literal: "1e309" },
] as const;

function request(api: ApiCase, body: string): Request {
  const auth: Record<string, string> = api.provider === "anthropic"
    ? { "x-api-key": TOKEN }
    : { authorization: `Bearer ${TOKEN}` };
  return new Request(`https://proxy.local${api.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body,
  });
}

function harness(api: ApiCase, defaultMaxOutputTokens = DEFAULT_OUTPUT_CAP) {
  const calls: Calls = { estimate: 0, openHold: 0, settleHold: 0, upstream: 0 };
  const heldCaps: number[] = [];
  const forwarded: Record<string, unknown>[] = [];
  const estimateHold: HoldEstimator = (input) => {
    calls.estimate += 1;
    heldCaps.push(input.maxTokens);
    return byteBoundHold(input);
  };
  const balances: MeteringLedgerPort = {
    getBalance: async () => 10_000_000_000,
    openHold: async (_hash, micros) => {
      calls.openHold += 1;
      if (!Number.isSafeInteger(micros) || micros < 0) {
        throw new Error("metering amount must be a non-negative safe integer");
      }
      return true;
    },
    settleHold: async () => {
      calls.settleHold += 1;
      return true;
    },
  };
  const upstreamFetch = (async (_url: unknown, init: RequestInit) => {
    calls.upstream += 1;
    const body = JSON.parse(init.body as string);
    forwarded.push(body);
    if (body.stream) {
      const events = api.provider === "anthropic"
        ? [{ type: "message_start", message: api.responseBody }, { type: "message_stop" }]
        : api.path === "/v1/responses"
          ? [{ type: "response.completed", response: api.responseBody }]
          : [api.responseBody, "[DONE]"];
      return new Response(events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json(api.responseBody);
  }) as unknown as typeof fetch;
  const deps: ProxyHandlerDeps = {
    upstreamTimeoutMs: 1_000,
    maxMessagesBodyBytes: 33_554_432,
    defaultMaxOutputTokens,
    balances,
    upstreamFetch,
  };
  if (api.provider === "anthropic") {
    deps.anthropic = {
      apiKey: "anthropic-key",
      baseUrl: "https://anthropic.example",
      version: "2023-06-01",
      estimateHold,
    };
  } else if (api.provider === "openai") {
    deps.openai = {
      apiKey: "openai-key",
      baseUrl: "https://openai.example",
      estimateHold,
    };
  } else {
    deps.tinfoil = {
      apiKey: "tinfoil-key",
      baseUrl: "https://tinfoil.example",
      estimateHold,
    };
  }
  return { handler: createProxyHandler(deps), calls, heldCaps, forwarded };
}

async function observed(handler: (req: Request) => Promise<Response>, req: Request, calls: Calls) {
  let status: number | null = null;
  let rejection: string | null = null;
  try {
    status = (await handler(req)).status;
  } catch (error) {
    rejection = error instanceof Error ? error.message : String(error);
  }
  return { status, rejection, ...calls };
}

for (const api of apiCases) {
  for (const cap of invalidCaps) {
    test(`${api.label} rejects ${cap.label} before metering or forwarding`, async () => {
      const { handler, calls } = harness(api);
      expect(await observed(handler, request(api, api.requestBody(cap.literal)), calls)).toEqual({
        status: 400,
        rejection: null,
        estimate: 0,
        openHold: 0,
        settleHold: 0,
        upstream: 0,
      });
    });
  }

  test(`${api.label} forwards exactly the cap used to size the hold`, async () => {
    const { handler, heldCaps, forwarded } = harness(api);
    const res = await handler(request(api, api.requestBody("32")));
    expect(res.status).toBe(200);
    expect(heldCaps).toEqual([32]);
    const capField = api.provider === "tinfoil" ? "max_completion_tokens" : api.capField;
    expect(forwarded[0]![capField]).toBe(32);
    if (api.path === "/v1/chat/completions") {
      const otherField = capField === "max_tokens" ? "max_completion_tokens" : "max_tokens";
      expect(Object.hasOwn(forwarded[0]!, otherField)).toBe(false);
    }
  });
}

test("OpenAI Responses rejects background execution before metering or forwarding", async () => {
  const api = apiCases.find((candidate) =>
    candidate.provider === "openai" && candidate.path === "/v1/responses"
  )!;
  const { handler, calls } = harness(api);
  const body = JSON.stringify({
    model: api.model,
    max_output_tokens: 32,
    background: true,
    input: "hello",
  });

  expect(await observed(handler, request(api, body), calls)).toEqual({
    status: 400,
    rejection: null,
    estimate: 0,
    openHold: 0,
    settleHold: 0,
    upstream: 0,
  });
});

const endpoints = apiCases.filter((api, index) => apiCases.findIndex((other) => other.provider === api.provider && other.path === api.path) === index);

for (const api of endpoints) {
  for (const stream of [null, 0, 1, "true", "false", [], {}]) {
    test(`${api.label} rejects stream=${JSON.stringify(stream)} before spending`, async () => {
      const { handler, calls } = harness(api);
      const body = { ...JSON.parse(api.requestBody("32")), stream };
      const res = await handler(request(api, JSON.stringify(body)));
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("invalid_stream");
      expect(calls).toEqual({ estimate: 0, openHold: 0, settleHold: 0, upstream: 0 });
    });
  }

  test(`${api.label} accepts boolean stream values`, async () => {
    for (const stream of [false, true]) {
      const { handler, forwarded } = harness(api);
      const body = { ...JSON.parse(api.requestBody("32")), stream };
      const res = await handler(request(api, JSON.stringify(body)));
      expect(res.status).toBe(200);
      await res.text();
      expect(forwarded[0]!.stream).toBe(stream);
    }
  });

  test(`${api.label} applies a default only when the cap is omitted`, async () => {
    const { handler, heldCaps, forwarded } = harness(api);
    const body = JSON.parse(api.requestBody("32"));
    const capField = api.capField;
    delete body[capField];
    expect((await handler(request(api, JSON.stringify(body)))).status).toBe(200);
    expect(heldCaps).toEqual([DEFAULT_OUTPUT_CAP]);
    expect(forwarded[0]![capField]).toBe(DEFAULT_OUTPUT_CAP);
    const strict = harness(api, 0);
    const missing = await strict.handler(request(api, JSON.stringify(body)));
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("max_tokens_required");
    expect(strict.calls).toEqual({ estimate: 0, openHold: 0, settleHold: 0, upstream: 0 });
  });
}

for (const api of endpoints.filter((api) => api.path === "/v1/chat/completions")) {
  test(`${api.provider} checks both cap aliases and normalizes equal values`, async () => {
    const { handler, calls, heldCaps, forwarded } = harness(api);
    const base = JSON.parse(api.requestBody("32"));
    for (const invalid of [64, null, 0, "32", 1.5]) {
      for (const caps of [
        { max_completion_tokens: 32, max_tokens: invalid },
        { max_completion_tokens: invalid, max_tokens: 32 },
      ]) {
        const res = await handler(request(api, JSON.stringify({ ...base, ...caps })));
        expect(res.status).toBe(400);
        expect(await res.text()).toContain("invalid_max_tokens");
      }
    }
    expect(calls).toEqual({ estimate: 0, openHold: 0, settleHold: 0, upstream: 0 });
    expect((await handler(request(api, JSON.stringify({ ...base, max_tokens: 32 })))).status).toBe(200);
    expect(heldCaps).toEqual([32]);
    expect(forwarded[0]!.max_completion_tokens).toBe(32);
    expect(Object.hasOwn(forwarded[0]!, "max_tokens")).toBe(false);
  });
}

test("Responses background must be absent or exactly false", async () => {
  const api = endpoints.find((api) => api.path === "/v1/responses")!;
  const { handler, calls } = harness(api);
  const base = JSON.parse(api.requestBody("32"));
  for (const background of [null, 0, 1, "false", [], {}]) {
    const res = await handler(request(api, JSON.stringify({ ...base, background })));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("unsupported_option");
  }
  expect(calls).toEqual({ estimate: 0, openHold: 0, settleHold: 0, upstream: 0 });
  for (const body of [base, { ...base, background: false }]) {
    expect((await handler(request(api, JSON.stringify(body)))).status).toBe(200);
  }
});

test("handler construction rejects an invalid default output cap", () => {
  for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => harness(apiCases[0]!, invalid)).toThrow("defaultMaxOutputTokens must be zero or a positive safe integer");
  }
  for (const valid of [0, 1, Number.MAX_SAFE_INTEGER]) {
    expect(() => harness(apiCases[0]!, valid)).not.toThrow();
  }
});
