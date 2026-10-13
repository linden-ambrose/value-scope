# M13 data foundation: nutrient, price and quantity measures (code: `worker/src/domain/{measures,metrics}.ts`)

Status: pure, additive domain code with synthetic golden tests. It is **not wired** into any production path (queue
consumers, ranking, public API, UI): M6/M7 behaviour is unchanged. Persistence of arbitrary nutrients needs a migration
that has NOT been requested or applied (section 6).

## 1. Canonical datum (`NutrientDatum`)
| Field | Meaning |
|---|---|
| `nutrient` | stable id from `NUTRIENT_REGISTRY` (energy, protein, fat, saturated/trans fat, carbohydrate, sugar, added sugar, fiber, sodium, potassium, magnesium, calcium, iron, zinc, phosphorus, cholesterol, vitamins A/C/D/B12, folate, caffeine); canonical unit per nutrient (g, mg, ug or kcal) |
| `state` | `present`, `zero` (the source asserted a numeric 0), `missing` (not reported), `unavailable` (source says not available), `trace`, `invalid` (negative, NaN, wrong dimension, unit missing) |
| `value` | canonical-unit number, non-null ONLY for `present` and `zero` |
| `original` | the reported name, value and unit, preserved verbatim |
| `basis` | `per_100g`, `per_100ml`, `per_serving` (serving mass or volume) or `per_package` |
| `source`, `observedAt` | provenance and observation time, carried through every join |
| `verification` | `verified` > `unverified` > `estimated` (weakest rank last) |

Rules: unknown labels resolve to `null`, never guessed (`resolveNutrient`; parenthetical qualifiers are stripped only from an allow-list such as element symbols, unit tokens
and `D2 + D3`, so `Sodium (salt equivalent)`, `Fiber (soluble)` or `Fat (of which saturates)` resolve to null);
a unit-less datum is invalid; a unit written ANYWHERE in the label (NFKC-normalised: parentheses, brackets, full-width, `Energy-kj`, `Vitamin A, IU`,
`International Units`) must agree with the supplied unit (else `invalid`, `unit_conflict`); IU is never converted to mass; element symbols are accepted only on their own nutrient; bare `Folate` and `Vitamin A` are unresolved (only
DFE and RAE forms resolve), because folate and vitamin A labels denote different measures; `Vitamin D3` still resolves to
`vitamin_d` (known residual: a D3-only value is read as the vitamin D total); `iu` is never
converted; energy converts kJ to kcal by the explicit constant 4.184 and never to or from mass; mass and volume are never
mixed; micro-gram factors are exact; sodium is not salt.

## 2. Package totals (`amountForPackage`)
`per_100g` times net mass / 100; `per_100ml` times net volume / 100; `per_serving` times servings per package (the stated servings per package is itself multiplied by a verified pack count
when the packaging has more than one unit; or net mass divided by the stated serving mass, or net volume divided by the
serving volume); `per_package` as stated. A per-serving value is never turned into a per-package
value without servings evidence; pack count is never multiplied in silently; typed refusals: `basis_unknown`,
`serving_size_missing`, `servings_per_package_missing`, `net_quantity_missing`, `pack_count_unverified`,
`mass_volume_mismatch`, `datum_not_present`.

## 3. Price (`PriceDatum`)
Integer minor units with an exponent (0 to 4), an ISO-4217-shaped currency that stays attached to every result (no FX,
no USD assumption), a basis (`per_item` and `per_package` are the whole-offer price; `per_unit` is multiplied by its pack
count ONLY when that count equals the packaging pack count and the count is 1 or verified: a mismatch is
`incompatible_basis` (`pack_count_mismatch`), an unverified count is `insufficient_data` (`pack_count_unverified`)), source and verification. `pricePerMass` returns minor units per 100 g or per 1000 g only when a net mass is
supported. Price and nutrition evidence stay separate datums joined by the caller; a record for a different pack or variant
is not joined by this module.

## 4. Metrics (`evaluateMetric`)
A `MetricSpec` is numerator operand, denominator operand, `direction` (higher or lower is better, separate from the
value), optional display scale and `requireVerified`. Outcomes: `computable` (unrounded value, units, currency,
per-operand states and verification), `insufficient_data` (lists the missing operands), `zero_denominator`,
`incompatible_basis`, `unverifiable`, `invalid_input`. Two usable nutrients on different bases with no net quantity are `insufficient_data` (net quantity missing), not
`incompatible_basis`; genuine mass/volume mismatches stay `incompatible_basis`. When several data exist for one nutrient the
first COMPUTABLE one is used (usable first, stronger verification next). Absent information is never zero; zero denominators are never
infinity; a present zero numerator is a computable 0. The outcome verification is the weakest of ONLY the operands the
metric uses, so a verified protein datum keeps a protein metric verified even if magnesium data is unverified.
`compareOutcomes`/`rankOutcomes` order on unrounded values (computable first, ties by item id, then input position),
and `roundForDisplay` rounds half-up after comparison.

Built-in specs and golden results (synthetic, hand-checked in `golden.test.ts`): calories per protein 200 kcal / 20 g =
10 kcal/g (lower is better); magnesium per dollar 100 mg x 60 servings = 6000 mg for $24.00 = 250 mg per dollar;
magnesium per sodium 50 mg / 10 mg = 5 on one basis, and mixed bases only via package totals (1500 mg / 60 mg = 25);
fiber per calorie 5 g / 400 kcal = 0.0125 (also from 1673.6 kJ); potassium per sodium 400 / 100 = 4; price per 100 g
$12.99 over 454 g = 2.8612; protein per dollar 20 g/100 g over 500 g for $20.00 = 5, matching the existing
`proteinPerDollar` to 1e-12 on five existing examples.

## 5. Compatibility and documented differences from the protein path
There are no plausibility caps in the engine (for example a nutrient above 100 g per 100 g would still compute, and
`calorie` is read as kcal by the US label convention): a ranking layer must keep its own sanity bounds.
`computeTotalProtein`, `proteinPerDollar`, `ProteinMetrics`, `ItemVerification.allVerified` and every public type are
untouched. Differences the ranking layer must keep owning: a present zero protein is a computable 0 here (the old function
refuses with `protein_zero`), and the old 100 g/$ plausibility ceiling and protein plausibility caps are not in the
engine. The public `allVerified` stays all-or-nothing; operand-specific verified labels are an M14 contract change.

## 6. Unresolved decision: persistence of arbitrary nutrients (migration 0003, NOT applied)
Gap: `nutrition_records` and `NutrientAmounts` hold exactly seven nutrients, and the USDA/OFF mappers drop the rest.
Proposed additive migration (exact SQL for review):

```sql
CREATE TABLE nutrition_nutrients (
  nutrition_id   TEXT NOT NULL REFERENCES nutrition_records(nutrition_id) DEFERRABLE INITIALLY DEFERRED,
  nutrient_id    TEXT NOT NULL CHECK (nutrient_id IN (/* the registry ids */)),
  state          TEXT NOT NULL CHECK (state IN ('present','zero','trace','unavailable','invalid')), -- 'missing' = no row
  amount         REAL CHECK (amount IS NULL OR amount >= 0),                                         -- canonical unit
  unit           TEXT NOT NULL CHECK (unit IN ('g','mg','ug','kcal')),
  original_name  TEXT, original_value REAL, original_unit TEXT,
  PRIMARY KEY (nutrition_id, nutrient_id),
  CHECK ((state IN ('present','zero')) = (amount IS NOT NULL))
) WITHOUT ROWID;
```
Compatibility: the seven legacy columns stay authoritative for current readers; a backfill is an idempotent
`INSERT ... SELECT` from them; new writers dual-write during a transition; basis stays at record level (one basis per
record, as today). Retention: rows follow `nutrition_records` (the monthly nutrition prune is still policy-only).
Alternatives: a JSON column (weak constraints, no index) or more fixed columns (does not scale). Verification per datum
would derive from the match confidence and the source basis; it is not stored per nutrient. A bounded read-only USDA/OFF
sample would fix the nutrient-id mapping before the mapper change.

## 7. What works now and what does not
Works (as pure code, on caller-built inputs): the five requested example ratios plus potassium/sodium and protein per
dollar, per-serving versus per-100 g versus per-package, pack mismatch, non-USD labelling, missing versus zero versus trace.
Not supported yet: storing or reading nutrients beyond the seven, provider mapping of micronutrients, operand-specific
public verification labels, user-defined metrics, any UI or API exposure. Bright Data launch blockers and the 5,000
free-record uncertainty are unchanged (the advertised allowance is not a verified no-overage guarantee).
