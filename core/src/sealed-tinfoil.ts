import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { readBoundedBytes } from "./http/body";
import { denyApi } from "./http/errors";
import type { GatewayLedgerPort, MeteringLedgerPort } from "./ledger/port";
import type { GatewayDisposition } from "./ledger/wire";
import * as log from "./log";
import * as metrics from "./metrics";
import { GATEWAY_ORIGIN, makeSealedOperatorAuth, type makeSealedGateway } from "./sealed-gateway";
import { SEALED_MODEL, SEALED_MAX_OUTPUT, sealedCharge, sealedHoldMicros } from "./sealed-pricing";

const ROUTER = "https://inference.tinfoil.sh";
const CHAT = new URL("/v1/chat/completions", ROUTER);
const GATEWAY_CHAT = new URL("/v1/chat/completions", GATEWAY_ORIGIN);
const MAX_REROUTE_BODY_BYTES = 64 * 1024;
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
// EHBP v0.8 §§3.2, 4.1. Only the request encapsulation varies by KEM
// (X25519 or MLKEM768-X25519). The nonce and cache prefix stay 32 bytes.
const EHBP_ENCAPSULATED_KEY = /^(?:[0-9a-f]{64}|[0-9a-f]{2240})$/;
const provider = { id: "tinfoil" };

type SealedChatConfig = {
  operatorKeyHash: string;
  apiKey: string;
  maxBodyBytes: number;
  timeoutMs: number;
  inflight: Set<(reason?: "drain") => Promise<void>>;
  shutdownSignal?: AbortSignal;
} & (
  | { route?: "router"; balances: MeteringLedgerPort; isReplica?: never }
  | ({ route: "gateway"; balances: GatewayLedgerPort } & Pick<ReturnType<typeof makeSealedGateway>, "isReplica" | "prepareReroute">)
);
type OpenRequest = (url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest;
type TerminalCause = Exclude<metrics.SealedRefundReason, "invalid_report">;
type ChatHold = { id: string; amount: number; maxOutput: number; unavailable: () => boolean; pause: () => void };
type Decision = { debit: number; disposition: GatewayDisposition; duplicateTrailer?: boolean; refund?: metrics.SealedRefundReason; diagnostic?: string };

// Inspect individual HTTP fields. Joining repeated reports could turn conflicting evidence into one charge.
function usageFields(fields: string[] = []): string[] {
  const values: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i]?.toLowerCase() === "x-tinfoil-usage-metrics") values.push(fields[i + 1]!);
  }
  return values;
}

function responseNonce(res: IncomingMessage): string | undefined {
  const status = res.statusCode ?? 0;
  if (status < 200 || status > 599 || (status >= 300 && status < 400) || status === 204 || status === 205) return;
  const nonce = res.headers["ehbp-response-nonce"];
  if (typeof nonce === "string" && HEX_32_BYTES.test(nonce) && (res.headers["content-encoding"] ?? "identity") === "identity") {
    return nonce;
  }
}

function mediaType(res: IncomingMessage): string | undefined {
  return res.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
}

function priceReport(headers: string[], trailers: string[], res: IncomingMessage, route: SealedChatConfig["route"],
  hold: ChatHold): Decision {
  // A completed Tinfoil stream can repeat one receipt in two HTTP trailer fields.
  const duplicateTrailer = headers.length === 0 && trailers.length === 2 &&
    trailers[0] === trailers[1] && trailers[0].trim().length > 0;
  // The sidecar meters buffered JSON in a header and streams in the final trailer.
  // Enable that format only for an encrypted response from the fixed gateway.
  const expectedType = trailers.length ? "text/event-stream" : "application/json";
  const gateway = route === "gateway" ? {
    maxOutput: hold.maxOutput,
    duplicateTrailer,
    allowCounts: responseNonce(res) !== undefined && mediaType(res) === expectedType,
  } : undefined;
  const values = duplicateTrailer ? [trailers[0]] : [...headers, ...trailers];
  const report = sealedCharge(values, res.statusCode ?? 502, gateway);
  if ("reason" in report) {
    hold.pause();
    const field = "field" in report ? ` field=${report.field}` : "";
    const shape = "shape" in report ? ` shape=${report.shape}` : "";
    const diagnostic = `reason=${report.reason}${field}${shape} headers=${headers.length} trailers=${trailers.length}` +
      ` empty_headers=${headers.filter(value => !value.trim()).length} empty_trailers=${trailers.filter(value => !value.trim()).length}`;
    return { debit: 0, disposition: "fault", refund: "invalid_report", diagnostic };
  }
  if (report.exceedsLimits || report.micros > hold.amount) {
    hold.pause();
    if (gateway) return { debit: 0, disposition: "fault", refund: "invalid_report", diagnostic: "reason=outside_limits" };
  }
  return { debit: Math.min(hold.amount, report.micros), disposition: "reported", duplicateTrailer };
}

// EHBP prefixes each ciphertext chunk with a 4-byte length. Empty writes are allowed,
// but at least one frame must contain a payload beyond the AES-GCM tag (§5.2).
// This catches accidental plaintext or truncated uploads. The enclave authenticates the ciphertext.
function hasChatFrames(body: Buffer): boolean {
  const tagBytes = 16;
  let hasPayload = false;
  for (let offset = 0; offset < body.length;) {
    if (body.length - offset < 4) return false;
    const length = body.readUInt32BE(offset);
    offset += 4;
    if (length > body.length - offset || (length > 0 && length < tagBytes)) return false;
    if (length > tagBytes) hasPayload = true;
    offset += length;
  }
  return hasPayload;
}

// The operator's own prepaid key is the only admitted caller until the provider enforces a whole-call ceiling.
export function makeSealedChat(config: SealedChatConfig, openRequest: OpenRequest = httpsRequest) {
  if (!config.apiKey) throw new Error("Sealed chat requires TINFOIL_API_KEY");
  const authorize = makeSealedOperatorAuth(config.operatorKeyHash);
  let paused = false;
  const unavailable = () => paused || config.shutdownSignal?.aborted === true;
  function pause() {
    if (!paused) log.warn("bill", "sealed pilot paused: provider usage outside qualified billing policy");
    paused = true;
  }
  return async (req: Request): Promise<Response> => {
    const denied = authorize(req);
    if (denied) return denied;
    if (unavailable()) return denyApi(provider, 503, "sealed_pilot_unavailable");
    const key = req.headers.get("ehbp-encapsulated-key") ?? "";
    if (!EHBP_ENCAPSULATED_KEY.test(key) || (req.headers.get("content-encoding") ?? "identity") !== "identity") {
      return denyApi(provider, 400, "invalid_sealed_request");
    }
    if (Number(req.headers.get("content-length")) > config.maxBodyBytes) {
      return denyApi(provider, 413, "payload_too_large");
    }
    const routing: Record<string, string> = {};
    let maxOutput = SEALED_MAX_OUTPUT;
    const enclave = req.headers.get("x-tinfoil-enclave-url");
    if (config.route === "gateway") {
      // Tinfoil replaces the encrypted body's limit with our header. Require an explicit
      // choice on every POST so a missing or stripped control never increases the limit.
      const raw = req.headers.get("x-nullsink-max-output-tokens") ?? "";
      if (!/^[1-9][0-9]{0,3}$/.test(raw) || Number(raw) > SEALED_MAX_OUTPUT ||
          req.headers.has("x-tinfoil-max-output-tokens") || req.headers.has("x-tinfoil-completion-count") ||
          req.headers.has("x-tinfoil-request-usage-metrics") || req.headers.has("x-tinfoil-usage-metrics")) {
        return denyApi(provider, 400, "invalid_sealed_request");
      }
      maxOutput = Number(raw);
      const replica = req.headers.get("x-tinfoil-seal");
      const prefix = req.headers.get("x-tinfoil-cache-prefix");
      if (!replica || enclave !== `https://${replica}` || req.headers.get("x-tinfoil-model") !== SEALED_MODEL ||
          (prefix !== null && !HEX_32_BYTES.test(prefix))) return denyApi(provider, 400, "invalid_sealed_request");
      routing["x-tinfoil-seal"] = replica;
      routing["x-tinfoil-enclave-url"] = enclave;
      if (prefix !== null) routing["x-tinfoil-cache-prefix"] = prefix;
    } else if (enclave !== ROUTER) {
      return denyApi(provider, 400, "invalid_sealed_request");
    }

    let body: Buffer | null;
    try {
      body = await readBoundedBytes(req, config.maxBodyBytes);
    } catch {
      return denyApi(provider, 400, "invalid_sealed_request");
    }
    if (body === null) return denyApi(provider, 413, "payload_too_large");
    if (req.signal.aborted || !hasChatFrames(body)) return denyApi(provider, 400, "invalid_sealed_request");

    // Check membership after the upload so a slow sender cannot outlive a label.
    if (config.route === "gateway") {
      try {
        if (!await config.isReplica(routing["x-tinfoil-seal"]) || req.signal.aborted) {
          return denyApi(provider, 400, "invalid_sealed_request");
        }
      } catch {
        return denyApi(provider, 503, "sealed_pilot_unavailable");
      }
    }
    let amount: number;
    try {
      // The visible limit never reduces the full-model reservation.
      amount = sealedHoldMicros();
    } catch {
      return denyApi(provider, 503, "sealed_pilot_unavailable");
    }
    if (unavailable()) return denyApi(provider, 503, "sealed_pilot_unavailable");
    return reserveAndForwardChat(req, body, key, routing, config, openRequest, { id: crypto.randomUUID(), amount, maxOutput, unavailable, pause });
  };
}

async function reserveAndForwardChat(req: Request, body: Buffer, key: string, routing: Record<string, string>, config: SealedChatConfig,
  openRequest: OpenRequest, hold: ChatHold): Promise<Response> {
  const stop = new AbortController();
  let upstream: IncomingMessage | undefined;
  let headerDecision: Decision | undefined;
  let dispatched = false;
  let decision: Decision | undefined;
  let attempt: Promise<void> | undefined;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reservation = config.route === "gateway"
    ? config.balances.openGatewayHold(config.operatorKeyHash, hold.amount, hold.id)
    : config.balances.openHold(config.operatorKeyHash, hold.amount, hold.id);
  let opened: boolean | "blocked" = false;

  // Freeze the decision before any await. EOF, disconnect and shutdown can all race the ledger reply.
  // A later drain retries an uncertain mutation with exactly the same hold ID and debit.
  function finish(cause: TerminalCause, retry = false): Promise<void> {
    if (!decision) {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onCancel);
      const trailers = upstream?.complete ? usageFields(upstream.rawTrailers) : [];
      if (trailers.length && upstream) {
        decision = priceReport(usageFields(upstream.rawHeaders), trailers, upstream, config.route, hold);
      } else {
        // Router rejections are free. The gateway's billing on error and reroute is unqualified.
        const uncertain = dispatched && (config.route === "gateway" || (upstream?.statusCode ?? 0) < 300);
        // Cancellation can run between the parser completing a reply and the awaiting handler resuming.
        // Use the parser's current state even if the downstream reader never pulled EOF.
        const completeSuccess = upstream?.complete && (upstream.statusCode ?? 0) < 300 && responseNonce(upstream);
        const reason = completeSuccess ? "missing_report" : cause;
        decision = headerDecision ?? {
          debit: 0, refund: uncertain ? reason : undefined,
          disposition: !dispatched ? "unsent" : reason === "missing_report" ? "fault" : "unresolved",
        };
        if (decision.refund === "missing_report") hold.pause();
      }
    }
    if (!attempt || (retry && failed)) {
      const { debit, disposition, duplicateTrailer, refund, diagnostic } = decision;
      failed = false;
      attempt = (async () => {
        const settled = config.route === "gateway"
          ? await config.balances.settleGatewayHold(hold.id, debit, disposition)
          : await config.balances.settleHold(hold.id, debit);
        if (!settled) throw new Error("sealed hold settlement unconfirmed");
        if (disposition === "reported") metrics.recordSealedReported(debit);
        if (duplicateTrailer) metrics.recordSealedDuplicateTrailerPair();
        if (refund) metrics.recordSealedRefund(refund);
        if (diagnostic) log.warn("bill", `sealed usage rejected ${diagnostic}`);
        config.inflight.delete(drain);
      })().catch(error => {
        failed = true;
        log.error("bill", "sealed hold settlement unconfirmed");
        throw error;
      });
    }
    return attempt;
  }
  function cancel(cause: TerminalCause, retry = false) {
    const settled = finish(cause, retry);
    stop.abort();
    upstream?.destroy();
    return settled;
  }
  // Include a pending reservation in the drain snapshot. Once confirmed it can be refunded by the same
  // idempotent settlement path as a call that has already reached the provider.
  const drain = async () => {
    if (opened === true || await reservation === true) await cancel("shutdown", true);
  };
  const onCancel = () => { void cancel("client_cancel").catch(() => {}); };
  config.inflight.add(drain);
  try {
    opened = await reservation;
  } finally {
    if (opened !== true) config.inflight.delete(drain);
  }
  if (opened === "blocked") return denyApi(provider, 503, "sealed_pilot_unavailable");
  if (!opened) {
    return await config.balances.getBalance(config.operatorKeyHash) === null
      ? denyApi(provider, 401, "invalid_token")
      : denyApi(provider, 402, "insufficient_balance", "Add credit to cover the sealed pilot hold.");
  }
  if (hold.unavailable() || req.signal.aborted) {
    await cancel(config.shutdownSignal?.aborted ? "shutdown" : "client_cancel");
    return denyApi(provider, 503, "sealed_pilot_unavailable");
  }
  timer = setTimeout(() => { void cancel("timeout").catch(() => {}); }, config.timeoutMs);
  req.signal.addEventListener("abort", onCancel, { once: true });

  let response: IncomingMessage;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = openRequest(config.route === "gateway" ? GATEWAY_CHAT : CHAT, {
        method: "POST", signal: stop.signal,
        headers: {
          ...routing,
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
          "content-length": body.length,
          "accept-encoding": "identity",
          "ehbp-encapsulated-key": key,
          "x-tinfoil-model": SEALED_MODEL,
          "x-tinfoil-max-output-tokens": String(hold.maxOutput),
          "x-tinfoil-completion-count": "1",
          "x-tinfoil-request-usage-metrics": "true",
        },
      }, res => {
        upstream = res;
        const headers = usageFields(res.rawHeaders);
        if (headers.length) headerDecision = priceReport(headers, [], res, config.route, hold);
        resolve(res);
      });
      outgoing.once("error", reject);
      outgoing.once("close", () => { if (!upstream) reject(new Error("upstream closed before headers")); });
      dispatched = true;
      metrics.recordSealedDispatch();
      outgoing.end(body);
    });
  } catch {
    await finish("upstream_error");
    return denyApi(provider, decision?.refund === "timeout" ? 504 : 502, "sealed_upstream_unavailable");
  }

  const status = response.statusCode ?? 502;
  if (config.route === "gateway" && status === 412) {
    // EHBP passes a nonce-less 412 to the SDK; only the new replica name is needed.
    // Drain the bounded control response for billing trailers before permitting a fresh funded POST.
    const next = response.headers["x-tinfoil-seal"];
    let publish: (() => void) | undefined;
    try {
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > MAX_REROUTE_BODY_BYTES) break;
      }
      if (size <= MAX_REROUTE_BODY_BYTES && response.complete && !stop.signal.aborted &&
          response.headers["ehbp-response-nonce"] === undefined && typeof next === "string") {
        const project = response.headers["x-tinfoil-project"];
        if (!Array.isArray(project)) publish = await config.prepareReroute(routing["x-tinfoil-seal"], next, project);
      }
    } catch {
      // An interrupted response or unavailable catalog cannot authorize a reroute.
    }
    if (!publish || typeof next !== "string") {
      await cancel("upstream_error");
      return denyApi(provider, 502, "invalid_sealed_response");
    }
    await finish("gateway_reroute");
    if (stop.signal.aborted || req.signal.aborted || hold.unavailable()) return denyApi(provider, 503, "sealed_pilot_unavailable");
    publish();
    return new Response(null, { status, headers: { "x-tinfoil-seal": next, "cache-control": "no-store", "x-should-retry": "false" } });
  }
  const nonce = responseNonce(response);
  if (!nonce) {
    await cancel("upstream_error");
    return denyApi(provider, 502, "invalid_sealed_response");
  }
  const complete = () => finish("upstream_error");
  response.once("close", () => { void complete().catch(() => {}); });
  const chunks = response[Symbol.asyncIterator]();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await chunks.next();
        if (!chunk.done) {
          controller.enqueue(chunk.value);
          return;
        }
        await complete();
        controller.close();
      } catch {
        try { await finish("upstream_error"); } finally { controller.error(); }
      }
    },
    cancel: () => cancel("client_cancel"),
  });
  const streaming = mediaType(response) === "text/event-stream";
  return new Response(stream, {
    status,
    headers: {
      "ehbp-response-nonce": nonce,
      "content-type": streaming ? "text/event-stream" : "application/json",
      "cache-control": "no-store",
      "x-should-retry": "false",
      "x-content-type-options": "nosniff",
    },
  });
}
