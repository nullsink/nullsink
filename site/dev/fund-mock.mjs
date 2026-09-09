import { createHash } from "node:crypto";

const MOCK_PREFIX = "/__fund-mock";
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const AUTO_TIMELINE_MS = {
  detected: 3_000,
  finalizing: 8_000,
  credited: 11_000,
};

export const FUND_MOCK_DEMO_KEY = "0sink_demo0000000000000000000000000000000000000007nDC";

const SCENARIOS = [
  { id: "auto", label: "Automatic flow", detail: "Waiting → confirming → finalizing → credited in about 11 seconds." },
  { id: "waiting", label: "Waiting", detail: "No payment has been detected." },
  { id: "detected", label: "Detected after restart", detail: "A payment was seen durably, but live confirmation detail is still being restored." },
  { id: "partial", label: "Partial payment", detail: "Half the quoted coin amount is detected; resend remains unsafe." },
  { id: "overpaid", label: "Overpayment", detail: "More than the quoted coin amount is detected; the browser must not calculate credit." },
  { id: "confirming", label: "Confirming", detail: "The exact payment is detected with confirmations still pending." },
  { id: "finalizing", label: "Finalizing", detail: "Confirmations are complete, but balance delivery is not yet visible." },
  { id: "closed_pending", label: "Closed, credit pending", detail: "The order link is gone before the queued credit becomes visible in the balance ledger." },
  { id: "credited", label: "Credited", detail: "Status is finalizing and the authoritative balance has increased." },
  { id: "closed", label: "Closed + credited", detail: "The order is closed and its increased balance is available." },
  { id: "expired", label: "Expired quote", detail: "New quotes are returned already expired; no payment should be sent." },
  { id: "lightning_unavailable", label: "Lightning unavailable", detail: "Lightning is visible but disabled; invoice creation returns rail_unavailable." },
  { id: "lightning_accepted", label: "Lightning accepted", detail: "The receiver has detected an accepted payment, but settlement and credit are not complete." },
  { id: "lightning_settled", label: "Lightning settled", detail: "The invoice is settled; authoritative balance delivery is still pending." },
  { id: "lightning_long_invoice", label: "Long Lightning invoice", detail: "A long, deliberately non-payable BOLT11-shaped fixture exercises QR and mobile layout." },
  { id: "rails_unavailable", label: "Rails unavailable", detail: "GET /rails fails closed with a service error." },
  { id: "quote_rate_limited", label: "Quote rate limited", detail: "POST /buy returns 429 with Retry-After." },
  { id: "status_unavailable", label: "Status unavailable", detail: "POST /order-status fails without implying that a resend is safe." },
  { id: "balance_unavailable", label: "Balance unavailable", detail: "GET /balance fails, preventing credit verification." },
  { id: "malformed_status", label: "Malformed status", detail: "The status endpoint returns an invalid state to exercise response validation." },
];
const SCENARIO_IDS = new Set(SCENARIOS.map(({ id }) => id));

const RAILS = {
  default: "monero",
  purchase: { min_usd: 5, max_usd: 2_000, markup_multiplier: 1.1 },
  rails: [
    { name: "monero", unit: "XMR", confirmations: 10, payment_kind: "address", available: true },
    { name: "bitcoin", unit: "BTC", confirmations: 3, payment_kind: "address", available: true },
    { name: "lightning", unit: "BTC", confirmations: 0, payment_kind: "lightning_invoice", available: true },
  ],
};

const RAIL_CONFIG = {
  monero: { unit: "XMR", confirmations: 10, rateUsd: 160, scale: 1_000_000_000_000n, decimals: 12 },
  bitcoin: { unit: "BTC", confirmations: 3, rateUsd: 68_000, scale: 100_000_000n, decimals: 8 },
  lightning: { unit: "BTC", confirmations: 0, rateUsd: 68_000, scale: 100_000_000_000n, decimals: 11 },
};

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function ceilDiv(numerator, denominator) {
  return (numerator + denominator - 1n) / denominator;
}

function expectedAtomic(creditUsd, rail) {
  const cents = BigInt(Math.round(creditUsd * 100));
  const quantum = rail === RAIL_CONFIG.lightning ? 1_000n : 1n;
  return ceilDiv(cents * 11n * rail.scale, BigInt(rail.rateUsd) * 1_000n * quantum) * quantum;
}

function mockInvoice(atomic, long = false) {
  // Test-network, amount-bound BOLT11 shape only: intentionally no valid signature or checksum.
  // The payload is independent of the bearer key, its hash, and the mock order identifier.
  const payload = "qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(long ? 60 : 12);
  return `lnbcrt${atomic / 100n}n1${payload}`;
}

function formatAtomic(value, rail) {
  const digits = value.toString().padStart(rail.decimals + 1, "0");
  return `${digits.slice(0, -rail.decimals)}.${digits.slice(-rail.decimals)}`;
}

function decimalPlaces(value) {
  const text = String(value);
  return text.includes(".") ? text.length - text.indexOf(".") - 1 : 0;
}

function noStore(headers = {}) {
  return { "cache-control": "no-store", "x-nullsink-fund-mock": "1", ...headers };
}

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: noStore(headers) });
}

function redirectToController() {
  return new Response(null, { status: 303, headers: noStore({ location: `${MOCK_PREFIX}/` }) });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function controllerHtml(mode, orders) {
  const scenario = SCENARIOS.find(({ id }) => id === mode) ?? SCENARIOS[0];
  const controls = SCENARIOS.map(({ id, label, detail }) => `
    <form action="${MOCK_PREFIX}/mode" method="post" class="scenario${id === mode ? " active" : ""}">
      <button name="mode" value="${id}" type="submit">${escapeHtml(label)}</button>
      <small>${escapeHtml(detail)}</small>
    </form>`).join("");
  const orderRows = orders.length === 0
    ? "<p class=empty>No mock quotes have been requested in this server session.</p>"
    : `<table><thead><tr><th>Order</th><th>Rail</th><th>Credit</th><th>Age</th></tr></thead><tbody>${orders.map((order) => `
        <tr><td><code>${escapeHtml(order.id)}</code></td><td>${escapeHtml(order.rail)}</td><td>$${order.creditUsd.toFixed(2)}</td><td>${Math.floor(order.ageMs / 1_000)}s</td></tr>`).join("")}</tbody></table>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex,nofollow"><title>nullsink funding mock</title>
<style>
  :root { color-scheme: dark; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; background:#0b0b0c; color:#ecece6 }
  * { box-sizing:border-box } body { max-width:1100px; margin:0 auto; padding:32px 20px 80px }
  a { color:#e5ff00 } h1 { margin:.2em 0; font:900 clamp(38px,7vw,76px)/.95 Arial,sans-serif; letter-spacing:-.06em }
  h2 { margin:48px 0 16px; font:800 26px/1 Arial,sans-serif } p { line-height:1.6; color:#b7b7ad }
  .warning { padding:16px 18px; border:2px solid #e5ff00; color:#e5ff00; font-weight:800 }
  .current { display:grid; grid-template-columns:auto 1fr; gap:12px 22px; margin:28px 0; padding:20px; background:#17194d }
  .current b { color:#e5ff00 }.current p { grid-column:1/-1; margin:0 }
  .scenarios { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:10px }
  .scenario { min-height:130px; padding:14px; border:1px solid #45454b; background:#111113 }
  .scenario.active { border-color:#e5ff00; background:#17194d }
  button { width:100%; min-height:44px; border:0; background:#3347f5; color:white; font:800 14px/1.2 inherit; cursor:pointer }
  .active button { background:#e5ff00; color:#0b0b0c }.scenario small { display:block; padding-top:12px; color:#aaa; line-height:1.4 }
  .actions { display:flex; flex-wrap:wrap; gap:12px; margin:22px 0 }.actions a,.actions button { display:inline-flex; width:auto; min-height:44px; align-items:center; padding:0 18px; text-decoration:none }
  .actions form { margin:0 }.reset { background:#2a2a2e }
  code { overflow-wrap:anywhere; color:#e5ff00 } table { width:100%; border-collapse:collapse } th,td { padding:12px; border:1px solid #45454b; text-align:left }
  .empty { padding:18px; border:1px dashed #45454b }
</style></head><body>
  <p>DEVELOPMENT ONLY / SAME-ORIGIN IN-MEMORY BACKEND</p>
  <h1>Funding mock</h1>
  <p class="warning">No blockchain, wallet, or money exists here. Every address and quote is deliberately fake.</p>
  <div class="current"><span>Current scenario</span><b>${escapeHtml(scenario.label)}</b><p>${escapeHtml(scenario.detail)}</p></div>
  <div class="actions"><a href="/fund/" target="_blank" rel="noopener">Open fund route ↗</a><form action="${MOCK_PREFIX}/reset" method="post"><button class="reset" type="submit">Clear mock orders</button></form></div>
  <p>For a normal walkthrough, select <b>Automatic flow</b>, open the fund route, create and save a key, then request a quote. Wait about 11 seconds and press <b>Check now</b>. Use forced states at any time; quote and rails failures require a fresh request or reload.</p>
  <h2>Force a scenario</h2><div class="scenarios">${controls}</div>
  <h2>Existing-key fixture</h2><p>Use this intentionally public fake key to exercise top-up and balance recovery: <code>${FUND_MOCK_DEMO_KEY}</code> (opening balance: $7.50).</p>
  <h2>Orders in memory</h2>${orderRows}
</body></html>`;
}

async function delayed(response, latencyMs) {
  if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
  return response;
}

export function createFundMockEngine({ now = Date.now, latencyMs = 0 } = {}) {
  let mode = "auto";
  let sequence = 0;
  const orders = new Map();
  const openingBalances = new Map([[sha256(FUND_MOCK_DEMO_KEY), 7.5]]);

  function isCredited(order) {
    if (mode === "credited" || mode === "closed") return true;
    return mode === "auto" && now() - order.createdAt >= AUTO_TIMELINE_MS.credited;
  }

  function balanceFor(hash) {
    const order = orders.get(hash);
    if (!order) return openingBalances.get(hash) ?? null;
    return order.baselineUsd + (isCredited(order) ? order.creditUsd : 0) || null;
  }

  function statusFor(order) {
    const rail = RAIL_CONFIG[order.rail];
    const expected = formatAtomic(order.expectedAtomic, rail);
    const identity = { rail: order.rail, payment_kind: order.rail === "lightning" ? "lightning_invoice" : "address" };
    const exact = { ...identity, confirmations: rail.confirmations, required: rail.confirmations, received: expected, expected, unit: rail.unit, expires_at: order.expiresAt };

    if (order.rail === "lightning") {
      const invoice = { ...exact, payment_ref: order.paymentRef };
      const waiting = { state: "waiting", ...invoice, received: formatAtomic(0n, rail) };
      const accepted = { ...waiting, state: "detected" };
      if (["closed", "closed_pending", "lightning_settled", "finalizing", "credited", "balance_unavailable"].includes(mode)) return { state: "closed" };
      if (["lightning_accepted", "detected", "confirming", "partial", "overpaid"].includes(mode)) return accepted;
      if (mode !== "auto") return waiting;
      const elapsed = now() - order.createdAt;
      if (elapsed < AUTO_TIMELINE_MS.detected) return waiting;
      if (elapsed < AUTO_TIMELINE_MS.finalizing) return accepted;
      return { state: "closed" };
    }

    if (mode === "partial") {
      return { state: "confirming", ...exact, confirmations: 0, received: formatAtomic(order.expectedAtomic / 2n, rail) };
    }
    if (mode === "overpaid") {
      const excess = order.expectedAtomic / 4n || 1n;
      return { state: "confirming", ...exact, confirmations: 0, received: formatAtomic(order.expectedAtomic + excess, rail) };
    }
    if (mode === "detected") return { state: "detected", ...exact, confirmations: 0, received: formatAtomic(0n, rail) };
    if (mode === "confirming") return { state: "confirming", ...exact, confirmations: Math.max(1, rail.confirmations - 1) };
    if (mode === "finalizing" || mode === "credited" || mode === "balance_unavailable") return { state: "finalizing", ...exact };
    if (mode === "closed" || mode === "closed_pending") return { state: "closed" };
    if (mode === "waiting" || mode === "expired") {
      return { state: "waiting", ...exact, confirmations: 0, received: formatAtomic(0n, rail) };
    }

    const elapsed = now() - order.createdAt;
    if (elapsed < AUTO_TIMELINE_MS.detected) return { state: "waiting", ...exact, confirmations: 0, received: formatAtomic(0n, rail) };
    if (elapsed < AUTO_TIMELINE_MS.finalizing) {
      const progress = (elapsed - AUTO_TIMELINE_MS.detected) / (AUTO_TIMELINE_MS.finalizing - AUTO_TIMELINE_MS.detected);
      return { state: "confirming", ...exact, confirmations: Math.min(rail.confirmations - 1, Math.floor(progress * rail.confirmations)) };
    }
    if (elapsed < AUTO_TIMELINE_MS.credited) return { state: "finalizing", ...exact };
    return { state: "closed" };
  }

  function snapshot() {
    return {
      mode,
      orders: [...orders.values()].map((order) => ({ id: order.id, rail: order.rail, creditUsd: order.creditUsd, ageMs: Math.max(0, now() - order.createdAt) })),
    };
  }

  async function fetchMock(request) {
    const url = new URL(request.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

    if (request.method === "GET" && path === MOCK_PREFIX) {
      return new Response(controllerHtml(mode, snapshot().orders), { headers: noStore({ "content-type": "text/html; charset=utf-8" }) });
    }
    if (request.method === "GET" && path === `${MOCK_PREFIX}/state`) return json(snapshot());
    if (request.method === "POST" && path === `${MOCK_PREFIX}/mode`) {
      const next = new URLSearchParams(await request.text()).get("mode");
      if (next && SCENARIO_IDS.has(next)) mode = next;
      return redirectToController();
    }
    if (request.method === "POST" && path === `${MOCK_PREFIX}/reset`) {
      orders.clear();
      return redirectToController();
    }

    if (request.method === "GET" && path === "/rails") {
      if (mode === "rails_unavailable") return delayed(json({ error: "service_unavailable" }, 503), latencyMs);
      return delayed(json({
        ...RAILS,
        rails: RAILS.rails.map((rail) => ({ ...rail, available: rail.name !== "lightning" || mode !== "lightning_unavailable" })),
      }), latencyMs);
    }

    if (request.method === "POST" && path === "/buy") {
      if (mode === "quote_rate_limited") return delayed(json({ error: "rate_limited" }, 429, { "retry-after": "2" }), latencyMs);
      const body = await request.json().catch(() => null);
      if (!body) return delayed(json({ error: "invalid_json" }, 400), latencyMs);
      if (typeof body.hash !== "string" || !HASH_PATTERN.test(body.hash)) return delayed(json({ error: "invalid_hash" }, 400), latencyMs);
      const creditUsd = body.credit_usd;
      if (
        typeof creditUsd !== "number" ||
        !Number.isFinite(creditUsd) ||
        decimalPlaces(creditUsd) > 2 ||
        creditUsd < RAILS.purchase.min_usd ||
        creditUsd > RAILS.purchase.max_usd
      ) return delayed(json({ error: "invalid_amount" }, 400), latencyMs);
      const railName = typeof body.rail === "string" ? body.rail : RAILS.default;
      const rail = RAIL_CONFIG[railName];
      if (!rail) return delayed(json({ error: "unknown_rail" }, 400), latencyMs);
      if (railName === "lightning" && mode === "lightning_unavailable") return delayed(json({ error: "rail_unavailable" }, 503), latencyMs);

      const createdAt = now();
      const expiresAt = mode === "expired" ? createdAt - 1_000 : createdAt + (railName === "lightning" ? 15 * 60 * 1_000 : 4 * 60 * 60 * 1_000);
      const id = `mock-${String(++sequence).padStart(4, "0")}`;
      const atomic = expectedAtomic(creditUsd, rail);
      const order = {
        id,
        hash: body.hash,
        rail: railName,
        creditUsd,
        expectedAtomic: atomic,
        createdAt,
        expiresAt,
        baselineUsd: balanceFor(body.hash) ?? 0,
        address: railName === "lightning" ? mockInvoice(atomic, mode === "lightning_long_invoice") : `MOCK_ONLY_DO_NOT_PAY_${railName}_${id}`,
        paymentRef: railName === "lightning" ? sha256(`mock-lightning:${id}`) : undefined,
      };
      orders.set(body.hash, order);
      const amount = formatAtomic(atomic, rail);
      return delayed(json({
        rail: railName,
        payment_kind: railName === "lightning" ? "lightning_invoice" : "address",
        ...(order.paymentRef ? { payment_ref: order.paymentRef } : {}),
        pay_to: order.address,
        pay_uri: railName === "lightning" ? `lightning:${order.address}` : railName === "bitcoin"
          ? `bitcoin:${order.address}?amount=${amount}`
          : `monero:${order.address}?tx_amount=${amount}`,
        amount,
        unit: rail.unit,
        rate_usd: rail.rateUsd,
        confirmations_required: rail.confirmations,
        expires_at: expiresAt,
      }), latencyMs);
    }

    if (request.method === "POST" && path === "/order-status") {
      if (mode === "status_unavailable") return delayed(json({ error: "service_unavailable" }, 503), latencyMs);
      if (mode === "malformed_status") return delayed(json({ state: "paid-ish" }), latencyMs);
      const body = await request.json().catch(() => null);
      if (!body) return delayed(json({ error: "invalid_json" }, 400), latencyMs);
      if (typeof body.hash !== "string" || !HASH_PATTERN.test(body.hash)) return delayed(json({ error: "invalid_hash" }, 400), latencyMs);
      if (body.address !== undefined && (typeof body.address !== "string" || body.address.length > 128)) return delayed(json({ error: "invalid_address" }, 400), latencyMs);
      if (body.payment_ref !== undefined && (typeof body.payment_ref !== "string" || !HASH_PATTERN.test(body.payment_ref))) return delayed(json({ error: "invalid_payment_ref" }, 400), latencyMs);
      if (body.address !== undefined && body.payment_ref !== undefined) return delayed(json({ error: "conflicting_selectors" }, 400), latencyMs);
      const order = orders.get(body.hash);
      if (!order || (typeof body.address === "string" && body.address !== order.address) ||
        (typeof body.payment_ref === "string" && body.payment_ref !== order.paymentRef)) return delayed(json({ state: "closed" }), latencyMs);
      return delayed(json(statusFor(order)), latencyMs);
    }

    if (request.method === "GET" && path === "/balance") {
      if (mode === "balance_unavailable") return delayed(json({ error: "service_unavailable" }, 503), latencyMs);
      const token = request.headers.get("x-api-key");
      if (!token) return delayed(json({ error: "invalid_token" }, 401), latencyMs);
      const balance = balanceFor(sha256(token));
      return delayed(balance === null ? json({ error: "invalid_token" }, 401) : json({ balance_usd: balance }), latencyMs);
    }

    return null;
  }

  return { fetch: fetchMock, snapshot };
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

async function relay(response, outgoing) {
  outgoing.statusCode = response.status;
  response.headers.forEach((value, name) => outgoing.setHeader(name, value));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

export function fundMockPlugin() {
  const engine = createFundMockEngine({ latencyMs: 140 });
  return {
    name: "nullsink-fund-mock",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use(async (incoming, outgoing, next) => {
        const rawPathname = new URL(incoming.url ?? "/", "http://127.0.0.1").pathname;
        const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") : rawPathname;
        const owned = pathname === "/rails" || pathname === "/buy" || pathname === "/order-status" || pathname === "/balance" || pathname === MOCK_PREFIX || pathname.startsWith(`${MOCK_PREFIX}/`);
        if (!owned) return next();
        try {
          const method = incoming.method ?? "GET";
          const body = method === "GET" || method === "HEAD" ? undefined : await requestBody(incoming);
          const request = new Request(new URL(incoming.url ?? "/", "http://127.0.0.1"), { method, headers: incoming.headers, body });
          const response = await engine.fetch(request);
          if (!response) return next();
          await relay(response, outgoing);
        } catch {
          await relay(json({ error: "mock_internal_error" }, 500), outgoing);
        }
      });
    },
  };
}
