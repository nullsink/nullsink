// Anthropic usage adapter: extracts {model, usage} from an Anthropic response so we can price it. Two
// shapes — a buffered JSON body (extractUsage) and an incremental SSE stream (streamUsageScanner). Both
// retain usage metadata and character counts without storing completion content.
import type { Usage } from "../pricing";
import { estimateTokensFromChars, isUsageCount, type AnthropicSpeed, type Metered, type UpfrontRefusal, type UsageEvidence, type UsageScanner } from "./types";

type AnthropicUsage = Usage & { speed?: AnthropicSpeed };

// message_delta may omit input/cache fields and speed already supplied by message_start. Validate
// the numeric snapshot independently so a missing or unknown speed doesn't discard token evidence.
function parseAnthropicUsage(u: any, previous?: AnthropicUsage): AnthropicUsage | null {
  if (!u || typeof u !== "object" || Array.isArray(u)) return null;
  if (u.cache_creation != null && (typeof u.cache_creation !== "object" || Array.isArray(u.cache_creation))) return null;
  const usage = {
    input_tokens: u.input_tokens ?? previous?.input_tokens,
    output_tokens: u.output_tokens,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? previous?.cache_creation_input_tokens ?? 0,
    cache_creation_1h_input_tokens: u.cache_creation?.ephemeral_1h_input_tokens === undefined ? previous?.cache_creation_1h_input_tokens ?? 0 : u.cache_creation.ephemeral_1h_input_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens ?? previous?.cache_read_input_tokens ?? 0,
  };
  if (!Object.values(usage).every(isUsageCount)) return null;
  const speed = u.speed === "standard" || u.speed === "fast" ? u.speed : previous?.speed;
  return { ...usage, speed };
}

// Do not waive separately reported work if new multi-attempt/server-tool modes are admitted later.
function noAdditionalWork(u: any): boolean {
  if (u?.iterations != null && (!Array.isArray(u.iterations) || u.iterations.length > 0)) return false;
  return [u?.server_tool_use, u?.output_tokens_details].every((details) => details == null
    || (typeof details === "object" && !Array.isArray(details) && Object.values(details).every((count) => count === 0)));
}

function emptyMessage(message: any): boolean {
  return message?.type === "message" && message.role === "assistant" && Array.isArray(message.content) && message.content.length === 0;
}

// Anthropic resumed charging these upfront refusal categories on September 24, 2026.
// Other categories/null are documented free. Missing/malformed metadata keeps the legacy waiver,
// but is explicitly unclassified: it is not evidence that Anthropic waived its own charge.
// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#how-refusals-are-billed
function classifyUpfrontRefusal(details: any): UpfrontRefusal {
  if (!details || typeof details !== "object" || Array.isArray(details) || details.type !== "refusal"
    || !(details.category === null || typeof details.category === "string"))
    return { billing: "unclassified" };
  switch (details.category) {
    case "bio":
    case "frontier_llm":
    case "reasoning_extraction":
      return { billing: "billed" };
    case "cyber":
    case "general_harms":
    case null:
      return { billing: "free" };
    default:
      return { billing: "free", policyWarning: true };
  }
}

function meterUsage(model: string, { speed, ...usage }: AnthropicUsage, evidence: UsageEvidence = "reported"): NonNullable<Metered> {
  return { model, usage, evidence, ...(speed === undefined ? {} : { speed }) };
}

function meterUpfrontRefusal(model: string, usage: AnthropicUsage, upfrontRefusal: UpfrontRefusal): NonNullable<Metered> {
  return {
    ...meterUsage(model, usage), upfrontRefusal,
    ...(upfrontRefusal.billing !== "billed" ? { unbilled: "upfront_refusal" as const } : {}),
  };
}

// Non-streaming path: the body is one JSON object carrying top-level model + usage.
export function extractUsage(text: string): Metered {
  try {
    const obj = JSON.parse(text);
    const usage = parseAnthropicUsage(obj?.usage);
    if (typeof obj?.model === "string" && obj.model.trim() && usage) {
      // Partial refusals and ordinary zero-output replies still use normal pricing.
      if (emptyMessage(obj) && obj.stop_reason === "refusal" && usage.output_tokens === 0 && noAdditionalWork(obj.usage))
        return meterUpfrontRefusal(obj.model, usage, classifyUpfrontRefusal(obj.stop_details));
      return meterUsage(obj.model, usage);
    }
  } catch {}
  return null;
}

// Streaming path: usage is split across SSE events. `message_start` carries the model and input/cache
// tokens (plus an initial output_tokens); each `message_delta` restates the running cumulative
// output_tokens, final value in the last delta before `message_stop`. Feed raw decoded chunks as they
// pass to the client, then read result() at termination. Final usage is exact even before message_stop;
// otherwise use the greater of reported output and delivered-output estimate. Every event's `data:`
// payload self-identifies via `.type`, so we dispatch on that and ignore SSE `event:` lines entirely.
export function streamUsageScanner(): UsageScanner {
  let buf = "";
  let model: string | null = null;
  let usage: AnthropicUsage | null = null;
  let contentChars = 0;
  let finalDelta = false;
  let terminalUsage = false;
  let complete = false;
  let emptyStart = false;
  let sawStart = false;
  let sawContent = false;
  let additionalWork = false;
  let malformedFrame = false;
  let terminalStopReason: string | null = null;
  let terminalRefusal: UpfrontRefusal | undefined;
  let billedRefusalSeen = false;
  // An error event marks the serve partial; it cannot change billing evidence from a completed message.
  let errored = false;

  return {
    // Feed a decoded chunk. Buffers a partial trailing line across chunk boundaries.
    feed(chunk: string): void {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trimEnd(); // strip a trailing \r from CRLF framing
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // skip `event:`, blank separators, comments
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let evt: any;
        try {
          evt = JSON.parse(payload);
        } catch {
          if (!complete) malformedFrame = true; // Cannot establish that malformed forwarded data contained no output.
          continue; // ignore an unparseable frame rather than abort billing
        }
        if (evt?.type === "error") errored = true; // upstream error event (e.g. overloaded) → partial/refund at settle
        if (complete) continue;
        // Content presence is independent of estimated text length and of usage arrival order. A tool,
        // redacted thought, signature, or unfamiliar content block must never look like an empty refusal.
        if (typeof evt?.type === "string" && evt.type.startsWith("content_block_")) sawContent = true;
        if (evt?.type === "message_start") {
          emptyStart = !sawStart && emptyMessage(evt.message);
          sawStart = true;
          additionalWork ||= !noAdditionalWork(evt.message?.usage);
        }
        if (evt?.type === "message_delta") additionalWork ||= !noAdditionalWork(evt.usage);
        if (evt?.type === "message_start" && !usage) {
          const parsed = parseAnthropicUsage(evt.message?.usage);
          if (parsed && typeof evt.message?.model === "string" && evt.message.model.trim()) {
            model = evt.message.model;
            usage = parsed;
          }
        } else if (evt?.type === "message_delta" && usage) {
          const parsed = parseAnthropicUsage(evt.usage, usage);
          finalDelta = !!parsed && parsed.output_tokens! >= usage.output_tokens!;
          terminalStopReason = null;
          terminalRefusal = undefined;
          if (finalDelta) {
            usage = parsed;
            // A stop reason makes this usage final even if transport ends before message_stop.
            terminalUsage ||= typeof evt.delta?.stop_reason === "string" && evt.delta.stop_reason.trim().length > 0;
            if (typeof evt.delta?.stop_reason === "string") terminalStopReason = evt.delta.stop_reason;
            if (terminalStopReason === "refusal") {
              terminalRefusal = classifyUpfrontRefusal(evt.delta.stop_details);
              // Later contradictory/missing metadata must not erase explicit billable evidence.
              if (billedRefusalSeen && terminalRefusal.billing !== "billed")
                terminalRefusal = { billing: "billed", policyWarning: true };
              billedRefusalSeen ||= terminalRefusal.billing === "billed";
            }
          }
        } else if (evt?.type === "content_block_delta" && usage) {
          const d = evt.delta;
          const text = d?.type === "text_delta" ? d.text : d?.type === "thinking_delta" ? d.thinking : d?.type === "input_json_delta" ? d.partial_json : undefined;
          if (typeof text === "string" && text.length > 0) {
            contentChars += text.length;
            finalDelta = false;
            terminalUsage = false;
          }
        } else if (evt?.type === "message_stop" && finalDelta && !errored) {
          complete = true;
        }
      }
    },

    // Snapshot for billing. null until a message_start with usage is seen → caller full-refunds,
    // mirroring extractUsage's "2xx without parseable usage" path.
    result(): Metered {
      if (!model || !usage) return null;
      // A final refusal delta is enough evidence even if the caller cancels before message_stop. Keep
      // the reported counters so exempt responses cannot fall into the no-usage input floor.
      // Completion freezes that evidence; subsequent errors affect outcome metrics, not the price.
      if (emptyStart && !sawContent && !additionalWork && !malformedFrame && (!errored || complete) && finalDelta && terminalStopReason === "refusal" && usage.output_tokens === 0 && terminalRefusal) {
        return meterUpfrontRefusal(model, usage, { ...terminalRefusal });
      }
      const estimatedOutput = estimateTokensFromChars(contentChars);
      if (!complete && !terminalUsage && estimatedOutput > usage.output_tokens!) {
        return meterUsage(model, { ...usage, output_tokens: estimatedOutput }, "estimated");
      }
      return meterUsage(model, usage);
    },
    errored: () => errored,
  };
}
