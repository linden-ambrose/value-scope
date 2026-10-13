# M13 plan: generalized nutrition and price data foundation (baseline HEAD 0dfde2e; M12 committed, tree clean)

Goal: a trustworthy base for ranking by ANY nutrient/price/quantity ratio (magnesium per dollar, magnesium/sodium,
fiber/calorie, price per 100 g, calories/protein), with protein per dollar as one instance. M13 is local only: no
deploy, no remote change, no migration, no contract change, no provider call, no new dependency. Gates unchanged:
`SCRAPING_ENABLED` "false", `LIVE_TRANSPORT_WIRED` false, `PRUNE_APPLY` absent.

## 1. Audit: what is already general and what is not

| Area | Evidence (path) | Verdict |
|---|---|---|
| Unit system | `worker/src/domain/units.ts` `UNIT_TABLE`: mass (mg to lb), volume, piece; mass and volume never mixed | general; **gap**: no micro-gram (`ug`) or energy units |
| Measurement basis | `packages/contracts/src/shared/nutrition.ts` `NutrientBasis` (`per_100g`, `per_100ml`, `per_serving`, `per_package`), `basisIssue` | general |
| Nutrient set | same file `NutrientAmounts`: exactly 7 fixed members (protein, calories, fat, carbs, fiber, sugar, sodium); D1 `nutrition_records` has the same 7 columns (`migrations/0001_init.sql`) | **blocker for arbitrary ratios**: magnesium, potassium, vitamins cannot be stored or read |
| Provider mapping | `providers/nutrition/usda.ts` (`NUTRIENT_IDS` = 6 nutrients + calories), `domain/nutrition.ts` `selectOffNutrition` (7 OFF keys) | **gap**: anything outside the 7 is dropped before storage |
| Package total | `domain/nutrition.ts` `computeTotalProtein` (F1 to F4) | logic is nutrient-agnostic but typed, named and gated for protein (`protein_*` reasons, plausibility caps) |
| Ratio metric | `proteinPerDollar`, `computeMetrics`, public `ProteinMetrics` | protein-specific; public contract fixed |
| Missing vs zero | `Field` states (`missing/ambiguous/unverified/verified`), nulls never coerced to 0 | good; **gap**: no `trace`/`unavailable`/`invalid` distinction per nutrient datum |
| Price | `internal/records.ts` `PriceObservation` (minor units + currency), `domain/ranking.ts` currency check | integer minor units only, one expected currency (`MaterialiseContext.expectedCurrency` is hard-coded "USD" in `queue/search-consumer.ts`); non-USD items become unrankable (`currency_mismatch`), never converted (correct); **gap**: no price basis (item/package/unit) or per-mass normalisation |
| Verification | `ItemVerification.allVerified` = nutrition && quantities && price && ranking | all-or-nothing, protein-shaped; **gap**: not operand-specific (a metric not using price cannot be "verified" without a price) |
| Public API/UI | `NutritionView.proteinGPerBasis`, `GetProductResponse.nutritionFacts` (7 members), UI labels "protein per dollar" | protein/USD-shaped (M6/M7 contract; not touched in M13) |
| Product/variant join | `nutrition_matches` one selected match per product with confidence; GTIN exact or fuzzy title+brand | usable; a pack-size mismatch is gated by packaging, not by the join |

## 2. Gap classification

| # | Gap | Class | Smallest remedy | In M13? |
|---|---|---|---|---|
| G1 | Only 7 nutrients are storable | **blocker** for magnesium/potassium/vitamin ratios | additive table `nutrition_nutrients(nutrition_id, nutrient_id, amount, unit, state, ...)` + provider mapping | **approval gate** (migration): not applied; exact design in `docs/m13-data-foundation.md` |
| G2 | No canonical datum (original value/unit, canonical value, state incl. trace/unavailable/invalid, per-datum verification) | blocker for correctness of arbitrary ratios | pure domain types + normaliser | yes (`domain/measures.ts`) |
| G3 | Unit set lacks `ug`, `kJ`; no energy conversion rule | blocker for vitamins and energy | explicit conversions in the new module | yes |
| G4 | Package-total logic exists only for protein | blocker for other nutrients | nutrient-agnostic `amountForPackage` with typed refusals | yes |
| G5 | No metric/operand model; only protein/dollar | blocker for arbitrary ratios | `MetricSpec`/`evaluateMetric` with typed outcomes, direction separate from value | yes (`domain/metrics.ts`) |
| G6 | Price has no basis or per-mass normalisation; currency labelled but single expected currency | gap | `PriceDatum` + `pricePerMass`, currency always attached | yes (pure) |
| G7 | Verification not operand-specific | gap | per-operand verification and weakest-of-used-operands | yes (pure; the public `allVerified` is untouched) |
| G8 | Public contract and UI are protein/USD-shaped | later | M14 contract design, additive | no |
| G9 | Real provider coverage of micronutrients unknown (USDA nutrient ids, OFF keys for magnesium etc.) | unknown | a tiny bounded read-only USDA/OFF sample | proposal only, not run |

## 3. Scope decision
Implement G2 to G7 as pure, additive, tested domain code with synthetic golden fixtures and a backward-compatibility test
against the existing protein-per-dollar functions. G1 needs a migration, so it stops at an approval gate (below); G8/G9 are
roadmap items.

## 4. Approval gate (not requested to be executed in M13)
A migration `0003` adding `nutrition_nutrients` is required before arbitrary nutrients can be persisted. Exact SQL,
compatibility and backfill notes are in `docs/m13-data-foundation.md` section 6. Alternatives: a JSON column on
`nutrition_records` (weaker constraints, harder to index) or widening the 7 fixed columns (does not scale). Recommendation:
the additive table. A single bounded read-only USDA or OFF sample would be useful before fixing the nutrient-id mapping.

## 5. Roadmap
M14: user-defined metric engine over the M13 primitives (public contract additions, per-metric verified labels, UI),
persistence migration `0003` if approved. M15: carefully bounded real provider validation (USDA/OFF sample first;
Bright Data remains blocked: its advertised 5,000 free records are NOT a verified no-overage guarantee, and U22, U23,
U25, U26, funding/no-overage protection, snapshot-download charging, U20, U1/U10, partial 200 and real concurrency stay open).
