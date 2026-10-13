# M18: bounded real-data ingestion and multi-metric comparison proof (local only)

Precondition: M17 committed (`7b867f7`), tree clean. `FOODDATA_API_KEY` present in the session (value never read).
No deploy, remote D1, queue publish, Bright Data, OFF request or price data. `SCRAPING_ENABLED="false"`,
`LIVE_TRANSPORT_WIRED=false`, `PRUNE_APPLY` unset.

## Evidence (fresh, 2026-10-13): USDA 3 of 5, OFF 0 of 5
`worker/test/fixtures/m18-usda-evidence.json` (USDA public domain; search food objects verbatim, envelope dropped).

| Req | Request | Status | Used for |
|---|---|---|---|
| R1 | `GET /fdc/v1/foods/search` Branded, query "pumpkin seeds", pageSize 10 | 200 | per_100g solids: protein, energy, sodium (incl. 0 and an implausible 4,190,000 mg), potassium, fiber; no magnesium; fdc 2507022 has `servingSizeUnit "IU"` (basis unknown) |
| R2 | same, query "magnesium" | 200 | per_100ml drinks: magnesium, sodium (incl. 0), potassium, energy (incl. 0), protein 0 |
| R3 | `GET /fdc/v1/food/2507022?format=full` | 200 | real M17 detail for the IU record: detail `servingSizeUnit` is also "IU" |

Existing evidence reused: M14/M16 USDA captures (almonds, orange juice, spinach, pumpkin seeds SR Legacy) are in the
M16 demo. OFF captures carry no values (ODbL decision M14/M16, kept), so OFF is not in this proof.

## Gap audit
No production code is unwired: queue consumer `handleNutritionLookup` -> real `createUsdaProvider` (incl. M17 detail
call) -> `persistLookupOutcomes` -> D1 `nutrition_nutrients` -> `materialiseSearch` -> `GET /api/searches/{id}/metrics`.
The gap is proof: no test drives that whole path with authentic records. M18 adds that test and a demo command; no
production change is planned. A production defect found by the test is reported, then fixed minimally.

## What is live, captured, simulated
- Live: only R1-R3 above, once, by the Overseer.
- Captured: the response bytes served offline by a fake `HttpClient` to the REAL adapter.
- Simulated: (a) the adapter sends a GTIN query; the fake transport answers with the captured text-query response that
  contains that GTIN (exact-GTIN selection is the adapter's own); (b) marketplace products (ids, titles, GTIN link)
  are synthetic scaffolding seeded in local D1, with NO price; (c) OFF answers "not found" (no OFF evidence used).

## Acceptance criteria
1. One test file drives the real consumer for >= 6 products whose GTINs are authentic (both bases, the IU record, the
   implausible-sodium record, a zero-sodium and a zero-energy record), local D1 only, no network.
2. The IU record triggers exactly one M17 detail request, served R3; it stays without basis (no guessed basis, no label
   rows) and is unrankable for nutrient metrics with an explicit reason.
3. Persisted D1 rows equal the authentic values in canonical units with basis, source `usda_fdc`, provenance ids.
4. >= 3 nutrition-only metrics through the public endpoint, each asserted per item (value or explicit reason):
   magnesium/sodium, energy/protein, potassium/energy (plus fiber/energy if supported), both sort directions.
   Zero denominator, missing operand (absent != zero), invalid (implausible) operand, and per_100g vs per_100ml
   behaviour asserted as the engine actually defines them. Operand-level verification shown; nothing estimated
   or unverified appears as verified.
5. A price metric (e.g. magnesium per USD) is unrankable with `price_unavailable`; no price is invented.
6. A drift-guarded JSON snapshot of the metric responses is generated (`UPDATE_FIXTURES=1`) for the web; a focused web
   test renders it without misleading "Verified" labels.
7. Demo command documented; worker typecheck, focused tests, one full worker suite (and web suite if web changes) pass.

## Demo
Reproduce (no network, local D1 only), from `worker/`:
`npx vitest run test/workers/queue/m18-real-e2e.test.ts` (12 tests). Snapshot: `web/src/fixtures/m18-e2e-metrics.json`, an exact drift guard
(the workers runtime has no filesystem, so regenerate with `VITE_UPDATE_FIXTURES=1 npx vitest run test/workers/queue/m18-real-e2e.test.ts`, which fails on
purpose with one `M18SNAPSHOT:{json}` line; write that JSON, indented, to the fixture path).
Run: 7 authentic records -> `handleNutritionLookup` -> real USDA adapter (8 fake-transport requests: 7 GTIN searches + 1 detail for 2507022) -> D1 -> public metrics route.

| Metric (best first) | Result per item (fdcId) |
|---|---|
| magnesium/sodium, higher | 2393360 = 10/3 = 3.333; 2665105 = 15/9 = 1.667; 2567324 `zero_denominator` (Na 0); 2608445, 2278349, 2507022 `missing_numerator`; 1882058 `missing_numerator`+`missing_denominator` (Na 4,190,000 mg dropped) |
| energy/protein, lower | 1882058 = 321/21.4 = 15.0; 2608445 = 450/25 = 18; drinks 2393360, 2665105, 2567324 `zero_denominator` (protein 0); 2278349 `missing_numerator` (no energy); 2507022 `incompatible_basis` |
| potassium/energy, higher | 2393360 = 12/4 = 3; 2665105 = 15/6 = 2.5; 2608445 = 932/450 = 2.071; 2278349 `missing_denominator`; 2567324, 1882058, 2507022 `missing_numerator` |
| fiber/energy, higher | 1882058 = 39.3/321 = 0.1224; 2393360 = 0.2/4 = 0.05; 2608445 = 0/450 = 0 (reported zero); 2278349 `missing_denominator`; 2507022 `incompatible_basis`; 2567324, 2665105 `missing_numerator` |
| protein/sodium, higher | 2608445 = 25/18; 2278349 `zero_denominator`; 1882058 `missing_denominator` (implausible Na not used) |
| magnesium/price | all 7 unrankable, `price_unavailable`, no value; notice `no_priced_products` |

Observations: per_100ml drinks and per_100g solids share one list for same-record ratios (each operand states its basis); every ranked
operand is `verified` / `usda_fdc`; the IU record keeps `basis_issue=unknown`, no nutrient rows, never ranked.

## Web check
`web/test/view/m18-e2e.test.tsx` renders every snapshot entry through the existing `MetricPanel` (digest mapped 1:1 back to
`MetricRankingResponse`; only identity fields such as productId are synthesized in the test). No web source change.

## Known limitations (not fixed in M18; would need an additive reason code = contract change)
- Invalid vs missing at the reason-code level: an implausible stored value (1882058 sodium 4,190,000 mg/100 g, persisted
  `present` from the provider and demoted to `invalid` by the metric plausibility check) is reported as
  `missing_numerator`/`missing_denominator`; only the API message says "(invalid)", and the web shows code-keyed copy, so
  the UI cannot tell "invalid" from "not reported". It is never ranked and never treated as zero.
- The IU record's reason depends on the metric (`incompatible_basis` for legacy-column operands such as energy/protein,
  `missing_numerator` for nutrient-row operands); both are explicit and never ranked.
- Unrankable rows show operand chips but no basis/amount; basis is shown on ranked rows only.
- Real-world coverage proven only for the 7 USDA branded records above; OFF is not exercised with values (ODbL decision).
- Not resolved by M18: unattended real ingestion and real price linkage (Bright Data U22, U23, U25, U26 and the
  no-paid-overage guarantee remain open; `SCRAPING_ENABLED="false"`, `LIVE_TRANSPORT_WIRED=false`).
