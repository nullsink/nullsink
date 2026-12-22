import { RAIL_META, type RailMeta } from "../../../../core/src/rails/catalog";

export type PaymentKind = RailMeta["payment_kind"];

export type Rail = {
  name: string;
  unit: string;
  confirmations: number;
  payment_kind: PaymentKind;
  available?: boolean;
};

export type RailsResponse = {
  default: string;
  purchase: { min_usd: number; max_usd: number; markup_multiplier: number };
  rails: Rail[];
};

export type Quote = {
  payment_kind: PaymentKind;
  payment_ref?: string;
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
  rail?: string;
  payment_kind?: PaymentKind;
  payment_ref?: string;
};

export type OrderSelector = string | { address: string; payment_ref?: never } | { payment_ref: string; address?: never };

export type ApiFailure = {
  kind: "network" | "rate_limited" | "server" | "invalid_response" | "unexpected";
  status: number;
  code: string;
  retryAfterSec?: number;
};

export function asFailure(error: unknown): ApiFailure {
  const fallback: ApiFailure = { kind: "unexpected", status: 0, code: "unexpected" };
  if (!error || typeof error !== "object") return fallback;
  const failure = error as Partial<ApiFailure>;
  const { kind, status, code, retryAfterSec } = failure;
  if (typeof status !== "number" || !Number.isInteger(status) || typeof code !== "string" || !code) return fallback;
  if (retryAfterSec !== undefined && (!Number.isSafeInteger(retryAfterSec) || retryAfterSec <= 0)) return fallback;

  switch (kind) {
    case "rate_limited":
      if (status === 429) return failure as ApiFailure;
      break;
    case "server":
      if (status >= 300 && status <= 599 && status !== 429) return failure as ApiFailure;
      break;
    case "network":
      if (status === 0 && (code === "network" || code === "timeout")) return failure as ApiFailure;
      break;
    case "invalid_response":
    case "unexpected":
      if (status === 0 && code === kind) return failure as ApiFailure;
      break;
  }
  return fallback;
}

type JsonResponse = {
  response: Response;
  body: unknown;
};

const READ_REQUEST_TIMEOUT_MS = 15_000;
const QUOTE_REQUEST_TIMEOUT_MS = 60_000;

const ORDER_STATES = new Set<OrderStatus["state"]>(["waiting", "detected", "confirming", "finalizing", "closed"]);
const ADDRESS_AMOUNT_FIELDS: Record<string, string> = {
  monero: "tx_amount",
  bitcoin: "amount",
};
const MAX_INVOICE_LENGTH = 8_192;

function railMeta(rail: unknown): RailMeta | undefined {
  return typeof rail === "string" && Object.hasOwn(RAIL_META, rail) ? RAIL_META[rail] : undefined;
}

function paymentKind(rail: unknown, kind: unknown): PaymentKind | undefined {
  const meta = railMeta(rail);
  if (!meta) return undefined;
  // Old on-chain responses omitted the kind. An unknown recovery rail cannot inherit that exception.
  return kind === meta.payment_kind || (kind === undefined && meta.payment_kind === "address")
    ? meta.payment_kind : undefined;
}

function paymentRef(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

function lightningInvoice(value: unknown): value is string {
  // The authenticated receiver validates the signed invoice. Here bound the amount-bearing BOLT11
  // text and wallet handoff without introducing invoice cryptography in the browser.
  return typeof value === "string" && value.length <= MAX_INVOICE_LENGTH && value === value.trim() &&
    /^ln(?:bc|tb|tbs|bcrt)[1-9]\d*[munp]?1[023456789acdefghjklmnpqrstuvwxyz]{20,}$/.test(value);
}

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function integerAtLeastZero(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decimalAmount(value: unknown): value is string {
  return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value);
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1_000);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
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
      railMeta(rail.name)?.unit === rail.unit &&
      paymentKind(rail.name, rail.payment_kind) !== undefined &&
      typeof rail.unit === "string" &&
      integerAtLeastZero(rail.confirmations) &&
      (rail.payment_kind !== "lightning_invoice" || rail.confirmations === 0) &&
      (rail.available === undefined ? rail.payment_kind !== "lightning_invoice" : typeof rail.available === "boolean"),
    ) ||
    new Set(rails.map((rail) => rail.name)).size !== rails.length ||
    !rails.some((rail) => rail.name === body.default)
  ) {
    throw invalidResponse();
  }
  return { ...body, rails: rails.map((rail) => ({ ...rail, payment_kind: paymentKind(rail.name, rail.payment_kind)! })) } as RailsResponse;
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
  const paymentRail = railMeta(rail);
  const kind = paymentKind(rail, body?.payment_kind);
  const uri = typeof body?.pay_uri === "string" ? body.pay_uri : "";
  const schemeEnd = uri.indexOf(":");
  const queryStart = uri.indexOf("?");
  const uriAddress = schemeEnd >= 0 ? uri.slice(schemeEnd + 1, queryStart >= 0 ? queryStart : undefined) : "";
  const uriQuery = kind === "address" && uri.length <= 1_024 && queryStart >= 0
    ? new URLSearchParams(uri.slice(queryStart + 1)) : new URLSearchParams();
  if (
    !body ||
    !paymentRail || !kind ||
    !decimalAmount(body.amount) ||
    !finitePositive(Number(body.amount)) ||
    (kind === "lightning_invoice"
      ? !lightningInvoice(body.pay_to) || uri !== `lightning:${body.pay_to}` || !paymentRef(body.payment_ref) || body.confirmations_required !== 0
      : typeof body.pay_to !== "string" || body.pay_to.length === 0 || body.pay_to.length > 128 ||
        typeof body.pay_uri !== "string" || uri.length > 1_024 || uri.slice(0, schemeEnd).toLowerCase() !== rail ||
        uriAddress !== body.pay_to || uriQuery.get(ADDRESS_AMOUNT_FIELDS[rail]!) !== body.amount ||
        body.payment_ref !== undefined) ||
    typeof body.unit !== "string" ||
    body.unit !== paymentRail.unit ||
    !finitePositive(body.rate_usd) ||
    !integerAtLeastZero(body.confirmations_required) ||
    !integerAtLeastZero(body.expires_at) || body.expires_at === 0
  ) {
    throw invalidResponse();
  }
  return { ...body, payment_kind: kind } as Quote;
}

export async function getOrderStatus(hash: string, selector?: OrderSelector): Promise<OrderStatus> {
  const address = typeof selector === "string" ? selector : selector?.address;
  const ref = typeof selector === "object" ? selector?.payment_ref : undefined;
  if ((address !== undefined && (typeof address !== "string" || !address.length || address.length > 128)) ||
      (ref !== undefined && !paymentRef(ref)) || (address !== undefined && ref !== undefined)) throw invalidResponse();
  const { response, body: rawBody } = await requestFundingJson(
    "/order-status",
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(ref !== undefined ? { hash, payment_ref: ref } : address !== undefined ? { hash, address } : { hash }),
    },
    READ_REQUEST_TIMEOUT_MS,
  );
  if (!response.ok) throw failure(response, rawBody);

  const body = rawBody as Partial<OrderStatus> | null;
  if (!body || typeof body.state !== "string" || !ORDER_STATES.has(body.state as OrderStatus["state"])) {
    throw invalidResponse();
  }
  if (body.state === "closed") {
    if (Object.keys(body).some((field) => field !== "state")) throw invalidResponse();
    return { state: "closed" };
  }
  const meta = railMeta(body.rail);
  const kind = paymentKind(body.rail, body.payment_kind);
  if (body.rail !== undefined || body.payment_kind !== undefined) {
    if (!meta || !kind || body.unit !== meta.unit) throw invalidResponse();
  }
  if (kind === "lightning_invoice") {
    if (!paymentRef(body.payment_ref) || (ref !== undefined && body.payment_ref !== ref) || address !== undefined ||
        !integerAtLeastZero(body.expires_at) || body.expires_at === 0 ||
        !decimalAmount(body.received) || Number(body.received) !== 0 || !decimalAmount(body.expected) ||
        body.confirmations !== 0 || body.required !== 0 ||
        (body.state !== "waiting" && body.state !== "detected")) throw invalidResponse();
  } else if (body.payment_ref !== undefined || ref !== undefined) {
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
  return { ...body, ...(kind ? { payment_kind: kind } : {}) } as OrderStatus;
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
