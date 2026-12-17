import { timingSafeEqual } from "node:crypto";
import { readBoundedBytes } from "./http/body";
import { denyApi } from "./http/errors";
import { readProxyToken } from "./http/proxy-token";
import { hashToken } from "./ledger/hash";
import { SEALED_MODEL } from "./sealed-pricing";

export const GATEWAY_ORIGIN = "https://inference-gateway.tinfoil.sh";
const PROJECT = "tinfoil-inference/gpt-oss-120b";
const ATTESTATION = "/.well-known/tinfoil-attestation";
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

// Model replicas in this pilot use one DNS label under Tinfoil's container domain.
// Catalog membership is required as well; the host is only routing metadata.
function isPilotHost(host: unknown): host is string {
  return typeof host === "string" && host.startsWith(SEALED_MODEL + "-") &&
    /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.tinfoil\.containers\.tinfoil\.dev$/.test(host);
}

type FetchPublic = (url: URL, init: RequestInit) => Promise<Response>;

export function makeSealedGateway(config: { operatorKeyHash: string }, fetchPublic: FetchPublic = fetch) {
  const authorize = makeSealedOperatorAuth(config.operatorKeyHash);
  let snapshot: { hosts: Set<string>; expires: number } | undefined;
  let refresh: Promise<Set<string>> | undefined;
  let activeProofs = 0;

  // Both URLs are constructed here. Forward neither credentials nor redirects.
  async function getBytes(url: URL, limit: number, signal: AbortSignal) {
    const res = await fetchPublic(url, { method: "GET", credentials: "omit", redirect: "error", signal });
    if (res.status !== 200 || Number(res.headers.get("content-length")) > limit) {
      void res.body?.cancel().catch(() => {});
      throw new Error("gateway metadata unavailable");
    }
    const bytes = await readBoundedBytes(res, limit);
    if (!bytes?.length) throw new Error("gateway metadata unavailable");
    return bytes;
  }

  async function loadHosts() {
    const bytes = await getBytes(new URL("/catalog", GATEWAY_ORIGIN), 2 << 20, AbortSignal.timeout(10_000));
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

  async function isReplica(host: string) {
    return isPilotHost(host) && (await catalog()).has(host);
  }

  async function handleMetadata(req: Request): Promise<Response> {
    const rejected = authorize(req);
    if (rejected) return rejected;
    const url = new URL(req.url);
    if (req.method !== "GET") return denyApi(provider, 404, "unsupported_endpoint");
    try {
      if (url.pathname === MOUNT + "/catalog") {
        if (url.search) return denyApi(provider, 400, "invalid_sealed_request");
        const hosts = Array.from(await catalog());
        return Response.json({ [SEALED_MODEL]: { project: PROJECT, hosts } }, { headers: NO_STORE });
      }
      if (url.pathname !== MOUNT + ATTESTATION) return denyApi(provider, 404, "unsupported_endpoint");
      const nonce = url.searchParams.get("nonce");
      const host = url.searchParams.get("enclave");
      if (url.searchParams.size !== 2 || !nonce || !HEX_32_BYTES.test(nonce) || !host || !await isReplica(host)) {
        return denyApi(provider, 400, "invalid_sealed_request");
      }
      if (activeProofs >= 2 || req.signal.aborted) return denyApi(provider, 503, "sealed_pilot_unavailable");
      const target = new URL(ATTESTATION, GATEWAY_ORIGIN);
      target.searchParams.set("nonce", nonce);
      target.searchParams.set("enclave", host);
      activeProofs++;
      try {
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
        const bytes = await getBytes(target, 32 << 20, signal);
        return new Response(bytes, { headers: { ...NO_STORE, "content-type": "application/json" } });
      } finally {
        activeProofs--;
      }
    } catch {
      return denyApi(provider, 502, "sealed_gateway_metadata_unavailable");
    }
  }
  return { isReplica, handleMetadata };
}
