import { timingSafeEqual } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { denyApi } from "./http/errors";
import { readProxyToken } from "./http/proxy-token";
import { hashToken } from "./ledger/hash";
import type { MeteringLedgerPort } from "./ledger/port";
import * as log from "./log";
import * as metrics from "./metrics";
import { SEALED_MODEL, SEALED_MAX_OUTPUT, sealedCharge, sealedHoldMicros } from "./sealed-pricing";

const ROUTER = "https://inference.tinfoil.sh";
const CHAT = new URL("/v1/chat/completions", ROUTER);
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
const provider = { id: "tinfoil" };

type SealedChatConfig = {
  operatorKeyHash: string;
  apiKey: string;
  maxBodyBytes: number;
  timeoutMs: number;
  balances: MeteringLedgerPort;
  inflight: Set<(reason?: "drain") => Promise<void>>;
};
type OpenRequest = (url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest;
type TerminalCause = Exclude<metrics.SealedRefundReason, "invalid_report">;
type Decision = { debit: number; reported: boolean; refund?: metrics.SealedRefundReason };

// Inspect individual HTTP fields. Joining repeated reports could turn conflicting evidence into one charge.
function usageFields(fields: string[] = []): string[] {
  const values: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i]?.toLowerCase() === "x-tinfoil-usage-metrics") values.push(fields[i + 1]!);
  }
  return values;
}

function priceReport(fields: string[], status: number, hold: number, pause: () => void): Decision {
  const report = sealedCharge(fields, status);
  if (!report) {
    pause();
    return { debit: 0, reported: false, refund: "invalid_report" };
  }
  if (report.exceedsLimits || report.micros > hold) pause();
  return { debit: Math.min(hold, report.micros), reported: true };
}

// Verify the upload fits before sending any bytes upstream. Text decoding would corrupt EHBP frames.
async function readSealedBody(req: Request, limit: number): Promise<Buffer | null> {
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

// EHBP prefixes each ciphertext chunk with a 4-byte length. Empty writes are allowed.
// This catches accidental plaintext or truncated uploads. The enclave authenticates the ciphertext.
function hasChatFrames(body: Buffer): boolean {
  let hasCiphertext = false;
  for (let offset = 0; offset < body.length;) {
    if (body.length - offset < 4) return false;
    const length = body.readUInt32BE(offset);
    offset += 4;
    if (length > body.length - offset || (length > 0 && length < 16)) return false;
    if (length > 0) hasCiphertext = true;
    offset += length;
  }
  return hasCiphertext;
}

// The operator's own prepaid key is the only admitted caller until the provider enforces a whole-call ceiling.
export function makeSealedChat(config: SealedChatConfig, openRequest: OpenRequest = httpsRequest) {
  if (!HEX_32_BYTES.test(config.operatorKeyHash) || !config.apiKey) {
    throw new Error("Sealed chat requires TINFOIL_API_KEY and a lowercase SHA-256 TINFOIL_SEALED_OPERATOR_KEY_HASH");
  }
  const approvedHash = Buffer.from(config.operatorKeyHash, "hex");
  let paused = false;
  function pause() {
    if (!paused) log.warn("bill", "sealed pilot paused: provider usage outside qualified billing policy");
    paused = true;
  }
  return async (req: Request): Promise<Response> => {
    const auth = readProxyToken(req);
    if (auth.kind === "conflict") return denyApi(provider, 401, "conflicting_credentials");
    if (auth.kind !== "token" || !timingSafeEqual(approvedHash, Buffer.from(hashToken(auth.token), "hex"))) {
      return denyApi(provider, 401, "invalid_token");
    }
    if (paused) return denyApi(provider, 503, "sealed_pilot_unavailable");
    const key = req.headers.get("ehbp-encapsulated-key") ?? "";
    if (!HEX_32_BYTES.test(key) || req.headers.get("x-tinfoil-enclave-url") !== ROUTER ||
        (req.headers.get("content-encoding") ?? "identity") !== "identity") {
      return denyApi(provider, 400, "invalid_sealed_request");
    }
    if (Number(req.headers.get("content-length")) > config.maxBodyBytes) {
      return denyApi(provider, 413, "payload_too_large");
    }

    let body: Buffer | null;
    try {
      body = await readSealedBody(req, config.maxBodyBytes);
    } catch {
      return denyApi(provider, 400, "invalid_sealed_request");
    }
    if (body === null) return denyApi(provider, 413, "payload_too_large");
    if (req.signal.aborted || !hasChatFrames(body)) return denyApi(provider, 400, "invalid_sealed_request");

    let amount: number;
    try {
      amount = sealedHoldMicros();
    } catch {
      return denyApi(provider, 503, "sealed_pilot_unavailable");
    }
    if (paused) return denyApi(provider, 503, "sealed_pilot_unavailable");
    const id = crypto.randomUUID();
    if (!await config.balances.openHold(config.operatorKeyHash, amount, id)) {
      return await config.balances.getBalance(config.operatorKeyHash) === null
        ? denyApi(provider, 401, "invalid_token")
        : denyApi(provider, 402, "insufficient_balance", "Add credit to cover the sealed pilot hold.");
    }
    return forwardHeldChat(req, body, key, config, openRequest, { id, amount, paused, pause });
  };
}

async function forwardHeldChat(req: Request, body: Buffer, key: string, config: SealedChatConfig,
  openRequest: OpenRequest, hold: { id: string; amount: number; paused: boolean; pause: () => void }): Promise<Response> {
  const stop = new AbortController();
  let upstream: IncomingMessage | undefined;
  let headerDecision: Decision | undefined;
  let dispatched = false;
  let decision: Decision | undefined;
  let attempt: Promise<void> | undefined;
  let failed = false;
  let timer: ReturnType<typeof setTimeout>;

  // Freeze the decision before any await. EOF, disconnect and shutdown can all race the ledger reply.
  // A later drain retries an uncertain mutation with exactly the same hold ID and debit.
  function finish(cause: TerminalCause, retry = false): Promise<void> {
    if (!decision) {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onCancel);
      const trailers = upstream?.complete ? usageFields(upstream.rawTrailers) : [];
      if (trailers.length && upstream) {
        decision = priceReport([...usageFields(upstream.rawHeaders), ...trailers], upstream.statusCode ?? 502, hold.amount, hold.pause);
      } else {
        // Model rejections are free. Only dispatched calls with uncertain usage count as unknown-cost refunds.
        const uncertain = dispatched && (upstream?.statusCode ?? 0) < 300;
        decision = headerDecision ?? { debit: 0, reported: false, refund: uncertain ? cause : undefined };
      }
    }
    if (!attempt || (retry && failed)) {
      const { debit, reported, refund } = decision;
      failed = false;
      attempt = (async () => {
        if (!await config.balances.settleHold(hold.id, debit)) throw new Error("sealed hold settlement unconfirmed");
        if (reported) metrics.recordBillingEvidence("reported", debit);
        if (refund) metrics.recordSealedRefund(refund);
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
  const drain = () => cancel("shutdown", true);
  const onCancel = () => { void cancel("client_cancel").catch(() => {}); };
  config.inflight.add(drain);
  timer = setTimeout(() => { void cancel("timeout").catch(() => {}); }, config.timeoutMs);
  req.signal.addEventListener("abort", onCancel, { once: true });
  if (req.signal.aborted || hold.paused) {
    await cancel("client_cancel");
    return denyApi(provider, 503, "sealed_pilot_unavailable");
  }

  let response: IncomingMessage;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = openRequest(CHAT, {
        method: "POST", signal: stop.signal,
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
          "content-length": body.length,
          "accept-encoding": "identity",
          "ehbp-encapsulated-key": key,
          "x-tinfoil-model": SEALED_MODEL,
          "x-tinfoil-max-output-tokens": String(SEALED_MAX_OUTPUT),
          "x-tinfoil-completion-count": "1",
          "x-tinfoil-request-usage-metrics": "true",
        },
      }, res => {
        upstream = res;
        const headers = usageFields(res.rawHeaders);
        if (headers.length) headerDecision = priceReport(headers, res.statusCode ?? 502, hold.amount, hold.pause);
        resolve(res);
      });
      outgoing.once("error", reject);
      outgoing.once("close", () => { if (!upstream) reject(new Error("upstream closed before headers")); });
      dispatched = true;
      outgoing.end(body);
    });
  } catch {
    await finish("upstream_error");
    return denyApi(provider, decision?.refund === "timeout" ? 504 : 502, "sealed_upstream_unavailable");
  }

  const status = response.statusCode ?? 502;
  const nonce = response.headers["ehbp-response-nonce"];
  if (status < 200 || status > 599 || (status >= 300 && status < 400) || status === 204 || status === 205 ||
      typeof nonce !== "string" || !HEX_32_BYTES.test(nonce) ||
      (response.headers["content-encoding"] ?? "identity") !== "identity") {
    await cancel("upstream_error");
    return denyApi(provider, 502, "invalid_sealed_response");
  }
  const complete = () => finish(response.complete ? "missing_report" : "upstream_error");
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
  const streaming = response.headers["content-type"]?.split(";")[0]?.trim() === "text/event-stream";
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
