import { timingSafeEqual } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { denyApi } from "./http/errors";
import { readProxyToken } from "./http/proxy-token";
import { hashToken } from "./ledger/hash";

const ROUTER = "https://inference.tinfoil.sh";
const CHAT = new URL("/v1/chat/completions", ROUTER);
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
const provider = { id: "tinfoil" };

type SealedChatConfig = { operatorKeyHash: string; apiKey: string; maxBodyBytes: number; timeoutMs: number };
type OpenRequest = (url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest;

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

// Phase 1 is a supervised, operator-sponsored transport. It has no customer balance or billing side effects.
export function makeSealedChat(config: SealedChatConfig, openRequest: OpenRequest = httpsRequest) {
  if (!HEX_32_BYTES.test(config.operatorKeyHash) || !config.apiKey) {
    throw new Error("Sealed chat requires TINFOIL_API_KEY and a lowercase SHA-256 TINFOIL_SEALED_OPERATOR_KEY_HASH");
  }
  const approvedHash = Buffer.from(config.operatorKeyHash, "hex");
  return async (req: Request): Promise<Response> => {
    const auth = readProxyToken(req);
    if (auth.kind === "conflict") return denyApi(provider, 401, "conflicting_credentials");
    if (auth.kind !== "token" || !timingSafeEqual(approvedHash, Buffer.from(hashToken(auth.token), "hex"))) {
      return denyApi(provider, 401, "invalid_token");
    }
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

    const timeout = AbortSignal.timeout(config.timeoutMs);
    try {
      // node:https streams raw bytes and exposes HTTP trailers at EOF for subsequent metering.
      // Construct both sets of headers here. Never send nullsink credentials to the router.
      const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = openRequest(CHAT, {
          method: "POST",
          signal: AbortSignal.any([req.signal, timeout]),
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
            "content-length": body.length,
            "accept-encoding": "identity",
            "ehbp-encapsulated-key": key,
            "x-tinfoil-model": "gpt-oss-120b",
            "x-tinfoil-max-output-tokens": "1024",
            "x-tinfoil-completion-count": "1",
          },
        }, resolve);
        outgoing.once("error", reject);
        outgoing.end(body);
      });
      const status = upstream.statusCode ?? 502;
      const nonce = upstream.headers["ehbp-response-nonce"];
      if ((status >= 300 && status < 400) || status === 204 || status === 205 ||
          typeof nonce !== "string" || !HEX_32_BYTES.test(nonce) ||
          (upstream.headers["content-encoding"] ?? "identity") !== "identity") {
        upstream.destroy();
        return denyApi(provider, 502, "invalid_sealed_response");
      }
      const streaming = upstream.headers["content-type"]?.split(";")[0]?.trim() === "text/event-stream";
      return new Response(Readable.toWeb(upstream) as ReadableStream<Uint8Array>, {
        status,
        headers: {
          "ehbp-response-nonce": nonce,
          "content-type": streaming ? "text/event-stream" : "application/json",
          "cache-control": "no-store",
          "x-should-retry": "false",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return denyApi(provider, timeout.aborted ? 504 : 502, "sealed_upstream_unavailable");
    }
  };
}
