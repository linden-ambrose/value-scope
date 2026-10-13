# M16 bounded real-source evidence (read-only)

Date 2026-10-13. Cap 5 USDA + 5 OFF; used **USDA 3, OFF 4**, all HTTP 200, no retries, no redirects, sequential. The USDA key
was sent only as the `X-Api-Key` header; OFF got no credential and a User-Agent naming the app. No URL with a key was logged.
Fixture: `worker/test/fixtures/m16-provider-evidence.json` (USDA public domain; OFF keys/units/quantity only, no values).
Raw responses stayed in the session scratchpad. No Bright Data, Amazon or paid call.

| Req | Endpoint | Establishes |
|---|---|---|
| U1 | USDA `GET /fdc/v1/food/2642417?format=full` | Branded almonds: `servingSize 30 GRM`, `householdServingFullText "1/4 cup"`, `packageWeight "6 oz/170 g"`; `labelNutrients` are per serving and carry NO unit field (values consistent with per-100 g x 0.3, e.g. potassium 467 mg x 0.3 = 140); detail `foodNutrients` nest `nutrient.id` and use `amount` |
| U2 | USDA `GET /fdc/v1/foods/search` Branded | Orange juice fdcId 2133897: `servingSize 240 ml` (`servingSizeUnit ml`), nutrients per 100 ml: kcal 46, potassium 188 mg, sodium 0.0 mg (verified zero) |
| U3 | USDA `GET /fdc/v1/foods/search` SR Legacy | Pumpkin seeds fdcId 170556 (mineral-rich): magnesium 592 mg, potassium 809 mg, phosphorus 1230 mg, sodium 7 mg, energy 559 kcal AND 2340 kJ, vitamin A IU and RAE, vitamin D IU and ug |
| O1 | OFF product 3274080005003 | Mineral water: no `proteins` key; `quantity 1500 ml`, `product_quantity_unit ml`; all `_unit` are `g`; `nutrition_data_per "100g"` although liquid |
| O2 | OFF product 5449000000996 | Cola: `product_quantity_unit ml`, serving "1 portion (330 ml)"; `_unit` g/kcal/kJ |
| O3, O4 | OFF supplements category (3 products), text search "magnesium tablets" (5 products) | No nutriment `_unit` other than g/kcal/kJ: **mg/ug unit-field semantics NOT established** |

## What this does and does not prove
- Real shapes confirmed for: branded per-serving labels, ml beverages on both sources, mineral-rich food, kJ+kcal pairs, IU/ug pairs.
- Evidence gaps (not fabricated): an OFF product with an mg/ug unit field; any real price or package-count evidence.
- No inference from titles, no salt-to-sodium, no IU conversion, no per-serving to per-package without evidence.

## What changed because of the evidence (local code, all tested)
- OFF 100 g / 100 ml basis: legacy priority kept (`proteins_100g`, then `proteins_serving` + serving quantity); NEW last
  fallthrough: `proteins_100g` absent or unreadable and the serving path unusable, but another legacy `*_100g` key and a known solid/liquid state => per_100g / per_100ml.
  Mineral water (sodium only among the seven legacy keys) is now per_100ml with nutrient rows on the same basis. A record with
  only non-legacy minerals (Ca/Mg) and no legacy key still has no usable basis.
- OFF mg/ug unit fields: still fail closed (`off_unit_not_grams`), because no real mg-unit product was observed.
- USDA branded `labelNutrients` (per serving, no unit field): pure mapper with a documented implied-unit table, tested on the
  captured almonds label in its real nested `{"value": n}` shape (QA D1: the first fixture had flattened it); NOT wired into the provider (the detail endpoint is an extra provider call per product; M17).
- Reference foods (Foundation / SR Legacy) parse through `parseUsdaReferenceFood` (per 100 g); the production provider still
  accepts Branded only.
- New reason `nutrition_pending` for a lookup that has not settled; settled `no_match` stays `no_nutrition_match`.

## Demonstrated ratios (real-source values, NO prices; `metrics-real-data.test.ts`, hand-checked)
| Ratio | Results |
|---|---|
| magnesium per sodium (mg/mg) | pumpkin seeds 592/7 = 84.57; spinach 92.9/111 = 0.837; almonds and orange juice: magnesium not reported -> unrankable |
| calories per gram protein (kcal/g, lower is better) | spinach 26.6/2.85 = 9.33; pumpkin seeds 559/30.2 = 18.51; almonds 567/20 = 28.35; orange juice 46/0.83 = 55.42 |
| potassium per calorie (mg/kcal) | spinach 21.88; orange juice 4.09; pumpkin seeds 1.45; almonds 0.82 |
| any price denominator | every item unrankable (`price_unavailable`), no number, notice `no_priced_products` |
| protein per net mass | every item `package_quantity_unverified` (no package size evidence) |
Demo mode serves these precomputed rankings (72 operand pairs, `web/src/fixtures/real-profiles.json`, drift-guarded by
`real-profiles-fixture.test.ts`; regenerate with `UPDATE_FIXTURES=1`).

## QA residuals (M16 QA round 1, Opus, key 6089660a0670)
- L3: vitamin D implied unit `mcg` is not evidenced (almonds label value is 0); older branded labels may use IU (40x). Must be
  checked against real data before M17 wires the label mapper.
- L4: matched-but-unreadable records: the legacy ranker reports `nutrition_pending`, the metric engine `no_nutrition_match`
  (metric behaviour is the specified one; legacy predates M16).
- L5: an OFF record with an unreadable `proteins_100g` (e.g. -3) and another legacy `_100g` key is now per_100g with protein
  null (previously rejected entirely); the invalid protein row suppresses the legacy protein, so no wrong value is shown.
