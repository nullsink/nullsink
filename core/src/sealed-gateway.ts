import { timingSafeEqual } from "node:crypto";
import { readBoundedBytes } from "./http/body";
import { denyApi } from "./http/errors";
import { readProxyToken } from "./http/proxy-token";
import { hashToken } from "./ledger/hash";
import { SEALED_MODEL } from "./sealed-pricing";

export const GATEWAY_ORIGIN = "https://inference-gateway.tinfoil.sh";
const PROJECT = "tinfoil-inference/gpt-oss-120b";
const ATTESTATION = "/.well-known/tinfoil-attestation";
const PICK = "/replica-attestation";
const MOUNT = "/sealed-gateway";
const provider = { id: "tinfoil" };
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

export function makeSealedOperatorAuth(keyHash: string) {
  if (!HEX_32_BYTES.test(keyHash)) throw new Error("Sealed chat requires a lowercase SHA-256 operator key hash");
  const expected = Buffer.from(keyHash, "hex");
  return (req: Request): Response | undefined => {
    const auth = readProxyToken(req);
    if (auth.kind === "conflict") return denyApi(provider, 401, "conflicting_credentials");
    if (auth.kind !== "token" || !timingSafeEqual(expected, Buffer.from(hashToken(auth.token), "hex"))) {
      return denyApi(provider, 401, "invalid_token");
    }
  };
}

// Catalog replicas in this pilot use one DNS label under Tinfoil's container domain.
// Catalog membership is required as well; the host is only routing metadata.
function isPilotHost(host: unknown): host is string {
  return typeof host === "string" && host.startsWith(SEALED_MODEL + "-") &&
    /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.tinfoil\.containers\.tinfoil\.dev$/.test(host);
}

// The SDK treats gateway picks as opaque routing labels. They are never dialed.
// Bound the syntax independently of the example values in any one SDK release.
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const LABEL_TTL_MS = 5 * 60_000;
const MAX_LABELS = 64;

type FetchMetadata = (url: URL, init: RequestInit) => Promise<Response>;

export function makeSealedGateway(config: { operatorKeyHash: string; pickApiKey?: string }, fetchMetadata: FetchMetadata = fetch) {
  const authorize = makeSealedOperatorAuth(config.operatorKeyHash);
  let snapshot: { hosts: Set<string>; expires: number } | undefined;
  let refresh: Promise<Set<string>> | undefined;
  let activeProofs = 0;

  // Construct all targets here. Only the replica pick uses the pilot's provider key.
  async function getBytes(url: URL, limit: number, signal: AbortSignal, headers?: Headers) {
    const res = await fetchMetadata(url, { method: "GET", credentials: "omit", redirect: "error", signal, headers });
    if (res.status !== 200 || Number(res.headers.get("content-length")) > limit) {
      void res.body?.cancel().catch(() => {});
      throw new Error("gateway metadata unavailable");
    }
    const bytes = await readBoundedBytes(res, limit);
    if (!bytes?.length) throw new Error("gateway metadata unavailable");
    return { bytes, headers: res.headers };
  }

  async function loadHosts() {
    const { bytes } = await getBytes(new URL("/catalog", GATEWAY_ORIGIN), 2 << 20, AbortSignal.timeout(10_000));
    const entry = JSON.parse(bytes.toString("utf8"))?.[SEALED_MODEL];
    if (entry?.project !== PROJECT || !Array.isArray(entry.hosts) || !entry.hosts.length || !entry.hosts.every(isPilotHost)) {
      throw new Error("gateway model catalog unavailable");
    }
    const hosts = new Set<string>(entry.hosts);
    snapshot = { hosts, expires: Date.now() + 10_000 };
    return hosts;
  }

  function catalog(): Promise<Set<string>> {
    if (snapshot && Date.now() < snapshot.expires) return Promise.resolve(snapshot.hosts);
    // The relay caches the pilot catalog for ten seconds. Concurrent callers share the refresh.
    return refresh ??= loadHosts().finally(() => { refresh = undefined; });
  }

  // One gateway instance serves one operator and model. Only a provider response
  // renews a label. Reads never extend its lifetime or move it in eviction order.
  const labels = new Map<string, number>();
  function remember(label: string) {
    labels.delete(label);
    if (labels.size >= MAX_LABELS) labels.delete(labels.keys().next().value!);
    labels.set(label, performance.now() + LABEL_TTL_MS);
  }

  function issued(label: string) {
    return (labels.get(label) ?? 0) > performance.now();
  }

  async function isReplica(name: string) {
    return isPilotHost(name) ? (await catalog()).has(name) : issued(name);
  }

  // Keep the two routing modes separate. Defer publishing a replacement until
  // the complete 412 has settled and chat is still allowed to return it.
  async function prepareReroute(from: string, next: string, project?: string) {
    if (from === next || (project !== undefined && project !== PROJECT)) return;
    if (isPilotHost(from)) {
      if (isPilotHost(next) && await isReplica(next)) return () => {};
    } else if (issued(from) && LABEL.test(next)) {
      return () => remember(next);
    }
  }

  async function pickReplica(req: Request, params: URLSearchParams, nonce: string, apiKey: string, signal: AbortSignal) {
    // SDK v0.18.3 can exclude the first two failed candidates on its third and final pick.
    const exclude = params.get("exclude")?.split(",", 3) ?? [];
    const prefix = req.headers.get("x-tinfoil-cache-prefix");
    if (params.size !== (exclude.length ? 2 : 1) || exclude.length > 2 || new Set(exclude).size !== exclude.length ||
        req.headers.get("x-tinfoil-model") !== SEALED_MODEL ||
        (prefix !== null && !HEX_32_BYTES.test(prefix))) return denyApi(provider, 400, "invalid_sealed_request");

    const target = new URL(PICK, GATEWAY_ORIGIN);
    target.searchParams.set("nonce", nonce);
    if (exclude.length) {
      const hosts = exclude.some(isPilotHost) ? await catalog() : undefined;
      signal.throwIfAborted();
      if (!exclude.every(name => hosts?.has(name) || issued(name))) return denyApi(provider, 400, "invalid_sealed_request");
      target.searchParams.set("exclude", exclude.join(","));
    }
    const upstream = new Headers({ authorization: `Bearer ${apiKey}`, "x-tinfoil-model": SEALED_MODEL });
    if (prefix !== null) upstream.set("x-tinfoil-cache-prefix", prefix);
    const { bytes, headers } = await getBytes(target, 32 << 20, signal, upstream);
    const host = headers.get("x-tinfoil-seal");
    const label = host !== null && LABEL.test(host);
    if (!host || headers.get("x-tinfoil-project") !== PROJECT || exclude.includes(host) ||
        (!label && !await isReplica(host))) {
      return denyApi(provider, 502, "sealed_gateway_metadata_unavailable");
    }
    // A shared catalog refresh can outlive this request's cancellation or deadline.
    signal.throwIfAborted();
    if (label) remember(host);
    // The SDK verifies these exact bytes against its nonce and model pin.
    return new Response(bytes, { headers: { ...NO_STORE, "content-type": "application/json",
      "x-tinfoil-seal": host, "x-tinfoil-project": PROJECT } });
  }

  async function handleMetadata(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pick = url.pathname === MOUNT + PICK;
    if (pick && !config.pickApiKey) return denyApi(provider, 404, "unsupported_endpoint");
    const rejected = authorize(req);
    if (rejected) return rejected;
    if (req.method !== "GET") return denyApi(provider, 404, "unsupported_endpoint");
    try {
      if (url.pathname === MOUNT + "/catalog") {
        if (url.search) return denyApi(provider, 400, "invalid_sealed_request");
        const hosts = Array.from(await catalog());
        return Response.json({ [SEALED_MODEL]: { project: PROJECT, hosts } }, { headers: NO_STORE });
      }
      if (!pick && url.pathname !== MOUNT + ATTESTATION) return denyApi(provider, 404, "unsupported_endpoint");
      const nonce = url.searchParams.get("nonce");
      if (!nonce || !HEX_32_BYTES.test(nonce)) return denyApi(provider, 400, "invalid_sealed_request");
      if (activeProofs >= 2 || req.signal.aborted) return denyApi(provider, 503, "sealed_pilot_unavailable");
      activeProofs++;
      try {
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
        if (pick && config.pickApiKey) return await pickReplica(req, url.searchParams, nonce, config.pickApiKey, signal);
        const host = url.searchParams.get("enclave");
        if (url.searchParams.size !== 2 || !host || !await isReplica(host)) {
          return denyApi(provider, 400, "invalid_sealed_request");
        }
        signal.throwIfAborted();
        const target = new URL(ATTESTATION, GATEWAY_ORIGIN);
        target.searchParams.set("nonce", nonce);
        target.searchParams.set("enclave", host);
        const { bytes } = await getBytes(target, 32 << 20, signal);
        return new Response(bytes, { headers: { ...NO_STORE, "content-type": "application/json" } });
      } finally {
        activeProofs--;
      }
    } catch {
      return denyApi(provider, 502, "sealed_gateway_metadata_unavailable");
    }
  }
  return { isReplica, prepareReroute, handleMetadata };
}
