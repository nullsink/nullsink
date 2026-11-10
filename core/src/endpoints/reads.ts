// PROXY TRUST DOMAIN read endpoints — /balance and /v1/models — extracted from handler.ts. Cheap reads behind the
// global, identity-free read throttle (no money gate), each `(req) => Promise<Response>`. The payments trust domain
// reads (/order-status, /rails) live in payment-reads.ts so the attested proxy never imports their source.
import { deny, CONFLICTING_CREDENTIALS } from "../http";
import { fastModeMultiplier } from "../cost";
import { readProxyToken } from "../http/proxy-token";
import { hashToken } from "../ledger/hash";
import type { ProxyEndpointDeps } from "./types";
import { readThrottled } from "./read-throttle";
import * as metrics from "../metrics";

// GET /v1/models: the OpenAI-compatible explicit pricebook for THIS instance — every committed id whose
// provider is configured and owns it. Request matching may also resolve a syntactically dated suffix to one
// of these bases; that open-ended alias space is not invented or enumerated here. Unauthenticated and a cheap
// read (the list is static and already public on /models): the shared read throttle applies, like /rails.
// Each entry carries its complete base and optional context-tier USD-per-Mtok cards — the one thing an
// upstream /v1/models can't give you. No-store keeps this configured-at-boot answer from surviving a deployment/provider change.
// `created` is a constant 0 (we don't track model dates), present only to satisfy the OpenAI Model schema.
export function makeModels(d: ProxyEndpointDeps) {
  const { servedModels, readRateLimit } = d;
  return async (_req: Request): Promise<Response> => {
    const throttled = readThrottled(readRateLimit);
    if (throttled) {
      throttled.headers.set("cache-control", "no-store");
      return throttled;
    }
    return Response.json(
      {
        object: "list",
        pricing_unit: "usd_per_mtok", // documents every entry's `pricing` figures once, not per-model
        data: servedModels.map((m) => ({
          id: m.id,
          object: "model",
          created: 0,
          owned_by: m.provider,
          fast_mode_multiplier: fastModeMultiplier(m.id),
          pricing: {
            input: m.input,
            output: m.output,
            cache_read: m.cache_read,
            cache_write: m.cache_write,
            cache_write_1h: m.cache_write_1h,
            ...(m.tiers?.length ? { tiers: m.tiers } : {}),
          },
        })),
      },
      { headers: { "cache-control": "no-store" } },
    );
  };
}

// GET /balance: a token holder checks their own remaining balance. Distinguishes a known token (200) from
// unknown (401) — a token-validity oracle — fine because tokens are 256-bit unguessable.
export function makeBalance(d: ProxyEndpointDeps) {
  const { getBalance, readRateLimit } = d;
  return async (req: Request): Promise<Response> => {
    const throttled = readThrottled(readRateLimit);
    if (throttled) {
      metrics.recordBalance("throttled");
      return throttled;
    }
    try {
      const auth = readProxyToken(req);
      if (auth.kind !== "token") {
        metrics.recordAuth(auth.kind);
        if (auth.kind === "conflict") return deny(400, CONFLICTING_CREDENTIALS.code);
        metrics.recordBalance("unknown");
        return deny(401, "invalid_token");
      }
      const micros = await getBalance(hashToken(auth.token));
      if (micros === null) {
        metrics.recordAuth("unknown");
        metrics.recordBalance("unknown");
        return deny(401, "invalid_token");
      }
      metrics.recordBalance("ok");
      return Response.json({ balance_usd: micros / 1_000_000 });
    } catch (error) {
      metrics.recordBalance("error");
      throw error;
    }
  };
}
