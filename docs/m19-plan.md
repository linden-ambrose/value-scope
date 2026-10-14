# M19: marketplace identity and price-refusal proof (local only)

**Status: COMPLETE within a reduced scope** (refusal-only marketplace identity and price-metrics proof; user decision).
Nutrient-per-price rankings are NOT demonstrated.

Precondition: M18 committed (`c2507be`), tree clean. Live GLiDE routing available. Zero Bright Data/Amazon/paid calls,
no USDA/OFF calls (M18 captures reused), no migration, no contract change, no deploy. `SCRAPING_ENABLED="false"`,
`LIVE_TRANSPORT_WIRED=false`, `PRUNE_APPLY` unset. Missing-vs-invalid semantics untouched (user decision).

## Authentic price evidence: NOT available => real-price E2E is UNVERIFIED
- The only real marketplace data is `.cache/brightdata_amazon.sqlite3` (Python prototype, 1 snapshot, 2026-10-06,
  query "protein powder", 193 search-result items, 163 with a price). Field census (counts only, read-only, not opened
  by any test): no `gtin`/`upc`/`ean`/`barcode` and no structured size/weight/count field on any item; package size
  exists only in titles. A join to authentic nutrition would need name similarity, which M19 does not use as join evidence.
- New marketplace evidence needs a live Bright Data call, blocked by the billing gate (U22, U23, U25, U26 and
  account-specific zero-overage protection unverified). A consolidated pilot request is in the final report; no call made.
- Therefore every price, currency, observed time, listing id, title and GTIN-to-listing link below is SYNTHETIC,
  labelled as such in fixtures, tests and docs. Nutrition is AUTHENTIC (M18 USDA captures).

## Outcome in one paragraph
Identity, price handling and refusals work end to end on the real code path with SYNTHETIC listings and AUTHENTIC
nutrition. Nutrient-per-price metrics are NOT demonstrated with a number: no evidenced package-quantity source exists.
Title-derived package sizes were implemented and removed after three Opus QA rounds found wrong ranked values (per-piece
sizes, nutrient doses, fractions such as "1/2 lb", multipacks); by user decision the normaliser derives no packaging
from titles. Every package-dependent metric is therefore unrankable with an explicit reason, never a synthesized
quantity. The M19 central criterion (authentic price + package evidence joined to authentic nutrition, >= 2 ranked
price metrics) is NOT met; real-price E2E is UNVERIFIED.

## Gap audit (state at M19 start, and after)
| Piece | State |
|---|---|
| GTIN normalisation, check digit, leading zeros (`domain/gtin.ts`) | works (unchanged) |
| Listing identity (ASIN = listing key; `product_identifiers`), exact-GTIN nutrition match (`barcode_exact`) | works (unchanged) |
| Price fields: amount minor, currency, observed_at, state, snapshot provenance (`products.latest_*`) | works (unchanged) |
| Pack count / net quantity / servings resolvers (`domain/packaging.ts`) | works (unchanged), but no input reaches them |
| Metric engine: price + package operands, currency mismatch, expired/out-of-stock, weakest-of verification | works (unchanged) |
| Package quantity source | MISSING before and after M19: the normaliser emits `MISSING_PACKAGING` (title sizes rejected as unsafe; no structured package field is evidenced in any real payload) |
| End-to-end listing -> ingest -> nutrition -> metrics proof | ADDED (`worker/test/workers/stages/m19-price-e2e.test.ts`) |
| Shipping / tax / discount scope | not modelled: price = listing final price, scope unknown |

## Field sources (demo)
| Field | Source |
|---|---|
| nutrients, basis, units, fdcId, GTIN of the nutrition record | AUTHENTIC USDA (worker/test/fixtures/m18-usda-evidence.json) |
| listing ASIN, title, price, currency, observed time, availability, GTIN on the listing | SYNTHETIC Bright Data-shaped snapshot |
| package size / pack count | none (titles are not used; no structured field) |

## Acceptance cases (as delivered)
1. Normaliser: no listing gets packaging from its title; QA-failure titles and formerly accepted simple sizes are tested
   to yield no cue and no net quantity through the real resolvers. Title nutrient claims never populate nutrition.
2. E2E: real Bright Data adapter over a fake transport serving the synthetic snapshot -> real trigger/ingest -> nutrition
   consumer with the real USDA adapter over M18 captures -> local D1 -> public metrics endpoint.
3. Metrics: magnesium/sodium ranked (package-free, verified); magnesium/price, potassium/price and price/magnesium in
   both directions return no ranked item, each priced and matched listing carrying an explicit reason
   (`package_quantity_unverified`, or the missing-nutrient reason when that applies first).
4. Refusals: listing without GTIN and invalid-check-digit GTIN get no barcode join; same-GTIN listings stay separate
   products with their own prices; EUR => `incomparable_currency`; stale and missing price => `price_unavailable`
   (missing stored as null, not 0); zero denominator; IU record 2507022 never ranked.
5. Verification: nothing package-dependent is ranked; a synthetic offer's price operand would carry provider-shape
   verification only, which proves the pipeline, not a real price. Every demo artefact carries a SYNTHETIC label.
6. Focused tests, typecheck, one full worker suite.

## Demo (SYNTHETIC prices, AUTHENTIC nutrition; no network)
Run: `cd worker && npx vitest run test/workers/stages/m19-price-e2e.test.ts` (9 tests; all local, no network). Snapshot guard
`worker/test/fixtures/m19-price-metrics.json` (`_label` SYNTHETIC). Regenerate: `VITE_UPDATE_FIXTURES=1 npx vitest run
test/workers/stages/m19-price-e2e.test.ts`, copy the JSON after `M19SNAPSHOT:` on the failing line into that file, rerun without the variable.

| Metric | Result |
|---|---|
| magnesium / sodium (mg per mg) | ranked, verified: SYN01, SYN08 = 3.33 (10/3); SYN02, SYN10, SYN13 = 1.67 (15/9); unrankable: SYN03, SYN11 zero_denominator (sodium 0); SYN04, SYN05 (IU record), SYN09, SYN12 missing_numerator (no magnesium reported); SYN06/SYN07 no_nutrition_match |
| magnesium / price, potassium / price, price / magnesium (both directions) | 0 ranked of 13; priced matched listings `package_quantity_unverified` (or missing nutrient first); SYN10 EUR incomparable_currency; SYN11 stale and SYN12 no price price_unavailable; SYN06/SYN07 no_nutrition_match; SYN05 (IU record) never ranked |

## Identity caveat (QA round 1, D2)
"Not joined by name" holds for this demo, not as a code guarantee: production still sends a USDA/OFF title query for a
listing without a valid GTIN, and `classifyConfidence` (domain/matching.ts) can return a `fuzzy_title_brand` match at
medium/high confidence, which the metric engine uses (only `low` is excluded) and shows as unverified. The synthetic
SYN06/SYN07 titles simply score below the threshold. Unchanged in M19 (pre-existing matching design).
Fuzzy title matches can NEVER produce verified nutrition: only `barcode_exact` with equal GTINs is classified
`verified` (domain/matching.ts `classifyConfidence`); `fuzzy_title_brand` tops out at `high`, and the metric engine labels
nutrition `verified` only for a verified, `verified`-confidence match (domain/metric-ranking.ts). A fuzzy match is at best
an unverified operand.

## Package-quantity policy (user decision after QA round 3)
- Titles are never used for package quantities. Rejected after review: per-piece sizes ("12 Count, 1.76 oz"),
  nutrient amounts ("21g Protein", "Melatonin 10mg"), fractions ("1/2 lb"), multipack wordings ("Bottle of 24",
  "(24)"), kitchen measures ("2 tbsp"), prepared amounts ("Makes 8 Quarts").
- Structured package fields would be preferred, but none is mapped: no real payload evidences their names. Adding them
  needs real product-level evidence (gated Bright Data product data) and a review.
- Title nutrient claims never populate nutrition measurements (`embeddedNutrition` reads only a structured container).
- Missing-vs-invalid handling, nutrient identity matching and public contracts unchanged.

## Remaining gaps
- No package-quantity source => no nutrient-per-price ranking for any listing (real or synthetic).
- No authentic marketplace price joinable to nutrition; real-price E2E UNVERIFIED; Bright Data U22, U23, U25, U26 and
  zero-overage protection unresolved; `SCRAPING_ENABLED="false"`, `LIVE_TRANSPORT_WIRED=false`.
- Shipping/tax/discount scope not modelled.

## Closeout: scope and limitations
- Proves: marketplace identity (exact GTIN, check digit, leading zeros, same-GTIN listings as separate products with
  independent prices), synthetic price handling, refusal behaviour (currency, stale, missing price; no package source),
  and nutrient-only ranking on verified nutrition.
- Does NOT demonstrate a successful nutrient-per-price ranking: every such metric is unrankable with an explicit reason.
- All marketplace listings and prices are SYNTHETIC (test fixtures only; imported by tests, never by production code).
- Nutrition is AUTHENTIC USDA data captured in M18.
- Real-price end-to-end behaviour is UNVERIFIED.
- Structured package-size evidence is unavailable; titles are never used for package size.
- Bright Data billing safeguards U22, U23, U25, U26 and zero-overage protection remain unresolved.
- `SCRAPING_ENABLED` and `LIVE_TRANSPORT_WIRED` remain disabled.
- No live provider call (Bright Data, Amazon, USDA, OFF) was made during M19 or its closeout.
