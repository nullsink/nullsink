// PROXY TRUST DOMAIN request handler: the metered money path (POST /v1/*) plus the two free reads it owns
// (GET /balance, GET /v1/models). A factory over an injected dependency bag, so tests supply in-memory stores
// and a stubbed upstream fetch — no port, no network. proxy.ts wires production deps; pure helpers (pricing,
// usage, hashing) are imported directly.
//
// This module must NOT import anything from the payments trust domain (rails, the order store, /buy). The proxy binary is the
// unit the sealed tier attests, so it must never bundle payments code — that's a structural guarantee, not a
// tree-shaking hope. The combined trust-domain router lives in test/support/handler-combined.ts, which only
// the tests import; neither composition root does.
import { hashToken } from "./ledger/hash";
import { priceUsage, priceHoldBound, pricedModels, type Metered, type UsageEvidence } from "./cost";
import type { UpfrontRefusal } from "./cost/usage/types";
import { BUILD_VERSION } from "./version";
import * as log from "./log";
import * as metrics from "./metrics";
import { selectProviders, resolveProvider, type Provider } from "./providers";
import { makeProxyEndpoints } from "./endpoints/proxy";
import { deny, denyApi, apiErrorBody, NO_API_KEY, CONFLICTING_CREDENTIALS, INSUFFICIENT_BALANCE, INFERENCE_BILLING_OUTCOME_HEADER, scrubRespHeaders, buildUpstreamHeaders, noStore } from "./http";
import { readProxyToken } from "./http/proxy-token";
import { readBoundedText } from "./http/body";
import { isValidHoldResult, type HoldEstimator, type HoldResult } from "./hold";
import type { MeteringLedgerPort } from "./ledger/port";
import type { TokenBucket } from "./ratelimit";

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

// Timeout failures may be DOMExceptions (and can cross runtime/realm boundaries), so classify by the stable
// Web-platform name rather than `instanceof Error`. Some fetch implementations reject a body read with a
// generic AbortError even though the originating signal retains the more precise TimeoutError reason.
const isTimeoutError = (value: unknown): boolean => isRecord(value) && value.name === "TimeoutError";

// Does an upstream error body indicate a billing/credit/quota failure (OUR account, not the user's
// request)? Match the provider's STRUCTURED error fields (type/code, and a tight message phrase), not the
// whole body: a generic 400 often echoes the user's own prompt, which could contain "billing"/"quota" and
// be masked by mistake, hiding a fixable error. OpenAI signals via type/code = "insufficient_quota";
// Anthropic has no distinct type, so we anchor on its exact phrasing. Falls back to the raw text only when
// the body isn't JSON.
function isBillingError(text: string): boolean {
  const phrase = /credit balance is too low|purchase credits/i;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return phrase.test(text); // non-JSON body: best-effort on the raw text
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return false;
  const err = parsed.error;
  const tags = [err.type, err.code].filter((value): value is string => typeof value === "string");
  return tags.some((tag) => tag === "insufficient_quota" || tag === "billing_error")
    || phrase.test(typeof err.message === "string" ? err.message : "");
}

// Did the provider reject OUR substituted upstream credential or permission? Status is usually 401/403, but
// compatibility gateways sometimes misclassify it; honor stable structured type/code identifiers as well so
// making unrelated statuses transparent cannot expose operator account state.
function isOperatorAuthError(status: number, text: string): boolean {
  if (status === 401 || status === 403 || status === 407) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return false;
  const err = parsed.error;
  const tags = [err.type, err.code].filter((value): value is string => typeof value === "string");
  return tags.some((tag) => ["authentication_error", "permission_error", "invalid_api_key"].includes(tag));
}

// Did the upstream reject the MODEL ITSELF (not the request shape)? Handled uniformly across providers +
// endpoints, whose status codes differ (verified live 2026-06-22): Anthropic /v1/messages → 404
// `not_found_error`; OpenAI /v1/chat/completions → 404 and /v1/responses → 400, both carrying
// `error.code: "model_not_found"`. Our metered paths are fixed + valid, so any 404 from them is a bad model;
// OpenAI also flags it on a 400 via the code — which a bare status check would miss (and would wrongly relay).
export function isModelNotFound(status: number, text: string): boolean {
  if (status === 404) return true; // metered endpoints are fixed, so any 404 means their model is unavailable
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return false;
  return parsed.error.code === "model_not_found"; // OpenAI /v1/responses reports this on a 400
}

// Structured detail for operator-private / model-not-found logs: the provider's stable error `type` (+ `code`
// when present — OpenAI) and a length-capped `message`, read from `error.*` ONLY. Reading just `error.*`
// structurally DROPS Anthropic's sibling `request_id` (an upstream correlation id we don't want in the
// journal) and replaces the old indiscriminate 300-char raw-body slice. Safe to log: these paths are our
// account state (key/billing) or a model 404 — that message names OUR account state or the rejected model id,
// never a prompt. Other relayed errors do not log their bodies because any status can echo request content.
// Non-JSON → a short bounded
// slice (no request_id possible); JSON without `error.*` → "" (don't slice the raw — it may hold request_id).
export function maskedErrorDetail(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.slice(0, 120);
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return "";
  const err = parsed.error;
  const head = [err.type, err.code].filter((x) => typeof x === "string").join("/");
  const msg = typeof err.message === "string" ? err.message.slice(0, 200) : "";
  return [head, msg].filter(Boolean).join(": ");
}

// A non-OK upstream response is relayed verbatim unless it exposes OUR upstream account state. The upstream's
// status is not a reliable fault classifier: gateways and compatibility layers sometimes report request-
// validation failures as 5xx, and replacing those bodies with `service_unavailable` leaves the caller unable
// to fix the request. Keep only our credential/permission/billing failures opaque; everything else retains the
// provider's exact status, body, and actionable detail.
// The caller has already refunded the hold; `text` is the already-read upstream body.
function relayOrSanitizeUpstream(provider: { id: string }, upstream: Response, text: string): Response {
  const s = upstream.status;
  const relay = (retryable: boolean) => {
    const headers = scrubRespHeaders(upstream);
    // The caller chooses whether upstream advice or a nullsink terminal override applies. Always expose
    // a valid hint without changing the response body/status or the upstream Retry-After delay.
    headers.set("x-should-retry", retryable ? "true" : "false");
    return new Response(text, { status: s, statusText: upstream.statusText, headers });
  };

  const billing = isBillingError(text);
  const auth = isOperatorAuthError(s, text);

  // We replaced the caller's credentials with ours before forwarding, so an upstream auth/permission error
  // describes OUR key. Likewise, every 402 and a structured billing/quota failure describes OUR provider
  // account. Those are the only response bodies we suppress.
  if (auth || billing || s === 402) {
    log.error("upstream", `masked ${s} (refunded, operator-private): ${maskedErrorDetail(text)}`);
    metrics.recordUpstream(auth ? "auth" : "billing");
    return new Response(apiErrorBody(provider.id, 503, "service_unavailable"), {
      status: 503,
      headers: { "content-type": "application/json", "x-should-retry": "false" },
    });
  }

  // Model not found — classify it uniformly despite the providers' differing statuses, but preserve the
  // provider's exact response so the caller sees which model was rejected and why.
  if (isModelNotFound(s, text)) {
    metrics.recordUpstream("notfound");
    log.warn("upstream", `model not found upstream (refunded): ${maskedErrorDetail(text)}`);
    return relay(false);
  }

  // Everything else is transparent. Keep the existing aggregate taxonomy so operational metrics and the
  // served↔request reconciliation remain stable while the caller gets the provider's real explanation.
  const throttled = s === 429;
  if (throttled) metrics.recordUpstream("throttle");
  else if (s >= 500) metrics.recordUpstream("server");
  else if (s === 400 || s === 413 || s === 422) metrics.recordUpstream("relayed4xx");
  else metrics.recordUpstream("other");

  if (!(s === 400 || s === 413 || s === 422)) {
    log.error("upstream", `relayed ${s} (refunded; exact detail returned to caller)`);
  }
  // Match the stock Anthropic/OpenAI SDK policy: exact provider hints take precedence on relayed errors;
  // absent or malformed hints fall back to transient statuses. Auth/billing and model failures above stay
  // terminal even if the provider says otherwise. A retry hint describes recovery, not a billing outcome.
  const retryHint = upstream.headers.get("x-should-retry");
  const retryable = retryHint === "true" || (retryHint !== "false" && (s === 408 || s === 409 || throttled || s >= 500));
  return relay(retryable);
}

export type ProxyHandlerDeps = {
  // Provider configs — each present iff its key is set (proxy.ts). At least one is required: selectProviders
  // throws on an all-absent set and the root fails fast at boot. Absent → that provider's endpoints 404, so
  // the proxy runs any subset of the configured providers.
  anthropic?: {
    apiKey: string;
    baseUrl: string;
    version: string;
    estimateHold: HoldEstimator; // sizes the pre-flight hold; prod default is count_tokens, byte bound as fallback
  };
  openai?: {
    apiKey: string;
    baseUrl: string;
    estimateHold: HoldEstimator; // OpenAI's own hold estimator (count via /v1/responses/input_tokens, byte fallback)
  };
  // Tinfoil config — present iff TINFOIL_API_KEY is set. OpenAI-compatible; shares /v1/chat/completions with
  // OpenAI (the handler routes by model). No count_tokens endpoint → byte-bound hold.
  tinfoil?: {
    apiKey: string;
    baseUrl: string;
    estimateHold: HoldEstimator;
  };
  upstreamTimeoutMs: number;
  maxMessagesBodyBytes: number;
  // Promise-only boundary for every metering read/write. Production supplies the socket client; tests can
  // supply the local adapter without changing request settlement semantics.
  balances: MeteringLedgerPort;
  // Output cap applied (and injected into the forwarded body) when a request OMITS one. 0/undefined =
  // require an explicit cap (max_tokens_required). Set it (DEFAULT_MAX_OUTPUT_TOKENS) so stock OpenAI clients
  // that don't send a cap work. Provider-agnostic.
  defaultMaxOutputTokens?: number;
  upstreamFetch: typeof fetch; // injectable so tests stub the upstream without a network
  sealedChat?: (req: Request) => Promise<Response>; // operator-only transport, absent by default
  sealedGateway?: {
    metadata: (req: Request) => Promise<Response>;
    chat: (req: Request) => Promise<Response>;
  };
  // Global, identity-free throttle for this trust domain's unauthenticated READ endpoints (/balance, /v1/models):
  // no money gate + a DB read per call, so a flood is pure free work — cap the aggregate rate. Fail-safe, no
  // IP/token key (privacy thesis). Omitted = no limit (e.g. tests). Each process gets its OWN bucket, so the
  // two together must be retuned or aggregate read capacity doubles. The metered endpoints deliberately get
  // NO such bucket: the atomic hold already makes unfunded requests cost nothing.
  readRateLimit?: TokenBucket;
  // Registry of live streaming settle() callbacks — each stream adds itself for its lifetime and removes
  // itself the moment its billing finalizes (done/error/cancel). The root's shutdown handler drains this on
  // SIGTERM so a request still streaming at restart is reconciled instead of force-closed with its hold
  // un-reconciled. Idempotent, so a drain racing a natural settle is safe. Omitted in tests → throwaway set.
  inflight?: Set<(reason?: "drain") => Promise<void>>;
  // Force-settle deadline (ms) for a streaming request whose client opens it but then neither reads nor
  // disconnects — none of done/error/cancel fire, so settle() would never run and the hold would leak until
  // restart. MUST be > upstreamTimeoutMs so a legit stream always finishes naturally first (the root enforces
  // this). Omitted in tests → defaults to upstreamTimeoutMs + 60s.
  streamSettleDeadlineMs?: number;
  // Injectable timer for the deadline above (so tests fire it deterministically, like shutdown.ts's clock).
  // Returns a canceller. Omitted → setTimeout/clearTimeout (unref'd so a pending deadline never blocks exit).
  scheduleStreamDeadline?: (onDeadline: () => void, ms: number) => () => void;
};

// Distinguishes a rejected/invalid ledger result from an error that happens later in the response path.
// The outer handler may translate the latter into its existing retryable upstream response, but must never
// reinterpret a failed settlement as a different charge.
class LedgerSettlementError extends Error {
  constructor(cause: unknown) {
    super(`ledger settlement failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "LedgerSettlementError";
    this.cause = cause;
  }
}

type StreamTerminalCause = "complete" | "upstream_error" | "upstream_timeout" | "client_cancel" | "deadline" | "shutdown_drain";

function priceMeteredUsage(metered: NonNullable<Metered>, requestModel: string, fastMode: boolean): number {
  if (metered.unbilled === "upfront_refusal") return 0;
  // Use the admitted card for a fast request. A reported standard speed earns the lower rate;
  // missing speed evidence keeps the requested rate. Standard requests never authorize a premium.
  if (fastMode) return priceUsage(requestModel, metered.usage, { fastMode: metered.speed !== "standard" });
  return priceUsage(metered.model, metered.usage, { fallbackModel: requestModel });
}

function priceInputFloor(model: string, inputTokens: number, fastMode: boolean): number {
  return priceUsage(model, { input_tokens: inputTokens }, { fastMode });
}

type StreamSettlementDecision =
  | { outcome: "served"; cost: number; evidence: UsageEvidence }
  | { outcome: "partial"; cost: number; cause: metrics.StreamPartialCause; evidence: UsageEvidence }
  | { outcome: "upstream_partial"; cost: number; cause: metrics.StreamPartialCause; evidence: UsageEvidence }
  | { outcome: "upstream_aborted"; cost: 0 }
  | { outcome: "shutdown_aborted"; cost: 0 }
  | { outcome: "unmetered_complete"; cost: 0 };

// Pure policy table for the terminal state of a 2xx stream. Charge an upstream-failed stream only when the
// scanner has evidence of delivered work: provider-reported incremental usage, or OpenAI's conservative
// input + visible-text estimate. With no such evidence the failure fully refunds. Caller-initiated/forced
// termination remains billable (the upstream already did the work); only a clean completion counts as served.
function decideStreamSettlement(input: {
  cause: StreamTerminalCause;
  metered: Metered;
  upstreamErrored: boolean;
  inputTokens: number;
  requestModel: string;
  fastMode: boolean;
}): StreamSettlementDecision {
  const { cause, metered, upstreamErrored, inputTokens, requestModel, fastMode } = input;
  const upstreamFailed = cause === "upstream_error" || cause === "upstream_timeout" || upstreamErrored;
  if (metered) {
    const cost = priceMeteredUsage(metered, requestModel, fastMode);
    if (upstreamFailed) {
      const partialCause = cause === "upstream_timeout" ? "upstream_timeout" : "upstream_error";
      return { outcome: "upstream_partial", cost, cause: partialCause, evidence: metered.evidence };
    }
    if (cause === "complete") return { outcome: "served", cost, evidence: metered.evidence };
    return { outcome: "partial", cost, cause, evidence: metered.evidence };
  }
  if (upstreamFailed) return { outcome: "upstream_aborted", cost: 0 };
  if (cause === "client_cancel" || cause === "deadline") {
    const cost = priceInputFloor(requestModel, inputTokens, fastMode);
    return { outcome: "partial", cost, cause, evidence: "estimated" };
  }
  if (cause === "shutdown_drain") return { outcome: "shutdown_aborted", cost: 0 };
  return { outcome: "unmetered_complete", cost: 0 };
}

// Proxy trust-domain route dispatch. Returns undefined when the path isn't ours, so the combined test router
// (test/support/handler-combined.ts) can fall through to the payments trust domain routes. createProxyHandler wraps
// this with /healthz + the fail-closed 404.
export function buildProxyRoutes(d: ProxyHandlerDeps): (req: Request, url: URL) => Promise<Response> | undefined {
  const {
    upstreamTimeoutMs: UPSTREAM_TIMEOUT_MS,
    maxMessagesBodyBytes: MAX_MESSAGES_BODY_BYTES,
    balances,
    upstreamFetch,
    inflight = new Set<(reason?: "drain") => Promise<void>>(),
    streamSettleDeadlineMs = UPSTREAM_TIMEOUT_MS + 60_000, // default sits above the upstream timeout
    scheduleStreamDeadline = (onDeadline, ms) => {
      const t = setTimeout(onDeadline, ms);
      t.unref?.(); // a pending deadline must never keep the process alive at shutdown
      return () => clearTimeout(t);
    },
  } = d;
  const { getBalance, openHold, settleHold } = balances;
  const defaultMaxOutput = d.defaultMaxOutputTokens ?? 0; // 0 = require an explicit output cap (strict)
  if (!Number.isSafeInteger(defaultMaxOutput) || defaultMaxOutput < 0) {
    throw new Error("defaultMaxOutputTokens must be zero or a positive safe integer");
  }

  // Active upstream providers, resolved into an exact-path → Provider[] registry (providers/index.ts). Each is
  // registered iff its config was given (d.anthropic / d.openai / d.tinfoil), so a disabled provider's endpoints 404;
  // selectProviders requires at least one. Passed straight through — each provider closes over its own creds.
  const PROVIDERS = selectProviders({ anthropic: d.anthropic, openai: d.openai, tinfoil: d.tinfoil });
  // Every active provider, flattened across paths — the source of both the provider-id set and the served-
  // model catalog below.
  const ACTIVE_PROVIDERS = [...PROVIDERS.values()].flat();
  // Every registered provider id (anthropic / openai / …) — used to tell a `provider/model` namespace prefix
  // from a bare model id (which may itself contain a slash, e.g. an org/model open-weight id).
  const KNOWN_PROVIDER_IDS = new Set<string>(ACTIVE_PROVIDERS.map((p) => p.id));
  // The GET /v1/models catalog: every EXPLICIT pricebook id an ACTIVE provider owns. A claude-* id on an
  // Anthropic-less instance, or an off-card variant, is absent. Request matching also accepts syntactically
  // dated aliases by resolving them to one of these bases; that open-ended space is deliberately not invented
  // in the catalog. Computed once because the pricebook and provider set are both fixed from boot.
  const SERVED_MODELS = pricedModels().filter((m) => ACTIVE_PROVIDERS.some((p) => p.ownsModel(m.id)));
  // Exact-path lookup (Map.get is exact — no prefix readmit of subpaths like /v1/messages/batches); an
  // unknown path or a disabled provider misses → the fail-closed 404 in handle(). A path may carry more than
  // one provider (OpenAI + Tinfoil on /v1/chat/completions); handleMetered resolves the one a request means.
  const providersForPath = (pathname: string): Provider[] | undefined => PROVIDERS.get(pathname);

  // This trust domain's own (non-metered) endpoints — /balance + /v1/models — built over the balance store + the
  // served-model catalog. Each is `(req) => Promise<Response>`; the dispatcher below routes to them. The
  // metered money path (handleMetered) stays here in the handler.
  const endpoints = makeProxyEndpoints({
    servedModels: SERVED_MODELS,
    getBalance,
    readRateLimit: d.readRateLimit,
  });

  // --- Shared money skeleton. Gate (reject before any spend) → size + atomically debit the hold →
  // forward with our injected key → reconcile to the real metered cost (clamped at the hold so a refund
  // is never negative, enforcing the no-overdraft invariant). Provider-agnostic: every per-API-shape
  // difference is read off `provider`. ---
  async function handleMetered(candidates: Provider[], req: Request, url: URL): Promise<Response> {
    // Pre-resolution errors (size / auth / parse) use a representative provider's error envelope: every
    // provider sharing a path speaks the same wire shape. The request-specific provider is resolved
    // from the model below.
    const representative = candidates[0]!;
    // Bound the body before buffering (DoS): the content-length header check rejects bodies that DECLARE
    // an oversized length before the balance check. The bounded read below enforces actual bytes for
    // chunked uploads and understated lengths; Bun's larger runtime cap is only a hard backstop.
    if (Number(req.headers.get("content-length") ?? 0) > MAX_MESSAGES_BODY_BYTES) {
      metrics.recordGate("request");
      return denyApi(representative, 413, "payload_too_large");
    }

    // Resolve customer credentials before buffering the body. Conflicts need no ledger lookup;
    // unknown tokens are rejected before parsing, estimation, reservation or upstream calls.
    const auth = readProxyToken(req);
    if (auth.kind !== "token") {
      metrics.recordGate("auth");
      metrics.recordAuth(auth.kind);
      return auth.kind === "conflict"
        ? denyApi(representative, 400, CONFLICTING_CREDENTIALS.code, CONFLICTING_CREDENTIALS.message)
        : denyApi(representative, 401, NO_API_KEY.code, NO_API_KEY.message);
    }
    const hash = hashToken(auth.token);
    if (await getBalance(hash) === null) { metrics.recordGate("auth"); metrics.recordAuth("unknown"); return denyApi(representative, 401, "invalid_token"); }

    // Buffer and parse — the source of truth for billing. Reject anything we can't price at our flat
    // rates, constraining the request to the standard pricing regime before a cent is spent.
    const raw = await readBoundedText(req, MAX_MESSAGES_BODY_BYTES);
    if (raw === null) {
      metrics.recordGate("request");
      return denyApi(representative, 413, "payload_too_large");
    }
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      metrics.recordGate("request");
      return denyApi(representative, 400, "invalid_json");
    }
    // Streaming: pass SSE bytes through untouched, metering usage off the same stream (below). The
    // up-front hold gates admission either way, so this only affects how the response is reconciled.
    if (Object.hasOwn(body ?? {}, "stream") && typeof body.stream !== "boolean") {
      metrics.recordGate("request");
      return denyApi(representative, 400, "invalid_stream");
    }
    const streaming = body?.stream === true;

    // Resolve which provider on this path serves the request, by model. A model may be namespaced
    // `provider/model` for explicit selection; a bare id resolves to its unique owner among the path's
    // providers (an overlap of the same id needs the prefix, else it's ambiguous). The prefix is stripped
    // before forwarding so the upstream sees its native id.
    const rawModel: string | null = typeof body?.model === "string" ? body.model : null;
    if (!rawModel) { metrics.recordGate("model"); return denyApi(representative, 400, "unsupported_model"); }
    // Resolve which provider on this path serves the request, by model — native id first, then a
    // `provider/model` namespace prefix (see providers/resolveProvider). The error envelope rides the
    // representative (every provider on a path shares the wire shape).
    const resolved = resolveProvider(candidates, rawModel, KNOWN_PROVIDER_IDS);
    if (!resolved.ok) { metrics.recordGate("model"); return denyApi(representative, 400, resolved.error); }
    const provider = resolved.provider;
    const model = resolved.model;
    if (resolved.prefixed) body.model = model;

    // premiumReject runs AFTER resolution by necessity — the gate is provider-specific, so it needs the
    // resolved provider. A request both unsupported-model and premium-violating is rejected as
    // unsupported_model first; both are terminal pre-spend 400s, so the order is immaterial to the caller.
    const rej = provider.premiumReject(body);
    if (rej) {
      metrics.recordPremiumReject(rej.feature);
      return denyApi(provider, rej.status, rej.error, rej.message);
    }
    const hasAnthropicSpeed = provider.id === "anthropic" && Object.hasOwn(body, "speed");
    const fastMode = hasAnthropicSpeed && body.speed === "fast";
    // The request's output cap, or the global default if it omitted one (then injected into the forward
    // below so the bound is real). defaultMaxOutput=0 keeps the strict requirement (max_tokens_required).
    const clientCap = provider.outputCap(body);
    if (clientCap.kind === "invalid") { metrics.recordGate("request"); return denyApi(provider, 400, "invalid_max_tokens"); }
    const maxTokens = clientCap.kind === "valid" ? clientCap.value : (defaultMaxOutput > 0 ? defaultMaxOutput : null);
    if (maxTokens == null) { metrics.recordGate("request"); return denyApi(provider, 400, "max_tokens_required"); }

    // Pre-estimator balance gate: estimateHold may make an unmetered upstream count_tokens call, so reject a
    // broke token here — else a valid-but-broke token could force a free count_tokens round-trip. (An unknown
    // token was already shed before the buffer above; this re-read also catches a token deleted mid-flight,
    // which must read as 401 not 402.) The atomic openHold debit below remains the authoritative gate.
    const preBalance = await getBalance(hash);
    if (preBalance === null) { metrics.recordGate("auth"); metrics.recordAuth("unknown"); return denyApi(provider, 401, "invalid_token"); }
    if (preBalance <= 0) { metrics.recordGate("funds"); return denyApi(provider, 402, INSUFFICIENT_BALANCE.code, INSUFFICIENT_BALANCE.message); }

    // Output alone is a minimum reservation, not an estimate of the final bill. Skip the provider's
    // counting request when even this reservation cannot fit in the ledger or the available balance.
    const outputReservation = priceHoldBound(model, 0, maxTokens, { fastMode });
    if (!Number.isSafeInteger(outputReservation) || outputReservation < 0) {
      metrics.recordGate("request");
      return denyApi(provider, 400, "invalid_max_tokens");
    }
    if (outputReservation > preBalance) {
      metrics.recordGate("funds");
      return denyApi(provider, 402, INSUFFICIENT_BALANCE.code, INSUFFICIENT_BALANCE.message);
    }

    // Hold the maximum this request could cost (upper bound). The atomic openHold debit gates admission AND
    // reserves funds, so concurrent requests can't overdraft; billActual (below) reconciles to actual cost.
    // Forward client anthropic-beta to the FREE count call so it accepts beta-gated body fields instead of
    // 400ing to the byte bound; count-only, so it can't enable premium pricing (the billed relay keeps its
    // strict beta filter). Absent for OpenAI.
    const clientBeta = req.headers.get("anthropic-beta");
    let hold: HoldResult;
    let effectiveRaw = raw;
    try {
      // Rebuild namespaced requests and Anthropic requests with a speed field. The hold and relay
      // must see the same parsed model and speed, even if the original JSON repeated a key.
      if (resolved.prefixed || hasAnthropicSpeed)
        effectiveRaw = JSON.stringify(body);
      hold = await provider.estimateHold({
        model,
        raw: effectiveRaw,
        body,
        maxTokens,
        fastMode,
        countHeaders: clientBeta ? { "anthropic-beta": clientBeta } : undefined,
      });
      if (!isValidHoldResult(hold)) throw new Error("invalid hold estimate");
    } catch {
      log.error("bill", "hold estimation failed before reservation");
      return new Response(apiErrorBody(provider.id, 503, "service_unavailable"), {
        status: 503,
        headers: { "content-type": "application/json", "x-should-retry": "true" },
      });
    }
    const { micros: holdAmount, inputTokens, inputTokensSource } = hold;
    // Admission and settlement deliberately use different quantities. The hold keeps the estimator's sound
    // byte upper bound; every fallback charge uses a count result or bytes/4 estimate. A reservation ceiling
    // is never allowed to cross into usage accounting.
    const billableInputTokens = inputTokensSource === "counted" ? inputTokens : Math.ceil(inputTokens / 4);
    // One hold_id per request: openHold debits the upper bound AND journals it in one transaction, so a crash
    // before settle leaves a durable row that boot recovery refunds in full (db.ts recoverHolds). settleHold
    // closes that row on every exit path below; the journal makes the debit crash-safe, not just in-memory.
    const holdId = crypto.randomUUID();
    if (!await openHold(hash, holdAmount, holdId)) {
      const gone = await getBalance(hash) === null; // token deleted mid-flight → auth; else the balance lost the race → funds
      metrics.recordGate(gone ? "auth" : "funds");
      if (gone) metrics.recordAuth("unknown");
      return gone ? denyApi(provider, 401, "invalid_token") : denyApi(provider, 402, INSUFFICIENT_BALANCE.code, INSUFFICIENT_BALANCE.message);
    }

    // Charge the real cost, refund the rest. CLAMP the charge at the hold so a response pricing ABOVE it
    // (over-reported usage, or a response model resolving to a pricier rate than the request model) can never
    // make the refund negative and overdraft — enforcing the sound-upper-bound invariant in OUR code, not
    // trusting upstream. settleHold closes the journal row and refunds the unused part atomically, and is
    // idempotent (the row delete guards it), so a shutdown-drain settle racing the natural one can't
    // double-refund. Defined before the try so the catch can refund through it too.
    // Cache a definite result so a later response-path error can reuse the same settlement without issuing
    // another ledger operation. A rejected ledger call is tagged separately below: the surrounding upstream
    // catch must surface it, never reinterpret it as a refund with a different payload.
    let completedCharge: number | undefined;
    const billActual = async (actual: number, evidence?: UsageEvidence, refusal?: UpfrontRefusal): Promise<number> => {
      if (actual > holdAmount) {
        log.error("bill", `actual cost ${actual} exceeded hold ${holdAmount} — refund clamped to 0 (no overdraft)`);
        metrics.recordBill("holdExceeded"); // trend behind the per-event ERROR (hold mis-sized if it spikes)
      }
      // Floor at 0 before refunding: a NEGATIVE cost (only reachable from a malformed/negative usage report —
      // never under honest upstreams) must not credit back MORE than was held (balance inflation). With this
      // floor the refund is always within [0, holdAmount].
      const cost = Math.max(0, actual);
      const effectiveDebit = Math.min(cost, holdAmount);
      if (completedCharge !== undefined) {
        if (completedCharge !== effectiveDebit)
          throw new Error(`conflicting settlement charge for hold ${holdId}`);
        return completedCharge;
      }
      try {
        if (!await settleHold(holdId, effectiveDebit))
          throw new Error(`ledger rejected unknown hold during settlement: ${holdId}`);
      } catch (err) {
        throw new LedgerSettlementError(err);
      }
      completedCharge = effectiveDebit;
      if (evidence) metrics.recordBillingEvidence(evidence, effectiveDebit);
      if (provider.id === "anthropic") metrics.recordAnthropicSettlement(effectiveDebit, refusal);
      return effectiveDebit;
    };

    // Past this point the hold is debited — every buffered exit path awaits billActual; the streaming
    // path defers refund to settle() on the response stream's done/error/cancel callback (see below).
    let bufferedReadFailedAfterOk = false;
    let upstreamSignal: AbortSignal | undefined;
    try {
      const headers = buildUpstreamHeaders(provider, req);
      // Give each provider the exact cap used for this hold, including a configured default.
      const sendBody = provider.prepareBody(effectiveRaw, body, streaming, maxTokens);

      metrics.recordRequest(); // a metered request we're forwarding upstream (post-gates); served counts the 2xx below
      upstreamSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
      const upstream = await upstreamFetch(provider.baseUrl + provider.upstreamPath + url.search, {
        method: "POST",
        headers,
        body: sendBody,
        redirect: "manual",
        signal: upstreamSignal,
      });

      // Billing rides THIS response's stream lifecycle — settle() runs on clean end, upstream error, or
      // client disconnect — so it's not a detached task.
      if (streaming) {
        // A non-2xx, even for a stream request, comes back as a buffered JSON error with no SSE body to
        // meter → refund in full, exactly like the buffered non-ok path below.
        if (!upstream.ok || !upstream.body) {
          await billActual(0); // no SSE body to meter → refund in full (and close the journal row)
          return relayOrSanitizeUpstream(provider, upstream, await upstream.text());
        }
        // `served` is NOT counted here — a 2xx SSE envelope is not yet a clean bill. settle() (below) counts the
        // terminal outcome exactly once: completed, billable partial, aborted/refunded, or metering anomaly.
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        const scan = provider.makeScanner({ model, inputTokens: billableInputTokens });
        // Mark caller/timeout termination BEFORE cancelling upstream. reader.cancel() can wake an in-flight
        // read as `done`; the done path consults this marker so that race cannot masquerade as a clean end.
        let requestedCause: "client_cancel" | "deadline" | "shutdown_drain" | null = null;
        // Captured in the stream's start() so the force-settle deadline below can terminate the client's
        // stream even when the client is the one stalling (a backpressured pull won't observe a close itself).
        let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
        let cancelDeadline: (() => void) | undefined; // clears the force-settle timer; assigned after inflight.add
        // One promise latch joins every terminal race. It is installed before the first await, so EOF,
        // cancellation, deadline, and shutdown all observe the SAME settlement. The callback stays in
        // `inflight` until the ledger confirms completion; a rejected attempt clears only the attempt (not
        // the chosen billing decision or registry entry), allowing shutdown to retry without double-counting.
        let settlementDecision: StreamSettlementDecision | undefined;
        let settlementRefusal: UpfrontRefusal | undefined;
        let settlementCause: StreamTerminalCause | undefined;
        let settlementAttempt: Promise<void> | undefined;
        const settle = (reason: StreamTerminalCause | "drain" = "complete"): Promise<void> => {
          if (settlementAttempt) return settlementAttempt;
          const cause = reason === "drain" ? "shutdown_drain" : reason;
          if (!settlementDecision) {
            settlementCause = cause;
            cancelDeadline?.(); // the first terminal cause owns settlement and clears the deadline
            if (reason === "drain") {
              // Billing settlement alone does not stop the fetch body's blocked read. Mark + cancel before
              // the ledger await so a racing pull cannot masquerade as clean completion. Cancellation is
              // transport cleanup; the money promise remains independently tracked and awaited below.
              requestedCause = "shutdown_drain";
              reader.cancel("shutdown_drain").catch(() => {});
              try {
                streamController?.error();
              } catch {
                /* stream already closed/errored — nothing to terminate */
              }
            }
            const upstreamFailed = cause === "upstream_error" || cause === "upstream_timeout" || scan.errored();
            const metered = scan.result(upstreamFailed || cause === "shutdown_drain" ? "evidenced_only" : undefined);
            settlementRefusal = metered?.upfrontRefusal;
            settlementDecision = decideStreamSettlement({
              cause,
              metered,
              upstreamErrored: scan.errored(),
              inputTokens: billableInputTokens,
              requestModel: model,
              fastMode,
            });
          }

          const decision = settlementDecision!;
          const terminalCause = settlementCause!;
          const failureLabel = terminalCause === "upstream_timeout"
            ? `stream timed out after ${UPSTREAM_TIMEOUT_MS / 1000}s`
            : terminalCause === "upstream_error"
              ? "stream transport interrupted"
              : "stream ended with upstream error";
          settlementAttempt = (async () => {
            let charged: number;
            switch (decision.outcome) {
              case "served":
                charged = await billActual(decision.cost, decision.evidence, settlementRefusal);
                metrics.recordServed();
                break;
              case "partial":
                charged = await billActual(decision.cost, decision.evidence, settlementRefusal);
                metrics.recordServedPartial(decision.cause, decision.evidence, charged);
                break;
              case "upstream_partial":
                charged = await billActual(decision.cost, decision.evidence, settlementRefusal);
                log.warn("upstream", `${failureLabel} (provider=${provider.id} path=${provider.upstreamPath}) — billed ${decision.evidence} partial`);
                metrics.recordServedPartial(decision.cause, decision.evidence, charged);
                if (terminalCause === "upstream_timeout") metrics.recordFailure("streamTimeout");
                metrics.recordFailure(
                  decision.evidence === "reported" ? "streamReported" : "streamEstimated",
                  charged,
                );
                break;
              case "shutdown_aborted":
                await billActual(0);
                metrics.recordStreamAborted();
                break;
              case "upstream_aborted":
                await billActual(0);
                log.warn("upstream", `${failureLabel} (provider=${provider.id} path=${provider.upstreamPath}) — no usage evidence, refunded`);
                if (terminalCause === "upstream_timeout") metrics.recordFailure("streamTimeout");
                metrics.recordFailure("streamRefunded");
                metrics.recordStreamAborted();
                break;
              case "unmetered_complete":
                await billActual(0);
                log.error("bill", `streamed ${provider.upstreamPath} without parseable usage — refunded in full`);
                metrics.recordBill("refundedInFull");
                break;
            }
            inflight.delete(settle); // only a definite ledger completion releases the shutdown registry
          })().catch((error) => {
            settlementAttempt = undefined; // same immutable decision may be retried by a later terminal/drain call
            throw error;
          });
          return settlementAttempt;
        };
        // Track this live stream so a SIGTERM can finalize its billing before force-close (proxy.ts shutdown).
        inflight.add(settle);
        metrics.observeStreams(inflight.size); // high-water concurrent live streams

        // Force-settle deadline. settle() above fires only on the stream's done, a read error, or a client
        // cancel — all of which need the client to be READING or to disconnect. A client that opens the
        // stream and then holds the socket open without reading triggers none of them, so the hold would leak
        // (balance debited, never reconciled, provider already paid for what generated) until the process
        // restarts. This timer closes that: stop upstream spend, bill the metered partial (treated as a
        // disconnect → a no-usage-yet stream pays the billable input estimate, never the reservation), and
        // end the client stream. Set strictly ABOVE upstreamTimeoutMs (proxy.ts), so a legit stream always reaches
        // done/error first and this never fires for it; settle() clears it on every natural exit.
        cancelDeadline = scheduleStreamDeadline(() => {
          requestedCause = "deadline"; // set before cancel so a racing done-pull cannot settle as complete
          reader.cancel("stream_settle_deadline").catch(() => {}); // stop generation → stop paying the provider
          // Timers cannot await callbacks, but this is not best-effort: settle() installs the one tracked
          // promise in `inflight`, and shutdown will join/retry it if the ledger attempt rejects.
          settle("deadline").catch((err) => log.error("bill", `deadline settlement failed: ${log.errMsg(err)}`));
          try {
            streamController?.error();
          } catch {
            /* stream already closed/errored — nothing to terminate */
          }
        }, streamSettleDeadlineMs);

        const out = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller; // so the deadline can terminate a stalled (non-reading) stream
          },
          // pull runs only when the client wants more, so backpressure to the client is preserved.
          async pull(controller) {
            let chunk: { done: boolean; value?: Uint8Array };
            try {
              chunk = await reader.read();
            } catch (err) {
              // reader.cancel() may reject a pending read; when we initiated that cancel, preserve its already-
              // marked client/deadline cause. With no local termination pending, this is a genuine transport error.
              const upstreamCause = requestedCause ?? (
                isTimeoutError(err) || isTimeoutError(upstreamSignal?.reason) ? "upstream_timeout" : "upstream_error"
              );
              await settle(upstreamCause);
              // The raw DOMException is an upstream implementation detail; passing it into Bun's HTTP response
              // renderer produces a huge inherited-constants dump in journald. Settlement logs the stable cause.
              controller.error();
              return;
            }
            if (chunk.done) {
              try {
                await settle(requestedCause ?? "complete");
                controller.close(); // downstream completion means the charge is already definite
              } catch (err) {
                controller.error(err);
              }
              return;
            }
            scan.feed(decoder.decode(chunk.value!, { stream: true }));
            controller.enqueue(chunk.value!);
          },
          async cancel(reason) {
            // Mark FIRST so a racing done-pull woken by reader.cancel() bills a partial, never a clean serve.
            requestedCause = "client_cancel";
            await reader.cancel(reason).catch(() => {});
            await settle("client_cancel");
          },
        });

        return new Response(out, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: scrubRespHeaders(upstream),
        });
      }

      let text: string;
      try {
        text = await upstream.text();
      } catch (err) {
        // Headers committed a 2xx, so the provider accepted and began the request. The caller receives no
        // partial buffered body, but charging a conservative input-only floor avoids making nullsink absorb
        // all accepted prompt work. A non-2xx read failure remains fully refunded.
        bufferedReadFailedAfterOk = upstream.ok;
        throw err;
      }

      // Reconcile. A 2xx with parseable usage is billed unless the provider establishes it is unbilled;
      // either way refund hold − actual. A 2xx without usage
      // refunds in full and relays as-is. A non-OK upstream refunds in full, then relayOrSanitizeUpstream
      // decides whether to relay it (user-fixable) or synthesize a safe error; see its note.
      if (upstream.ok) {
        const metered = provider.extractUsage(text);
        if (metered) {
          await billActual(priceMeteredUsage(metered, model, fastMode), metered.evidence, metered.upfrontRefusal);
          metrics.recordServed(); // a 2xx we metered actual usage on — billed clean (the success outcome)
        } else {
          await billActual(0);
          log.error("bill", `2xx ${provider.upstreamPath} without parseable usage — refunded in full`);
          metrics.recordBill("refundedInFull"); // 2xx but metered NOTHING — the served-but-unbilled leak (NOT served)
        }
        return new Response(text, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: scrubRespHeaders(upstream),
        });
      }

      await billActual(0); // non-OK: nothing billable happened, refund in full
      return relayOrSanitizeUpstream(provider, upstream, text);
    } catch (err) {
      // This catch also surrounds awaited ledger calls. If one failed, preserve that settlement's immutable
      // payload and surface the failure; never route it through an upstream-error refund using a new payload.
      if (err instanceof LedgerSettlementError) throw err;
      // Snapshot the transport cause before awaiting settlement: a slow ledger must not let the independent
      // wall-clock signal expire later and relabel an earlier connection/read failure as a timeout.
      const timedOut = isTimeoutError(err) || isTimeoutError(upstreamSignal?.reason);
      let charged: number;
      if (bufferedReadFailedAfterOk) {
        const inputFloor = priceInputFloor(model, billableInputTokens, fastMode);
        charged = await billActual(inputFloor, "estimated");
        metrics.recordFailure("bufferedInputFloor", charged);
      } else {
        charged = await billActual(0); // no accepted buffered work to substantiate — refund in full
      }
      metrics.recordUpstream(timedOut ? "timeout" : "unreachable"); // transport-failure trend (distinct from a returned non-2xx)
      // Client-visible and either refunded or input-floor billed → WARN, not ERROR.
      log.warn(
        "upstream",
        bufferedReadFailedAfterOk
          ? `response body interrupted after 2xx — billed input floor: ${log.errMsg(err)}`
          : timedOut ? "request timed out" : `unreachable: ${log.errMsg(err)}`,
      );
      // Transient (network timeout / connection failure) → genuinely retryable, so native envelope +
      // x-should-retry:true; the opaque code never names the upstream.
      const status = timedOut ? 504 : 502;
      const code = timedOut ? "upstream_timeout" : "upstream_unreachable";
      return new Response(apiErrorBody(provider.id, status, code), {
        status,
        headers: {
          "content-type": "application/json",
          "x-should-retry": "true",
          // Only this local JSON error reports a confirmed debit. Unknown settlement never reaches here;
          // already-started SSE streams settle separately and cannot report their final outcome in headers.
          [INFERENCE_BILLING_OUTCOME_HEADER]: charged === 0 ? "not_charged" : "charged",
        },
      });
    }
  }

  // Dispatch only the PROXY TRUST DOMAIN paths. undefined = "not mine" (the combined router then tries the
  // payments trust domain routes; createProxyHandler turns it into the fail-closed 404).
  return function proxyRoutes(req: Request, url: URL): Promise<Response> | undefined {
    // This trust domain's free read: a token holder checks their own balance.
    if (req.method === "GET" && url.pathname === "/balance") return endpoints.balance(req).then(noStore);
    // The one /v1 path that's a free read, not a metered forward: the served-model catalog. Matched here (a
    // GET) before the POST-only metered routing below, so it never reaches handleMetered.
    if (req.method === "GET" && url.pathname === "/v1/models") return endpoints.models(req);
    if (req.method === "POST" && url.pathname === "/sealed/v1/chat/completions") return d.sealedChat?.(req);
    if (req.method === "GET" && (url.pathname === "/sealed-gateway/catalog" ||
        url.pathname === "/sealed-gateway/replica-attestation" ||
        url.pathname === "/sealed-gateway/.well-known/tinfoil-attestation")) return d.sealedGateway?.metadata(req);
    if (req.method === "POST" && url.pathname === "/sealed-gateway/v1/chat/completions") return d.sealedGateway?.chat(req);

    // Metered endpoints: route by EXACT path to the provider that owns that API shape (Anthropic Messages
    // today; OpenAI added behind the same seam). Only these paths spend upstream — the up-front hold makes
    // each yield no free usage. Anything unmatched (other methods, batches/files, any endpoint Anthropic or
    // OpenAI add later) falls through to the fail-closed 404; a prefix match would readmit subpaths.
    const candidates = req.method === "POST" ? providersForPath(url.pathname) : undefined;
    if (candidates) return handleMetered(candidates, req, url);

    return undefined;
  };
}

// The proxy service's HTTP handler: proxy trust domain routes + /healthz, fail-closed 404 on anything else.
// proxy.ts wires this to Bun.serve.
export function createProxyHandler(d: ProxyHandlerDeps): (req: Request) => Promise<Response> {
  const routes = buildProxyRoutes(d);
  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Local-only liveness check; never forwarded upstream. Unauthenticated.
    if (url.pathname === "/healthz") return new Response(`ok ${BUILD_VERSION}`);
    return (await routes(req, url)) ?? deny(404, "unsupported_endpoint");
  };
}
