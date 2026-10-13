# M14: generalized nutrient storage, mappers and metric engine

Local only. Migration `0003` is NOT applied to any remote D1. Nothing here is imported by a production request or queue
path (the ingest/provider wiring needs `NutritionFacts`, a shared contract; deliberately left for the next milestone).

## 1. Storage (`worker/migrations/0003_nutrition_nutrients.sql`, `worker/src/db/nutrient-rows.ts`)
One additive table, `nutrition_nutrients` (WITHOUT ROWID, PK `(nutrition_id, nutrient_key)`, deferred FK to
`nutrition_records`) and index `(nutrient_key, state, nutrition_id)`. No existing table touched; no backfill.
Forward-fix rollback: `DROP TABLE nutrition_nutrients`.
- `nutrient_key`: registry id or `unmapped:<source>:<id>` (no fixed id list: unknown nutrients are representable).
- `state`: `present` (amount > 0), `zero` (verified 0), `trace`, `unavailable`, `invalid` (rejected / incompatible, reason in
  `note`), `unmapped` (provider nutrient with no registry id). **Absent row = not reported.**
- Canonical `amount`/`unit` (g, mg, ug, kcal) only for present/zero; `source_nutrient_id`, `original_name/value/unit` kept for
  audit; `qualifier` `approximate` (provider `~`); `record_fetched_at` copied from the parent in the same statement.
- Basis and serving/package quantity evidence stay on `nutrition_records` (one basis per record).
- Writer: `writeNutrientRows` = one `db.batch` (DELETE + multi-row INSERT..SELECT, 8 rows / 81 parameters per statement, max
  64 rows), validated first; missing parent => `DbError('constraint')`. `nutrientRowStatements` lets a future writer join the
  record upsert's batch.
- Reader: `readNutrientRows` = one statement. Table rows win per key; the seven legacy columns fill keys without a table row
  (NULL = no row, 0 = zero); table rows whose `record_fetched_at` differs from the parent are STALE and ignored
  (`stale: true`). Known limit: a refresh with an identical `fetched_at` value is not detected.
- Legacy columns stay authoritative for existing readers/writers; nutrition prune remains policy-only.
- Query plans: by id = primary key; by nutrient = `idx_nutrition_nutrients_key`; no scans (tested).

## 2. Source mapping (`worker/src/providers/nutrition/nutrient-map.ts`)
Pure functions keyed on provider ids/keys (never display names), evidence in `docs/m14-source-validation.md`:
`mapUsdaNutrients`, `mapOffNutriments`, `chooseOffBasisSuffix`, `rowsToDatums`. IU is never converted (invalid row);
folate total/food kept `unmapped` (only DFE maps); kJ -> kcal with the original kept and one energy row per record; OFF
non-gram units fail closed; OFF string values accept plain `.` decimals only; salt is never sodium.

## 3. Metric engine (`worker/src/domain/metric-engine.ts`)
Typed AST (nutrient, price, net_mass, net_volume, const, sum of 2-4, scale), depth <= 4, <= 16 nodes, `parseMetricSpec` for
untrusted JSON, no eval. Dimensional analysis; no FX; per-package price only with verified pack conversion; typed outcomes
(computable / insufficient_data / zero_denominator / incompatible_basis / incomparable_currency / unverifiable /
invalid_input) each with operand trace (source, basis, verification, observedAt); verification is the weakest of the operands
used; ordering on raw precision with direction held separately; deterministic ties; unrankable items in a separate list;
rounding only in `displayValue`.

Golden examples (hand-checked): magnesium/USD 100 mg x 60 servings, $24 = 250 mg per $; magnesium/sodium; calories per g
protein 200 kcal / 20 g = 10 (lower is better); potassium per calorie; the seven M13 built-ins reproduce to 1e-12.

## 4. Unsupported / next
Ingest wiring and the public API/UI (contract additions), per-metric verified labels on the wire, OFF mg/ug-unit products
(needs a real sample), per-100 g vs per-100 ml for beverages from `product_quantity_unit`, USDA `labelNutrients`. Bright
Data blockers are unchanged and untouched; the advertised 5,000 free records are not a no-overage guarantee.
