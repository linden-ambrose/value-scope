# M14 bounded USDA / Open Food Facts validation (read-only)

Date: 2026-10-13. **HTTP calls: USDA 3 of 5, OFF 3 of 5** (sequential, no retries, no redirect following, no pagination, one
script; all returned 200). No upload, no ingestion, no other service. USDA key sent only as the `X-Api-Key` header to
`api.nal.usda.gov`; OFF got no credential. Raw responses were kept only in the session scratchpad; the repo holds a minimized
evidence file: `worker/test/fixtures/m14-provider-evidence.json` (USDA ids/units/values are public domain; OFF keys, units and
modifiers only, **no OFF values**, because ODbL redistribution of data is not assumed).

OFF identification: User-Agent names the app and purpose but carries no contact address. OFF guidance asks for one; add a
project contact at the composition root before any recurring use.

## Requests
| # | Endpoint | Criteria | Result |
|---|---|---|---|
| U1 | USDA `GET /fdc/v1/foods/search` | `query=almonds` Branded, pageSize 2 | 200, fdcId 2642417 |
| U2 | USDA `GET /fdc/v1/foods/search` | `query=spinach raw` Foundation, pageSize 1 | 200, fdcId 1999632 |
| U3 | USDA `GET /fdc/v1/foods/search` | `query=bananas raw` SR Legacy, pageSize 1 | 200, fdcId 173944 |
| O1-O3 | OFF `GET /api/v2/product/{code}.json?fields=...` | 3017620422003, 5449000000996, 3274080005003 | 200 each |

## Observed identifiers and units vs the M13 mapping
| Finding | Evidence | Status |
|---|---|---|
| USDA unit names vary in case (`G`, `MG`, `UG`, `KCAL`, `kJ`, `IU`) | all three foods | handled: M13 unit parser is case-insensitive; mapper keys on nutrientId |
| Energy ids differ by data type: Branded 1008 kcal; Foundation only 2047/2048 (Atwater, kcal); SR Legacy has 1008 kcal AND 1062 kJ | U1/U2/U3 | mapped (kJ converted with 4.184, original kept; kcal id preferred, never double counted) |
| Vitamin D: 1114 (ug) vs 1110 (IU, name "Vitamin D (D2 + D3), International Units") | U3 | IU row is `invalid` (`unit_not_convertible`), never converted |
| Vitamin A: 1106 RAE (ug) vs 1104 IU | U3 | same; only RAE is a verified amount |
| Folate: Foundation reports only 1177 "Folate, total"; SR reports 1190 DFE, 1187 food, 1177 total, 1186 folic acid | U2/U3 | only 1190 maps to `folate`; 1177/1187 kept as `unmapped` rows (different measures) |
| Branded sodium/vit D `0.0` | U1 | verified zero, not missing |
| Foundation/SR have no servingSize; basis is implicitly per 100 g | U2/U3 | unchanged: legacy adapter bases on `servingSizeUnit` only for Branded |
| OFF: every nutrient is grams per basis with a `<key>_unit` (g, kJ, kcal); minerals (magnesium, potassium, calcium, sodium) are in g | O1-O3 | mapper reads `_unit` and FAILS CLOSED on non-g mass units (mg/ug are 'invalid' off_unit_not_grams, never honoured or converted; IU never converted). OFF string values: only plain decimals with '.' are accepted; ',' or other separator ambiguity is 'invalid' ambiguous_separator. The bare '' suffix has no basis: callers pass basis kind 'unknown'. Legacy mapper assumed sodium=g and ignored `_unit` (not observed wrong, but unverified for mg-unit products) |
| OFF `energy`/`energy_100g` is kJ; `energy-kcal_100g` is kcal | O1/O2 | mapped |
| OFF `salt` is separate from `sodium` | O1-O3 | no salt-to-sodium inference |
| OFF `_modifier: "~"` marks approximate values (sodium, kcal, added sugars) | O1/O2 | `qualifier = approximate` |
| **Legacy OFF selector gates the basis on `proteins_100g`**; the mineral-water product has no protein key at all | O3 | real defect for non-protein metrics; new `chooseOffBasisSuffix` (any mapped `_100g` key); legacy selector untouched |
| OFF `nutrition_data_per: "100g"` for a beverage (330 ml serving) | O2 | unresolved from this sample: per-100 g vs per-100 ml is decided by `product_quantity_unit`, which this sample did not request; the legacy `offProductState` logic still applies and unknown stays `basis_unknown` |

Never inferred: no nutrition from titles, no salt-to-sodium, no IU conversion, no folate DFE from total folate.
Live provider calls beyond this bound need new permission.
