# M17 plan: bounded USDA branded-label gap-fill

Precondition: M16 committed (`a1e6604`), tree clean. Scope chosen by the user (2026-10-13): "bounded gap-fill wiring".
Local only: no deploy, no remote D1, no live USDA/OFF call (tests use mocked HTTP and the M16 captures). No contract or
schema change, no second nutrient basis.

## Design (decided)
- Trigger: after the existing search loop, ONLY for the exact-GTIN Branded match (a deduped food whose GTIN is in
  `query.gtins`; the first one if several), and ONLY when that record has no usable basis (`basis === null`) or has no
  protein (no `protein` observation in ANY state and `amounts.proteinG === null`; an invalid/trace protein row
  already takes the key, so no call).
- At most ONE detail request per lookup: `GET https://api.nal.usda.gov/fdc/v1/food/{fdcId}?format=full`, key in the
  `x-api-key` header only, reserved with `budget.reserve(1)` (denied => no call). Worst case 2 GTIN searches + 1 detail
  = 3 = `MAX_CALLS_PER_PRODUCT`; no budget constant changes.
- Detail accepted only if `fdcId` equals the requested id, `dataType === "Branded"`, and the normalised `gtinUpc`
  equals the matched GTIN. Anything else (HTTP error, timeout, abort, invalid payload, size cap) => the search
  candidates are returned UNCHANGED (enrichment never makes a lookup worse or turns success into failure).
- Basis: when the search record had none, the detail `servingSizeUnit` decides it by the existing rule (g/grm =>
  per_100g, ml/mlt => per_100ml); otherwise the record stays without basis and no label value is used.
- Conversion: label values are per serving. Converted to the record basis only when `servingSize` is a finite positive
  number and its unit (g/grm or ml/mlt) matches the record basis kind (g <-> per_100g, ml <-> per_100ml):
  `per100 = label * 100 / servingSize`. Otherwise no label row is used.
- Precedence: label rows only ADD nutrient keys absent from the search rows. Existing search rows (present, zero,
  invalid, unmapped) are never replaced; legacy `amounts` are never filled from the label (the legacy ranker has no
  estimated tier).
- Provenance: converted rows keep the label evidence (`sourceNutrientId 'label:<key>'`, original value/unit) and carry
  `qualifier: 'approximate'` (label values are rounded per serving), which `rowsToDatums` already caps at `estimated`;
  note `label_per_serving_converted`.
- Units (fail closed): label `vitaminD` => `invalid`, note `label_unit_ambiguous` (IU vs mcg not evidenced). A value
  wrapper with own keys other than `value`: a `unit` key is accepted only if it normalises to the implied unit
  (mcg == ug), else `invalid` `label_unit_conflict`; any other extra key => `invalid` `label_wrapper_unrecognized`.

## Acceptance criteria
1. No detail call when: no exact-GTIN match; the match has a basis AND protein; budget denied; signal aborted.
2. Exactly one detail call when triggered; never a second, even if the first fails.
3. Detail failure/mismatch of any kind => candidates identical to the no-enrichment result.
4. Gap-filled rows: correct per-100 arithmetic on the captured almonds label (30 g serving), `approximate`, note, label
   provenance; resulting metric operands are `estimated`, never `verified`.
5. Search rows and legacy amounts unchanged; no key gets two rows.
6. Basis-unknown search record + detail with g/ml => basis set by the same rule; detail without g/ml => unchanged.
7. Vitamin D and embedded-unit cases fail closed as above.
8. No change to `nutrition_pending` / `no_nutrition_match` / `partial_nutrition` behaviour; full suites, typecheck pass.
9. No live network in tests; API key never logged or put in a URL.

## Evidence status
Fixture-verified only: the label shape and the serving size come from the real U1 capture (almonds fdc 2642417). No real
record has been observed where the search result lacks protein or basis while the detail label has it, so the
real-world hit rate of this enrichment is UNPROVEN.

## Known risks carried forward
- Legacy ranker reports `nutrition_pending` for matched-but-unreadable records; the metric engine reports
  `no_nutrition_match` (M16 QA L4). M17 does not depend on it; not changed.
- OFF mg/ug unit fields remain fail-closed (M16).

## Implementation outcome
- `usda.ts`: `USDA_DETAIL_URL`, `needsUsdaDetail` (no basis, or no protein row of ANY state and `amounts.proteinG` null),
  pure `gapFillUsdaFood(food, detailBody)`, one detail call in `lookup` (reservation in try/catch: a throw = denied).
- `nutrient-map.ts`: label `vitaminD` => `invalid` `label_unit_ambiguous`; wrapper unit rules (`label_unit_conflict`,
  `label_wrapper_unrecognized`; an unrecognized key wins over a `unit` key).
- Decisions settled in QA round 1 (Opus, key 783370f9dfa4, FAIL): when the basis comes from the detail, every key with a
  non-null legacy search amount counts as taken (a label value never shadows a search value; M1). Converted amounts must
  pass a per-100 plausibility check reusing the `sanitiseAmounts` limits (g <= 1000, kcal <= 5000, mg <= 1e7; ug <= 1e10;
  always < 1e300; a `present` row must stay > 0 after conversion, QA round 2 L1-b IEEE underflow) else `invalid`
  `label_converted_implausible` (L1). Basis is set from the detail even when no label row is
  added (D-b, accepted). `usda.ts` mirrors the private `LEGACY_KEYS` of `domain/metric-ranking.ts` in `LEGACY_FIELD_KEYS`.
- Tests: `worker/test/unit/providers/nutrition/usda-detail.test.ts`; fixture `worker/test/fixtures/m17-usda-detail.json`
  (trimmed, values exact, from the M16 U1 capture). Mocked HTTP only; no new external requests in M17.
