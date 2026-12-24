// The proxy's HTTP transport toolkit — header policy (headers.ts) + error/rejection responses (errors.ts).
// A toolkit of helpers the handler calls, deliberately NOT a framework: routing + the money/forward logic
// stay explicit in handler.ts so the privacy/billing invariants read top-to-bottom.
export { buildUpstreamHeaders, scrubRespHeaders, INFERENCE_BILLING_OUTCOME_HEADER } from "./headers";
export { deny, denyThrottled, apiErrorBody, denyApi, NO_API_KEY, CONFLICTING_CREDENTIALS, INSUFFICIENT_BALANCE } from "./errors";
export { readJsonBody, type JsonBody } from "./body";

// Apply to locally constructed responses so early rejections share the success policy.
export function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}
