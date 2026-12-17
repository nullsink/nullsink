// Request-body readers. The metered path keeps its provider-native rejection and raw-text parsing in the
// handler; readBoundedText only counts bytes and decodes its bounded input. The JSON reader below serves
// nullsink's OWN endpoints — the parse preamble /buy and /order-status each repeated:
// enforce the body-size cap, parse JSON, and normalise the result to a string-keyed bag. Returns the parsed
// body, or a ready rejection Response (413 too-large / 400 invalid_json) for the caller to return as-is.
//
import { deny } from "./errors";

// Keep EHBP frames and signed evidence bytes intact. null means the upload or response exceeded the limit.
export async function readBoundedBytes(input: Pick<Request, "body">, maxBytes: number): Promise<Buffer | null> {
  if (!input.body) return Buffer.alloc(0);
  const reader = input.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

// Count raw bytes, not decoded characters. Stop on the first over-limit chunk without retaining/decoding
// it, and cancel the remaining upload. null means too large; read failures still propagate as failures.
export async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        // A slow underlying cancellation must not delay the terminal 413.
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(decoder.decode(next.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

// A parsed JSON request body as a string-keyed bag. Fields read off it are `unknown` until the endpoint
// narrows them (typeof guards) — safer than the `any` these handlers used before, with no behaviour change.
export type JsonBody = Record<string, unknown>;

export async function readJsonBody(req: Request, maxBytes: number): Promise<{ body: JsonBody } | { rejection: Response }> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) return { rejection: deny(413, "payload_too_large") };
  const bytes = await req.arrayBuffer();
  // Content-Length is only an early shed: it can be absent (chunked) or dishonest. The buffered byte count
  // is authoritative, while the server's larger hard backstop prevents this read from growing without bound.
  if (bytes.byteLength > maxBytes) return { rejection: deny(413, "payload_too_large") };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { rejection: deny(400, "invalid_json") };
  }
  // A non-object body (array / string / number / null) carries none of the fields the endpoints read, so
  // normalise to an empty bag — each endpoint's field validation then rejects it (invalid_hash /
  // invalid_amount), as before.
  const body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonBody) : {};
  return { body };
}
