import assert from "node:assert/strict";
import test from "node:test";
import { readSiteText } from "./helpers/static-output.mjs";

test("legal pages are canonical publishable documents", async () => {
  const privacy = await readSiteText("dist/privacy/index.html");
  const terms = await readSiteText("dist/terms/index.html");

  for (const [html, path] of [[privacy, "privacy"], [terms, "terms"]]) {
    assert.match(html, /name="robots" content="index,follow,max-image-preview:large"/);
    assert.ok(html.includes(`<link rel="canonical" href="https://nullsink.is/${path}/">`));
    assert.doesNotMatch(html, /\bDraft\b|Not ready for publication|Counsel review|Operator and counsel review/i);
    assert.doesNotMatch(html, /class="review-(?:note|inline)"/);
    assert.doesNotMatch(html, /Technical audit/);
    const day = path === "privacy" ? "29" : "15";
    assert.ok(html.includes(`<dt>Effective date</dt><dd><time datetime="2026-09-${day}">${day} September 2026</time></dd>`));
    assert.match(html, /href="\/\.well-known\/security\.txt"/);
  }
  assert.match(privacy, /No identity profile or model-content history/);
  assert.match(privacy, /Payment deduplication markers and revenue records/);
  assert.match(privacy, /Funding uses Monero, on-chain Bitcoin, or Bitcoin Lightning/);
  assert.match(privacy, /Payment deduplication markers are retained to prevent duplicate credit/);
  assert.doesNotMatch(privacy, /Payment activity reaches|scrubbed outbox tombstones|Logical scrubbing|SQLite pages|WAL files/);
  assert.match(privacy, /No retained prompt or model-response content/);
  assert.match(privacy, /approximately every four hours/);
  assert.match(privacy, /about 14 days/);
  assert.match(privacy, /planned policy for encrypted off-box copies is automatic deletion after approximately 90 days from upload/);
  assert.match(terms, /Possession is authority/);
  assert.match(terms, /credits the first qualifying payment it detects/);
  assert.match(terms, /available payment methods, limits, funding fee, confirmation requirements/);
  assert.match(terms, /Before a formal dispute/);
  assert.match(terms, /severability, non-waiver, assignment with a service transfer/);
  assert.doesNotMatch(terms, /\bexperimental\b/i);
  assert.doesNotMatch(terms, /final terms|proposed aggregate|intentionally unset/i);
  assert.doesNotMatch(privacy, /needs a final|must be verified|receive counsel review/i);
});
