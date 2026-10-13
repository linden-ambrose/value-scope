# M16 plan: real nutrition validation, operand-level verification, working demonstration

Precondition: M15 committed (`ef3bd0b`), tree clean. Local only: no remote D1/migration, deploy, queue, Bright Data,
marketplace or paid call. `SCRAPING_ENABLED="false"`, `LIVE_TRANSPORT_WIRED=false`, `PRUNE_APPLY` unset.

## Gap inventory (shortest critical path)
| Gap | Evidence | Plan |
|---|---|---|
| OFF 100 g/ml basis is gated on `proteins_100g` | mineral water has no protein key | generalise gate to any legacy `_100g` key (productState still required) |
| Per-100 ml beverages | OFF `product_quantity_unit: ml`; USDA branded `servingSizeUnit: ml` | known units only; unknown stays unmapped |
| Branded per-serving `labelNutrients` | detail endpoint only, no unit field | pure mapper with documented implied units; NOT wired to fetch (extra paid-quota call) |
| mg/ug OFF unit fields | not observed in 4 OFF requests | stay fail-closed, documented gap |
| Pending vs missing nutrition | lookup in progress looked like no match | new reason `nutrition_pending` (additive) |
| Operand-level verification | already per operand on the M15 metric wire | audit legacy "Verified" wording; no new wire shape |
| Authentic demonstration | demo used synthetic values | real-source-derived demo profiles, no prices, drift-guarded fixture |

## Owners
Overseer: evidence requests, contract (`nutrition_pending`), docs. nutrition-developer: mappers, reason, real-source
end-to-end tests, demo fixture generator. frontend-developer: demo wiring, copy, pending state. One independent QA.
