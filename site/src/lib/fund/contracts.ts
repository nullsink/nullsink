export type Rail = {
  name: string;
  unit: string;
  confirmations: number;
};

export type RailsResponse = {
  default: string;
  purchase: { min_usd: number; max_usd: number; markup_multiplier: number };
  rails: Rail[];
};

export type Quote = {
  pay_to: string;
  pay_uri: string;
  amount: string;
  unit: string;
  rate_usd: number;
  confirmations_required: number;
  expires_at: number;
};

export type OrderStatus = {
  state: "waiting" | "detected" | "confirming" | "finalizing" | "closed";
  confirmations?: number;
  required?: number;
  received?: string;
  expected?: string;
  unit?: string;
  expires_at?: number;
};

export type ApiFailure = {
  kind: "network" | "rate_limited" | "server" | "invalid_response";
  status: number;
  code: string;
  retryAfterSec?: number;
};

type JsonResponse = {
  response: Response;
  body: unknown;
};

const READ_REQUEST_TIMEOUT_MS = 15_000;
const QUOTE_REQUEST_TIMEOUT_MS = 60_000;

const ORDER_STATES = new Set<OrderStatus["state"]>(["waiting", "detected", "confirming", "finalizing", "closed"]);
const PAYMENT_RAILS: Record<string, { amountField: string; unit: string }> = {
  monero: { amountField: "tx_amount", unit: "XMR" },
  bitcoin: { amountField: "amount", unit: "BTC" },
};

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function integerAtLeastZero(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function decimalAmount(value: unknown): value is string {
  return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value);
}

function retryAfter(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function failure(response: Response, body: unknown): ApiFailure {
  let code = "unknown";
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") code = body.error;
  return {
    kind: response.status === 429 ? "rate_limited" : "server",
    status: response.status,
    code,
    retryAfterSec: retryAfter(response),
  };
}

function networkFailure(code: "network" | "timeout" = "network"): ApiFailure {
  return { kind: "network", status: 0, code };
}

function invalidResponse(): ApiFailure {
  return { kind: "invalid_response", status: 0, code: "invalid_response" };
}

/**
 * Bound the complete funding response, including JSON body consumption.
 * No request is retried here: a failed POST /buy can have an ambiguous server outcome.
 */
export async function requestFundingJson(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<JsonResponse> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const operation = (async (): Promise<JsonResponse> => {
    try {
      const response = await fetch(input, { ...init, signal: controller.signal });
      const body = await response.json().catch(() => null) as unknown;
      return { response, body };
    } catch {
      throw networkFailure(timedOut || controller.signal.aborted ? "timeout" : "network");
    }
  })();

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(networkFailure("timeout"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function getRails(): Promise<RailsResponse> {
  const { response, body: rawBody } = await requestFundingJson(
    "/rails",
    { headers: { accept: "application/json" }, cache: "no-store" },
    READ_REQUEST_TIMEOUT_MS,
  );
  if (!response.ok) throw failure(response, rawBody);

  return parseRailsResponse(rawBody);
}

export function parseRailsResponse(rawBody: unknown): RailsResponse {
  const body = rawBody as Partial<RailsResponse> | null;
  const rails = body?.rails;
  const purchase = body?.purchase;
  if (
    !body ||
    typeof body.default !== "string" ||
    !Array.isArray(rails) ||
    rails.length === 0 ||
    !purchase ||
    !finitePositive(purchase.min_usd) ||
    !finitePositive(purchase.max_usd) ||
    purchase.max_usd < purchase.min_usd ||
    typeof purchase.markup_multiplier !== "number" ||
    !Number.isFinite(purchase.markup_multiplier) ||
    purchase.markup_multiplier < 1 ||
    purchase.markup_multiplier > 100 ||
    !rails.every((rail) =>
      rail &&
      typeof rail.name === "string" &&
      PAYMENT_RAILS[rail.name]?.unit === rail.unit &&
      typeof rail.unit === "string" &&
      integerAtLeastZero(rail.confirmations),
    ) ||
    new Set(rails.map((rail) => rail.name)).size !== rails.length ||
    !rails.some((rail) => rail.name === body.default)
  ) {
    throw invalidResponse();
  }
  return body as RailsResponse;
}

export async function requestQuote(hash: string, creditUsd: number, rail: string): Promise<Quote> {
  const { response, body: rawBody } = await requestFundingJson(
    "/buy",
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ hash, credit_usd: creditUsd, rail }),
    },
    QUOTE_REQUEST_TIMEOUT_MS,
  );
  if (!response.ok) throw failure(response, rawBody);

  const body = rawBody as Partial<Quote> | null;
  const paymentRail = PAYMENT_RAILS[rail];
  const uri = typeof body?.pay_uri === "string" ? body.pay_uri : "";
  const schemeEnd = uri.indexOf(":");
  const queryStart = uri.indexOf("?");
  const uriAddress = schemeEnd >= 0 ? uri.slice(schemeEnd + 1, queryStart >= 0 ? queryStart : undefined) : "";
  const uriQuery = queryStart >= 0 ? new URLSearchParams(uri.slice(queryStart + 1)) : new URLSearchParams();
  if (
    !body ||
    !paymentRail ||
    typeof body.pay_to !== "string" ||
    body.pay_to.length === 0 || body.pay_to.length > 128 ||
    typeof body.pay_uri !== "string" ||
    uri.slice(0, schemeEnd).toLowerCase() !== rail ||
    uriAddress !== body.pay_to ||
    !decimalAmount(body.amount) ||
    !finitePositive(Number(body.amount)) ||
    uriQuery.get(paymentRail.amountField) !== body.amount ||
    typeof body.unit !== "string" ||
    body.unit !== paymentRail.unit ||
    !finitePositive(body.rate_usd) ||
    !integerAtLeastZero(body.confirmations_required) ||
    !finitePositive(body.expires_at)
  ) {
    throw invalidResponse();
  }
  return body as Quote;
}

export async function getOrderStatus(hash: string, address?: string): Promise<OrderStatus> {
  const { response, body: rawBody } = await requestFundingJson(
    "/order-status",
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(address ? { hash, address } : { hash }),
    },
    READ_REQUEST_TIMEOUT_MS,
  );
  if (!response.ok) throw failure(response, rawBody);

  const body = rawBody as Partial<OrderStatus> | null;
  if (!body || typeof body.state !== "string" || !ORDER_STATES.has(body.state as OrderStatus["state"])) {
    throw invalidResponse();
  }
  for (const field of ["confirmations", "required", "expires_at"] as const) {
    if (body[field] !== undefined && !integerAtLeastZero(body[field])) throw invalidResponse();
  }
  for (const field of ["received", "expected", "unit"] as const) {
    if (body[field] !== undefined && typeof body[field] !== "string") throw invalidResponse();
  }
  if (body.received !== undefined && !decimalAmount(body.received)) throw invalidResponse();
  if (body.expected !== undefined && (!decimalAmount(body.expected) || !finitePositive(Number(body.expected)))) throw invalidResponse();
  const received = body.received === undefined ? 0 : Number(body.received);
  if (!Number.isFinite(received) || received < 0) throw invalidResponse();
  if (body.state === "waiting" && received > 0) throw invalidResponse();
  if ((body.state === "confirming" || body.state === "finalizing") && received <= 0) throw invalidResponse();
  if (body.state === "confirming" && body.confirmations !== undefined && body.required !== undefined && body.confirmations >= body.required) throw invalidResponse();
  if (body.state === "finalizing" && body.confirmations !== undefined && body.required !== undefined && body.confirmations < body.required) throw invalidResponse();
  return body as OrderStatus;
}

export async function getBalance(token: string): Promise<number | null> {
  const { response, body: rawBody } = await requestFundingJson(
    "/balance",
    {
      headers: { accept: "application/json", "x-api-key": token },
      cache: "no-store",
    },
    READ_REQUEST_TIMEOUT_MS,
  );
  if (response.status === 401) return null;
  if (!response.ok) throw failure(response, rawBody);

  const body = rawBody as { balance_usd?: unknown } | null;
  if (!body || typeof body.balance_usd !== "number" || !Number.isFinite(body.balance_usd) || body.balance_usd < 0) {
    throw invalidResponse();
  }
  return body.balance_usd;
}
