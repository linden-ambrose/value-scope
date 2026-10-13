# M15: nutrient-agnostic vertical slice (local)

Works locally against an in-process migrated D1 with mock transports; the live pipeline is NOT wired or exercised
(`SCRAPING_ENABLED=false`, `LIVE_TRANSPORT_WIRED=false`, no remote D1, no deploy). No marketplace price is real in any test.

## Data path
1. Providers (`usda.ts`, `off.ts`) attach `facts.nutrients` (additive `NutrientObservation[]`) from the M14 mappers, only on
   the SAME basis the legacy selector chose (unknown basis => none; OFF mineral-water without a protein key gets none,
   deliberately, so one record never mixes two bases). Legacy seven fields are unchanged.
2. `persistLookupOutcomes` writes the record + match + lookup batch as before, then ONE compensating second batch of exactly
   2 statements for the whole outcome set (`DELETE ... IN (...)` + one `INSERT ... json_each(?)` joined to the parent for
   `record_fetched_at`); <= 32 rows per record. If it fails the record stays valid and readers fall back to the legacy
   columns (merge/stale rules from M14). Reuse and no-match paths write no nutrient rows; two outcomes sharing one record are
   deduped; an invalid observation drops only that record's nutrients. The 45-statement ceiling is unchanged and the consumer's
   tail reservation is now 31 (persist worst case 18).
3. `readMetricInputs` (<= 4 statements for <= 100 products) + `buildMetricRanking` (domain, pure) over the M14 engine.

## Public API (additive, backwards compatible)
- `GET /api/metrics/registry` (static, ETag/304).
- `GET /api/searches/{id}/metrics?numerator=&denominator=&direction=&limit=`: whitelisted operands (registry nutrient ids,
  `price`, `net_mass_g`), two-operand ratio only, typed reasons, per-operand verification, weakest-operand verification,
  `results_truncated` notice when the search has more than 100 products (only the first 100 are considered), ETag over search version + query + body, `no-store`.
- `GET /api/products/{id}`: optional `nutrients` when table rows exist; `nutritionFacts` unchanged.
No expression language, no user code, no SQL from metric names.

## Semantics worth knowing
- An operand from a nutrition record is `verified` only when the match is verified AND not a listing panel / label
  extraction; `~` approximate values are `estimated`. A ratio carries the weakest verification of the operands used.
- Package-based metrics (price, per-package totals) need a stated pack count (above 1 it must be verified) and a net
  quantity or servings; with no net quantity they are refused with a typed reason, with an UNVERIFIED net quantity they are
  ranked and shown as unverified (same as the protein ranking).
- Zero denominator, missing operand, incompatible bases and non-USD prices yield unrankable items with reasons, never a number.
- Nutrient-to-nutrient ratios on one common basis need no price or package data.

## Web
`MetricPanel` (selectors from the registry, presets, direction, per-operand chips, "Not rankable" reasons). The bare word
"Verified" is not used; sample mode serves a synthetic registry/ranking and always shows
"Sample data: prices and rankings are synthetic."; live mode fabricates nothing.

## Not done
Live ingest of real provider traffic into this path, real marketplace prices/package quantities (Bright Data blockers
unchanged), arbitrary expressions (typed two-operand selector only; the M14 engine supports sums/scales internally),
per-100 ml beverage basis, OFF mg/ug-unit products (fail closed), pagination of the metric list, USDA labelNutrients.

## Residuals (QA round 2 and 3) - all fixed
- N1 fixed: nutrient plans dedupe over EVERY record-upserting plan (last wins); a last plan with no valid rows emits a DELETE-only group, `nutrientsWritten` is false for it.
- N2 fixed: the batched INSERT JSON parameter has a hard 60,000 UTF-8 byte bound (`BATCH_JSON_MAX_BYTES`), so the nutrient batch is at most 2 statements. Over budget: drop note, then originalName, then originalUnit, then clip sourceNutrientId to 40 code points; only if still over, drop whole rows (unmapped first, then highest key), reported as `truncatedRows` by `planNutrientRowsBatch` (never reached by 160 rows of maximum-length text).
- N3 fixed: `price_unavailable` copy is state-specific (missing, unreadable, out of stock or too old); `incomparable_currency` has its own copy and never says an absent price is a currency mismatch.
- Error swallow fixed: a `readNutrientRows` failure on the product route logs `http_product_nutrients_read_failed` ({route, DbError code} only) and omits `nutrients`.

## Closeout QA lows (key f0fd0df92370, qualified PASS; deferred to M16)
- Rows dropped by the 60,000-byte guard are counted (`truncatedRows`) but not logged or surfaced per outcome.
- The "160 rows still fit" comment overstates the margin for 80-char keys + multi-byte `sourceNutrientId`.
- A failed nutrient batch is swallowed without a diagnostic (compensation itself is correct).
- A throwing logger would fail the product route (not wrapped).
- TAIL 31 removes 2 statements of external-call headroom under the production limit 40; no consumer test runs at 40.
- No test asserts the incomparable_currency message text / web rendering.
