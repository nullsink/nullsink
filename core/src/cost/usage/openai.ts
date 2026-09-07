// OpenAI usage adapter: maps OpenAI's two response shapes (Chat Completions + the newer Responses API)
// into the canonical Usage.
import type { Usage } from "../pricing";
import { estimateTokensFromChars, isUsageCount, type Metered, type UsageScanner, type ScannerCtx } from "./types";

// --- OpenAI Chat Completions shape ---------------------------------------------------------------
// Different from Anthropic in two ways that matter for billing:
//   1. Usage field names: prompt_tokens / completion_tokens (vs input_tokens / output_tokens), and
//      crucially prompt_tokens is INCLUSIVE of its cache slices (Anthropic's input_tokens is exclusive).
//      So we split prompt_tokens across the input / cache_read / cache_write rates (see splitOpenAIInput),
//      or the sliced tokens would be double-counted. reasoning_tokens is already a SUBSET of
//      completion_tokens, so output_tokens = completion_tokens covers it — never add it separately.
//   2. Streaming carries usage ONLY in a final chunk (and only because we inject stream_options.
//      include_usage). There is NO incremental usage, so a mid-stream disconnect has none — see the
//      scanner's content-token fallback.

// OpenAI reports a single input total INCLUSIVE of its detail slices (both Chat and Responses), unlike
// Anthropic's exclusive input_tokens: cached_tokens (read from cache) and — billable since gpt-5.6, at
// 1.25× input — cache_write_tokens (written to cache; absent or 0 on older models). Split the total into
// non-cached (input rate) + cached (cache_read rate) + written (cache_write rate). Each slice is CLAMPED
// to what remains of the total: a buggy/hostile report whose slices exceed the total must neither drive
// input_tokens negative nor bill more cache-write tokens (the dearest input tier) than the prompt had —
// either direction would mis-bill.
function splitOpenAIInput(totalInput: number, cached: number, written: number): Usage {
  const read = Math.min(cached, totalInput);
  const write = Math.min(written, totalInput - read);
  return {
    input_tokens: totalInput - read - write,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
  };
}

// Chat Completions usage: prompt_tokens / completion_tokens, detail slices under prompt_tokens_details.
// completion_tokens already includes reasoning_tokens.
function mapOpenAIChatUsage(u: any): Usage | null {
  return parseOpenAIUsage(u?.prompt_tokens, u?.completion_tokens, u?.prompt_tokens_details);
}

// Responses usage: input_tokens / output_tokens, detail slices under input_tokens_details. output_tokens
// already includes output_tokens_details.reasoning_tokens.
function mapOpenAIResponsesUsage(u: any): Usage | null {
  return parseOpenAIUsage(u?.input_tokens, u?.output_tokens, u?.input_tokens_details);
}

function parseOpenAIUsage(input: unknown, output: unknown, details: any): Usage | null {
  if (!isUsageCount(input) || !isUsageCount(output)) return null;
  if (details != null && (typeof details !== "object" || Array.isArray(details))) return null;
  // Compatible responses may use null for absent optional cache detail. Required totals above still
  // reject null, and any supplied numeric detail must pass the same count validation.
  const cached = details?.cached_tokens ?? 0;
  const written = details?.cache_write_tokens ?? 0;
  if (!isUsageCount(cached) || !isUsageCount(written)) return null;
  return { ...splitOpenAIInput(input, cached, written), output_tokens: output };
}

// Non-streaming path: one chat.completion JSON with top-level model + usage.
export function extractOpenAIChatUsage(text: string): Metered {
  try {
    const obj = JSON.parse(text);
    const usage = mapOpenAIChatUsage(obj?.usage);
    if (typeof obj?.model === "string" && obj.model.trim() && usage) return { model: obj.model, usage, evidence: "reported" };
  } catch {}
  return null;
}

// Streaming path. Each SSE `data:` is a chat.completion.chunk: `choices[].delta.content` carries text, and
// with stream_options.include_usage a FINAL chunk arrives with `choices:[]` + a `usage` object. A clean
// close bills that exact usage; a disconnect before it bills the prompt the upstream already ingested
// (ctx.inputTokens — image-aware, from the hold) plus a char-estimated partial output. Input on the
// fallback is billed at the full input rate (the cache split isn't known mid-stream): that overstates a
// cache-read-heavy prompt in our favour, and since gpt-5.6 (cache writes 1.25× input) can understate a
// write-heavy one by ≤25% of its input cost — accepted, disconnect-only, bounded by the clamp; billing
// the floor at max(input, cache_write) instead would overcharge every cache-read-heavy disconnect.
export function openaiChatScanner(ctx: ScannerCtx): UsageScanner {
  let buf = "";
  let model: string | null = null;
  let finalUsage: Usage | null = null; // exact, from the include_usage final chunk
  let partialUsage: Usage | null = null; // compatible hosts can include cumulative usage on ordinary chunks
  let contentChars = 0; // accumulated streamed output text (content + reasoning/reasoning_content), for the disconnect estimate
  let sawAny = false; // any parseable event → generation started (bill the partial, not a full refund)
  let failed = false; // upstream signalled an error mid-stream (not a client disconnect)

  return {
    feed(chunk: string): void {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trimEnd(); // strip a trailing \r from CRLF framing
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // skip blank separators / comments
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let evt: any;
        try {
          evt = JSON.parse(payload);
        } catch {
          continue; // ignore an unparseable frame rather than abort billing
        }
        if (!evt || typeof evt !== "object" || Array.isArray(evt)) continue;
        sawAny = true;
        if (evt.error || evt.type === "error") failed = true; // upstream error frame (e.g. quota/content) mid-stream
        if (finalUsage) continue;
        if (typeof evt.model === "string" && evt.model.trim()) model = evt.model;
        const choices = evt.choices;
        if (Array.isArray(choices)) {
          const usage = mapOpenAIChatUsage(evt.usage);
          if (usage) {
            if (choices.length === 0) finalUsage = usage;
            else if (!partialUsage || usage.output_tokens! >= partialUsage.output_tokens!) partialUsage = usage;
          }
          for (const ch of choices) {
            const d = ch?.delta;
            const c = d?.content;
            if (typeof c === "string") contentChars += c.length;
            // Reasoning streams in a side field on OpenAI-compatible hosts and bills as output — count it too,
            // or a disconnect estimate would be blind to it. Tinfoil/vLLM uses `reasoning` (verified live);
            // DeepSeek-style hosts use `reasoning_content`. Genuine OpenAI emits NEITHER on chat; its hidden
            // reasoning is unavailable before terminal usage. We do not speculate about it:
            // a reservation maximum is not evidence and must never become the disconnect charge.
            const r = d?.reasoning ?? d?.reasoning_content;
            if (typeof r === "string") contentChars += r.length;
            if (typeof d?.refusal === "string") contentChars += d.refusal.length;
            if (typeof d?.function_call?.arguments === "string") contentChars += d.function_call.arguments.length;
            if (Array.isArray(d?.tool_calls)) {
              for (const call of d.tool_calls) {
                if (typeof call?.function?.arguments === "string") contentChars += call.function.arguments.length;
              }
            }
          }
        }
      }
    },

    result(mode?: "evidenced_only"): Metered {
      if (finalUsage) return { model: model ?? ctx.model, usage: finalUsage, evidence: "reported" };
      if (partialUsage) {
        const estimatedOutput = estimateTokensFromChars(contentChars);
        return estimatedOutput > partialUsage.output_tokens!
          ? { model: model ?? ctx.model, usage: { ...partialUsage, output_tokens: estimatedOutput }, evidence: "estimated" }
          : { model: model ?? ctx.model, usage: partialUsage, evidence: "reported" };
      }
      if (!sawAny) return null;
      // OpenAI reports usage only in the terminal chunk. If the upstream fails after visible text, bill a
      // conservative estimate of work the caller actually received: counted/discounted input plus visible output.
      // Never apply the output reservation here: charging speculative invisible work would be unfair. An
      // operator/provider-caused termination before visible output still fully refunds.
      if (mode === "evidenced_only") {
        if (contentChars === 0) return null;
        return {
          model: model ?? ctx.model,
          evidence: "estimated",
          usage: {
            input_tokens: ctx.inputTokens,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: estimateTokensFromChars(contentChars),
          },
        };
      }
      // An in-band upstream failure with no requested failure estimate is not a caller disconnect.
      if (failed) return null;
      return {
        model: model ?? ctx.model,
        evidence: "estimated",
        usage: {
          input_tokens: ctx.inputTokens,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: estimateTokensFromChars(contentChars),
        },
      };
    },
    errored: () => failed,
  };
}

// --- OpenAI Responses shape ----------------------------------------------------------------------
// The Responses API (POST /v1/responses) is OpenAI's own newer endpoint — a THIRD shape, distinct from
// Chat Completions: the buffered body is `{ model, usage, output: [...] }`, and its stream emits typed
// events (response.output_text.delta for text, response.completed carrying the full response incl. usage).
// Usage streams BY DEFAULT (no include_usage opt-in needed), but only in the final event — so a mid-stream
// disconnect still has none and uses the same content-token fallback as the chat scanner.

// Non-streaming path: top-level model + usage on the response object.
export function extractOpenAIResponsesUsage(text: string): Metered {
  try {
    const obj = JSON.parse(text);
    const usage = mapOpenAIResponsesUsage(obj?.usage);
    if (typeof obj?.model === "string" && obj.model.trim() && usage) return { model: obj.model, usage, evidence: "reported" };
  } catch {}
  return null;
}

// Streaming path. Dispatch on each event's `.type`: response.output_text.delta carries a `.delta` text
// chunk (accumulated for the disconnect estimate); the terminal response.completed / .failed / .incomplete
// events carry the full `.response` object, whose `.usage` is the exact final usage and `.model` the
// resolved id. Clean close → exact; disconnect before the terminal event → input (from the hold) + a
// char-estimated partial output, identical policy to the chat scanner.
export function openaiResponsesScanner(ctx: ScannerCtx): UsageScanner {
  let buf = "";
  let model: string | null = null;
  let finalUsage: Usage | null = null;
  let contentChars = 0;
  let sawAny = false;
  let failed = false; // a response.failed / error event (no usage) → upstream failure

  return {
    feed(chunk: string): void {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trimEnd();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // ignore the SSE `event:` line; the payload self-identifies via .type
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let evt: any;
        try {
          evt = JSON.parse(payload);
        } catch {
          continue;
        }
        if (!evt || typeof evt !== "object" || Array.isArray(evt)) continue;
        sawAny = true;
        // response.failed / a top-level error = upstream failure (no usable completion); response.incomplete
        // (hit the output cap) is NOT a failure — it carries usage and is handled by finalUsage below.
        if (evt.type === "response.failed" || evt.type === "error" || evt.error) failed = true;
        if (finalUsage) continue;
        if (typeof evt.response?.model === "string" && evt.response.model.trim()) model = evt.response.model;
        if (evt.type === "response.completed" || evt.type === "response.failed" || evt.type === "response.incomplete") {
          const usage = mapOpenAIResponsesUsage(evt.response?.usage);
          if (usage) finalUsage = usage;
        }
        // Only incremental output fields count. Item snapshots, done events, IDs and obfuscation may
        // repeat or accompany those strings but do not represent additional generated output.
        switch (evt.type) {
          case "response.output_text.delta":
          case "response.function_call_arguments.delta":
          case "response.custom_tool_call_input.delta":
          case "response.refusal.delta":
          case "response.reasoning_text.delta":
            if (typeof evt.delta === "string") contentChars += evt.delta.length;
        }
      }
    },

    result(mode?: "evidenced_only"): Metered {
      if (finalUsage) return { model: model ?? ctx.model, usage: finalUsage, evidence: "reported" };
      if (!sawAny) return null;
      if (mode === "evidenced_only") {
        if (contentChars === 0) return null;
        return {
          model: model ?? ctx.model,
          evidence: "estimated",
          usage: {
            input_tokens: ctx.inputTokens,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: estimateTokensFromChars(contentChars),
          },
        };
      }
      if (failed) return null;
      return {
        model: model ?? ctx.model,
        evidence: "estimated",
        usage: {
          input_tokens: ctx.inputTokens,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: estimateTokensFromChars(contentChars),
        },
      };
    },
    errored: () => failed,
  };
}
