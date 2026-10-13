# M14 plan: generalized nutrient storage, bounded source validation, metric engine

Precondition verified: M13 committed (`c9d120c`), tree clean at start. Local only; no remote D1 write, deploy, queue publish,
Bright Data or paid call. `SCRAPING_ENABLED=false`, `LIVE_TRANSPORT_WIRED=false`, `PRUNE_APPLY` unset.

## Scope and owners
| Task | Owner | Paths (new files only unless noted) |
|---|---|---|
| Shared row contract | Overseer | `worker/src/internal/nutrient-rows.ts`, `worker/test/fixtures/m14-provider-evidence.json` |
| A. Migration 0003 + D1 module | data-developer (Sonnet) | `worker/migrations/0003_nutrition_nutrients.sql`, `worker/src/db/nutrient-rows.ts`, tests |
| B. USDA/OFF mapping + C. metric engine | nutrition-developer (Opus per GLiDE) | `worker/src/providers/nutrition/nutrient-map.ts`, `worker/src/domain/metric-engine.ts`, tests |
| QA | independent `qa` (Sonnet minimum, high risk) | final bytes + migration compatibility seam |

## Design decisions (differences from M13 section 6 proposal)
- `nutrient_key` is free text (registry id or `unmapped:<source>:<id>`), not a CHECK over registry ids: unknown nutrients are
  representable without a migration per registry addition.
- Extra state `unmapped` (provider nutrient with no registry id, original value kept, no canonical amount); `invalid` carries
  rejected/incompatible data with a reason; absent row = not reported.
- `qualifier` ('approximate', provider `~`), `source_nutrient_id` for audit.
- Basis stays on `nutrition_records` (one basis per record). Per-row basis was rejected: no provider payload we map mixes
  bases and it would let a serving value silently sit next to a 100 g value.
- No backfill in the migration (no write amplification, nothing falsified): readers synthesise the seven legacy columns when no
  table rows exist; legacy columns stay authoritative for existing readers/writers.
- Wiring into the live ingest path is NOT done: it needs `NutritionFacts` (public/shared contract) to carry rows. M14 delivers
  the persistence module, pure mappers and engine as an internal seam.

## Bounded real-source sample (Part B)
Cap: 5 USDA + 5 OFF requests. Used: 3 + 3, all HTTP 200, no retries/redirects, USDA key in `X-Api-Key` header only, OFF
anonymous. Evidence: `docs/m14-source-validation.md`.
