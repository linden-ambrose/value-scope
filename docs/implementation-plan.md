# Implementation plan

Status: DESIGN ONLY. Nothing here has been executed. The provider budget, ledger, kill switch and provider-switch rules are in [provider-budget.md](provider-budget.md). Companion documents: [architecture.md](architecture.md), [data-contracts.md](data-contracts.md), [queue-lifecycle.md](queue-lifecycle.md), [nutrition-normalization.md](nutrition-normalization.md), [database-design.md](database-design.md). `UNVERIFIED (Un)` tags refer to [architecture.md section 14](architecture.md#14-unverified-registry-and-recommended-checks).

Roles (CLAUDE.md; "the Developer" below means the specialist agent that owns the module, see docs/agent-workflow.md §2): the Overseer owns architecture and integration and assigns each milestone; the Developer implements; QA independently re-derives results (read-only by policy plus guard). The Developer's report never counts as verification. After every QA run the Overseer checks `git status`.

## 1. Approval gates (nothing below happens without the user)

| Gate | Milestones affected | What needs explicit user approval |
|---|---|---|
| G-BILLING | M9, M10 | enabling Workers Paid billing (or any other paid Cloudflare plan or add-on) on the account |
| G-INSTALL | M0 onward | Installing dependencies (npm packages: TypeScript, Vitest, Wrangler, Cloudflare workers types/test pool) |
| G-COMMIT | any | git commits, pushes, merges (agents never do these on their own) |
| G-REMOTE-DB | M9, M10 | creating remote D1 databases, applying migrations to remote D1 |
| G-RESOURCES | M9, M10 | creating queues, setting secrets (`wrangler secret put`), creating Workers/environments |
| G-DEPLOY | M9, M10 | any Cloudflare deploy |
| G-LIVE-SCRAPE | M9, M10 | the **pre-live confirmation gate**: ANY live Bright Data call, including a "1-record test" (a 1-page search is ~69 records = 1.4 percent of the pool). Requires the user to confirm in the Control Panel (Billing Overview) and to hand over the evidence listed in provider-budget.md section 12 (rows 1 to 11): free-tier plan (not pre-commit/custom), $0 deposited balance, auto-recharge OFF, no funds added, card-add effect on balance checked (U21), remaining credits and reset date read (opening balance seeded into the ledger, U29), dataset eligibility, alerts and scraper-level limits configured if available (U27), a dedicated API token stored as a Worker secret. Until it passes `SCRAPING_ENABLED=false` and the runtime flag is 0. Using the shared 5,000-credit pool for anything outside the app (Web Unlocker, SERP, Browser API, Scraper Studio, manual tests) without a ledger `seed`/`manual_adjustment` is forbidden. Live USDA/OFF calls in staging are free but still need an approved key |
| G-DESTRUCTIVE | any | deleting or overwriting existing work, including the Python prototypes and `.cache/` |

Agents never read `.env`, never open `.cache/` databases, never log secrets.

## 2. Repository scaffolding (M0 target layout)

Keep the Python prototypes intact: no edits under `scripts/`, `tests/`, `src/value_scope/`, `pyproject.toml`, `uv.lock`, `.python-version`. All TypeScript lives in new top-level directories. Python tests must continue to pass unchanged (`uv run pytest`, same as today).

```
value-scope/
  docs/                      this design set
  scripts/ tests/ src/       Python prototypes (untouched)
  package.json               npm workspaces: packages/*, worker, web
  tsconfig.base.json         strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
  packages/
    contracts/               SHARED + PUBLIC types, enum arrays, validators (zero runtime deps)
      src/shared/  src/public/  test/
  worker/                    the ONE deployable Worker
    wrangler.jsonc           (format per U9; bindings, vars, crons, queues, assets)
    migrations/              0001_init.sql ... (created at M3)
    src/
      index.ts               export default { fetch, queue, scheduled }
      internal/              INTERNAL types (providers, queue messages, rows, jobs)
      domain/                pure modules (identity, gtin, query, number, units, packaging, nutrition, matching, ranking, freshness, pagination)
      providers/search/  providers/nutrition/
      db/  api/  search/  nutrition/  ranking/  maintenance/  config/  log/
    test/
      unit/  integration/  contract/  fixtures/   (fixtures are sanitised JSON, committed)
  web/                       SPA (framework per open decision), builds into worker assets dir
```

Choices and why:

| Choice | Decision | Reason |
|---|---|---|
| Package manager | npm with workspaces | no extra tool; the Node version available in the environment must be verified in M0 (`node --version`) and pinned in `package.json` `engines` |
| Language settings | TypeScript strict; ES2022; `noUncheckedIndexedAccess`; no `any` in `domain/` and `contracts/` | catches nullable/optional mistakes the prototypes' `dict` code had |
| Test runner | Vitest | fast, TS-native |
| Worker runtime tests | Vitest Cloudflare Workers pool or Miniflare directly, for D1 and Queues locally (UNVERIFIED U14; M0 spike decides) | real SQLite semantics for the SQL in database-design.md |
| Runtime dependencies | none for `domain/`, `contracts/`, validation, HTTP, logging | minimal supply chain |
| Dev dependencies | `typescript`, `vitest`, `wrangler`, `@cloudflare/workers-types`, the workers test pool | all need G-INSTALL |
| Lint/format | `tsc --noEmit` plus a small import-boundary test (no ESLint unless needed) | simplicity; boundary rules are testable without a dependency |
| `.gitignore` additions (M0) | `node_modules/`, `.wrangler/`, `.dev.vars`, `dist/`, `worker/.dev.vars`, `*.tsbuildinfo` | the current file lacks them |
| Wrangler config | one file, three environments (`local` implicit, `staging`, `production`) | same code, different bindings/vars |

## 3. Testing strategy

| Layer | What | Tools | Rules |
|---|---|---|---|
| Unit (pure) | all of `domain/`, adapter parsers (`normalizeRecord`, USDA/OFF parsers), validators | Vitest, no I/O | time injected, RNG injected, no network, no env |
| Golden | cross-language numeric goldens (e.g. `SequenceMatcher` scores, parsing tables, the E1 to E20 examples) | JSON fixture generated by running the Python prototype functions OFFLINE (no network, tmp paths) and committed; a documented regenerate command | Python prototypes unchanged; goldens only read them |
| Contract | public type fixtures pass validators; no-provider-leakage grep over serialised public fixtures; enum arrays equal the SQL `CHECK` lists; exhaustive `switch` helpers; import-boundary test | Vitest | runs in CI-equivalent `npm test` |
| Repository/SQL | every statement H1 to H16 against local D1: results, idempotent replays, `EXPLAIN QUERY PLAN` index assertions, `meta.rows_read`/`rows_written` within +/-30 percent of the estimates in database-design.md section 5.1, FK-on and FK-off runs | local D1 | measured numbers are written back into the docs by the Overseer |
| Integration | end-to-end through `fetch`, `queue`, `scheduled` handlers with local D1 + simulated queues + fake providers: happy path, duplicates, crash points, outcome-unknown, deadlines, USDA 429, OFF down, partial states, dedupe of concurrent identical searches | Vitest workers pool | each crash point is injected by a fake that throws at a chosen step |
| Provider adapter tests | adapters over a stubbed `fetch` returning recorded/sanitised fixtures; verify request shape (no secrets in logs), error classification, rate-limit handling | Vitest | global `fetch` in tests throws unless stubbed (like `conftest.py` blocking sockets) |
| Performance probes | CPU microbenchmarks for parsing a realistic fixture, ranking 100 items, `SequenceMatcher` port (U13) | Vitest bench / manual | informational until measured on staging |
| Live smoke (M9 only) | 1 capped Bright Data scrape + a few USDA/OFF calls on staging | manual script, user-approved | never in CI, never in default `npm test` |

Fixture policy: fixtures are hand-authored or sanitised captures. Real captures need the live-scrape approval (G-LIVE-SCRAPE) and spend allowance records, must have credentials, personal data and affiliate tags removed, and are stored under `worker/test/fixtures/`. Tests never read `.cache/` or `.env`. The Python test data in `tests/conftest.py` (`sample_products`, USDA food in `tests/test_nutrition.py`) is the seed for the first fixtures.

### 3.1 Porting the Python tests (golden behaviours)

"Same" = identical expectation; "Adapted" = same intent, new key format/semantics; "Inverted" = the Python test documents a defect/old behaviour and the TS test asserts the corrected behaviour.

| Python test (file) | TS target | Status |
|---|---|---|
| `test_item_key_*`, `test_item_key_blank_asin_falls_through`, `test_item_key_unidentified_rows_are_position_unique` (test_nutrition) | `domain/identity.test.ts` | Adapted: key format `asin:US:<ASIN>`, `unidentified:US:<searchId>:<ordinal>`; blank fall-through, case-insensitivity, no shared `asin:` key, stable hashes: Same intent. Added: malformed ASIN, canonical URL (PD7) |
| `test_iter_cache_items_*`, `test_load_query_items_*` | ingest/dedupe test | Adapted: dedupe within a search by `ProductId`; distinct blank-ASIN products stay distinct |
| `test_normalize_text`, `test_similarity`, `test_candidate_score_*`, `test_search_text_*` | `domain/matching.test.ts` | Same (goldens from Python) plus pack-size cap tests |
| `test_normalize_barcode`, `test_find_barcode_nested_and_depth` | `domain/gtin.test.ts`, adapter test | Adapted: GTIN-14 and check digit; depth and list-cap behaviour Same |
| `test_float` | `domain/number.test.ts` `parseAmount` | Same except units handled |
| `test_float_negative` (xfail strict) | same | Inverted: now passes as "negative rejected" (generic `parseDecimalString` returns -5) |
| `test_parse_number` table, `test_extract_price_priority_and_nesting` | number/price tests; adapter price test | Adapted: money to minor units; priority and nesting Same; `"USD 12"`, `"$1,299.99"`, dicts Same |
| `test_parse_number_european_decimal_comma` (xfail strict) | same | Inverted: now passes (`"12,50"` -> 12.5) |
| `test_extract_image_and_title` | adapter test | Same |
| `test_usda_nutrient_values` | `providers/nutrition/usda.test.ts` | Same (+ basis assertions) |
| `test_match_usda_by_barcode_with_mocked_http`, `..._by_title_threshold`, `..._no_candidates` | USDA adapter + orchestrator tests with stubbed `fetch` | Adapted |
| `test_off_nutrition_prefers_serving_over_100g` | `providers/nutrition/off.test.ts` | Inverted: single basis, `_100g` preferred (PD6) |
| `test_off_nutrition_missing_and_malformed` | same | Same |
| `test_extract_brightdata_nutrition_*` | adapter listing-nutrition tests | Adapted: unit-aware, basis, source `listing_embedded`; threshold >= 2 macros Same |
| `test_process_item_*` | `nutrition/orchestrator.test.ts` | Same order; Adapted for provider-error handling (PD8) |
| `test_save_result_and_already_processed` | `nutrition_lookups` repository tests | Inverted: no permanent `no_match`/`error` (PD8) |
| `test_record_asin_variants`, `test_record_url_key_priority_and_validation` | adapter tests | Same (aliases stay in the adapter) |
| `test_infer_page_from_field_and_url` | `domain/pagination.test.ts` | Adapted/Inverted: the explicit-field cases (`page: 3`, `page_number: "2"`, `page: 0` ignored) stay identical; the URL-marker cases (`ref=sr_4_2` -> 4, `ref_=sr_5_9` -> 5) are inverted to assert `page = null` (the marker is not evidence, PD15); the no-marker URL and `{}` cases stay `null` |
| `test_query_key_normalizes_and_includes_marketplace` | `domain/query.test.ts` | Adapted: `searchKey` text key |
| `test_missing_api_key_raises_without_network` | `config` test | Adapted: typed config error, no `DEMO_KEY` |
| `test_save_snapshot_buckets_pages_and_cursor` | pagination/ingest tests | Inverted for the unattributed record: `attribution_unknown`, not page 1 (PD3). Fixtures carry the provider `page_number` field; the `ref=sr_` URLs in the old fixture are kept to prove they are ignored (PD15). Cursor part not ported |
| `test_save_snapshot_replaces_previous_items` | ingest + cache-decision tests | Adapted: a new run is a new `search_id`; the cache serves the latest finished run per `search_key`; an older run's rows are untouched until pruned, and a replayed ingest of the same snapshot changes nothing |
| `test_load_query_items_keeps_distinct_blank_asin_products`, `test_iter_cache_items_unidentified_rows_not_merged` | `domain/identity.test.ts` + ingest | Adapted: distinct blank-ASIN products stay distinct (`url:`/`raw:` for records with content, `unidentified:US:<searchId>:<ordinal>` for empty ones); a bare `asin:` key never exists |
| `test_cache_does_not_dedupe_asins_across_positions` | ingest test | Inverted: deduped within a search (first position wins) |
| `test_stale_page_triggers_scrape`, `test_nonempty_page_ttl_expiry_rescrapes` | cache-decision tests (`domain/freshness`, API) | Adapted: list-level 24 h/72 h |
| `test_empty_page_is_not_rescraped`, `test_empty_successful_fetch_is_fresh`, `test_empty_page_ttl_expiry_rescrapes_once` | pagination derivation + cache-decision tests | Adapted: single-page empty is `fetched_empty` and fresh for 6 h (rule R2, SX); an empty page of a multi-page scrape without a provider signal is `incomplete`, never `fetched_empty` (PD4); an empty multi-page snapshot is cached only for the short window and `partial`; a re-scrape of any of these is still subject to the caps |
| `test_failed_fetch_records_nothing_and_retries`, `test_failed_save_snapshot_rolls_back_and_stays_stale` | integration: failure paths, atomic batch | Same intent (nothing fresh after failure) |
| `test_never_fetched_page_is_not_fresh`, `test_force_refresh_rescrapes_fresh_empty_page` | pagination, admin refresh | Same / Adapted (admin only) |
| `test_legacy_db_items_without_snapshot_row`, `test_pages1_snapshot_does_not_affect_page3` | not ported | Dropped (legacy schema); separate `searchKey`s make the second moot |
| `test_rank_items_end_to_end` | `domain/ranking.test.ts` | Inverted: totals-based metric (E1, E2); same sample products |
| `test_rank_items_excludes_unverified_and_invalid`, `test_rank_items_ties_and_empty` | ranking reasons tests | Adapted: silent exclusions become `unrankable` reasons; tie-break deterministic |
| `test_queue.py` (LIFO, dedupe, trim, persist) | `recent_queries` repository/prune tests | Dedupe case/whitespace, 200-cap, empty rejected: Adapted; LIFO ordering: dropped |
| `test_macro_search.py` | USDA candidate dedupe + constants tests | `dedupe_products` Same; `normalize_macro`/`rank_foods`: not built |
| `test_paths.py`, `test_hermetic.py` | n/a | Principle preserved (no network, tmp state) |

Port-table review for other tests that depended on the dropped URL-marker behaviour: only `test_infer_page_from_field_and_url` and `test_save_snapshot_buckets_pages_and_cursor` (its `ref=sr_*` URLs and the "unknown page folds onto page 1" assertion) relied on it and are marked above; the tests built on explicit `page` fields (`test_stale_page_triggers_scrape`, `test_empty_page_is_not_rescraped`, `test_pages1_snapshot_does_not_affect_page3`) and the `conftest.py` `sample_products` URLs (used only for ranking/dedupe) do not.

## 4. Milestones

Sizing: S = a few hours, M = about a day, L = several days, relative to one Developer session. Every milestone ends with the Developer's report (implementation summary, files, commands run with actual results, assumptions, limitations) followed by an independent QA pass.

### M0. Scaffolding and platform spikes (gate: G-INSTALL)

- **Scope**: create the layout in section 2; root `package.json` workspaces; `tsconfig` files; Vitest config; Wrangler config skeleton with local bindings only; `.gitignore` additions; an empty `fetch`/`queue`/`scheduled` export; one trivial test per workspace. Spikes (throwaway tests, results written into the docs by the Overseer): U14 (can Vitest drive D1 + Queues locally?), U9 (current config key names; message `retry({delaySeconds})` semantics and `attempts`), U10 (D1 `RETURNING`, `ON CONFLICT ... WHERE`, partial indexes, `WITHOUT ROWID`, per-statement accounting in `batch`), U1 (does a CPU-heavy queue consumer on Free get 10 ms? only if the user allows a staging deploy; otherwise left open).
- **Deliverables**: repo scaffold, `npm test` green, spike notes.
- **Acceptance tests**: `npm install` (approved) succeeds; `npm test` runs the trivial tests; `uv run pytest` still passes untouched; `git status` shows only new directories plus `.gitignore`; no file under `scripts/`, `tests/`, `src/`, `pyproject.toml`, `.claude/` modified.
- **QA verifies**: no Python file changed (git diff), test commands re-run, no secrets in files, `.gitignore` entries present.
- **Dependencies**: user approval to install. **Risks**: workers test pool/Miniflare not supporting Queues locally (fallback: a hand-written in-memory queue fake behind a `QueueLike` interface used by tests only); toolchain version drift.
- **Size**: S to M.

### M1. Shared contracts package

- **Scope**: implement data-contracts.md sections 2 to 14 (including the budget enums `CapacityReason`, `UsageUnit`, `BudgetPeriodKind`, `LedgerEntryKind`, `LedgerEntryState`, `ProviderCapabilities`, `ProviderBudgetPolicy`, `SearchNotice`, `CapacityNotice` and the ledger types of provider-budget.md section 5.2) as TypeScript in `packages/contracts` and `worker/src/internal`; enum arrays exported from one file per enum; `Field<T>` helpers (`weakest`); validators for the three request bodies and the queue messages; `ApiError` builders.
- **Deliverables**: types, enum arrays, validators, public JSON fixtures for every endpoint, leakage list.
- **Acceptance tests**: type-level compile with `tsc --noEmit`; exhaustive switch tests for every enum in section 15; validator accept/reject tables (including unknown keys, sizes); no-provider-leakage grep passes on all public fixtures; import-boundary test (public cannot import internal); enum arrays vs SQL `CHECK` drift test scaffold (SQL side completed in M3).
- **QA verifies**: re-derives the enum registry from the docs, checks names against all six documents, runs the leakage grep with an injected leaking fixture to prove it fails, reviews that no field uses `null` where a `Field<T>` state is required.
- **Dependencies**: M0. **Risks**: doc/code drift (mitigated by tests that read the docs' enum tables? optional; at minimum the enum registry is checked manually by QA).
- **Size**: M.

### M2. Pure deterministic domain modules with golden tests

- **Scope** (order, each with tests before the next): `query` (normalisation, keys), `identity` (+ `gtin`), `number` (`parseDecimalString`, `parseAmount`, `parsePriceMinor`), `units` (table in nutrition-normalization.md section 3), `packaging` (cue extraction and M1 to M6 / Q1 to Q9 resolution), `nutrition basis normalisation` (USDA/OFF/listing basis rules as pure functions over parsed JSON), `matching` (`SequenceMatcher` port, scoring, tiers, pack-size cap), `ranking` (F1 to F4, gating, reasons, ordering), `freshness` (`classifyFreshness`, policy), `pagination` (`derivePageStates`, attribution extraction). All pure; time and RNG injected.
- **Deliverables**: modules plus goldens: the 20 worked examples E1 to E20 as table-driven tests asserting exact rounded values and statuses; ported Python tests per section 3.1; Python-generated numeric goldens for matching and parsing; boundary tests (zero, negative, NaN, huge values, mixed bases, unit pairs).
- **Acceptance tests**: pure budget policy functions (`ceiling`, class share limits, reservation estimate = pages x 80, period key and boundary guard, `decideRefresh` tier table, drift and auto-trip rules, `effectiveSearchWindow` with the 7 d / 90 d / 24 h defaults) match provider-budget.md sections 3 to 11 exactly, including the capacity table (4,500 / 69 = 65, 4,500 / 80 = 56, 4,500 / 193 = 23); the URL canonicalisation vectors and the number-parsing vectors in data-contracts.md section 3 and nutrition-normalization.md section 4.1 pass exactly; the confidence-tier function is total (a generated grid over score, brand relation and pack conflict maps every input to exactly one tier; 100/60 -> 92.8 -> `medium`); `listing_embedded` is never `verified`; the `SearchStatus` rule table (data-contracts.md section 9) holds for generated combinations of `pending`, `page_coverage` and deadline; `toPublicResult` classifies a result computed 60 hours earlier as `stale`/`expired` and demotes expired prices; `effectiveSearchWindow` shortens the window for empty searches; every `UnverifiedWhy` maps to a public `UnverifiedReason` (no empty reason list); all worked examples match the document to 3 decimals; every `UnrankableReason` and `UnverifiedReason` is produced by at least one test; unit conversion round-trips within 1e-12; property loop (seeded) proves `ranked` never occurs when any gating field is not `verified`; `SequenceMatcher` port equals Python on >= 200 fixture pairs including strings >= 200 chars (autojunk).
- **QA verifies**: independently recomputes at least five worked examples by hand, mutation spot-check (flip a constant and watch tests fail), confirms no I/O or `Date.now()` in `domain/`.
- **Dependencies**: M1. **Risks**: `SequenceMatcher` port fidelity (mitigated by goldens); confidence thresholds are initial values (calibrate with the labelled fixture set; record the calibration data); unit/cue grammar edge cases (add fixtures as found).
- **Size**: L.

### M3. D1 schema and repository layer

- **Scope**: `migrations/0001_init.sql` from database-design.md section 3 (excluding `provider_raw_records`); repositories implementing H1 to H16 with chunking helpers; clock and id generators injected; local D1 only. Spikes from M0 resolve `WITHOUT ROWID`/`RETURNING` fallbacks.
- **Deliverables**: migration, repositories, SQL tests.
- **Acceptance tests**: every hot-path query returns correct results; replaying any write twice leaves identical row counts (idempotency); two concurrent creators of the same `search_key` produce one active search and one job; the ledger statements L1 to L14 are tested, including the consolidated outcome table of provider-budget.md section 5.4 row by row (the sweeper statement L12 moves every `reserved` entry of a terminal job to `uncertain_held` and never leaves one `reserved`; L13 reconciles a succeeded job from `delivered_units`; L14 only lowers a ceiling; the period boundary is tested with a simulated clock: L9a shadows ONLY entries whose snapshot is non-terminal/unknown and triggered inside the 120-minute window (never older ones), L9f/`shadows_done` is tested (a dead sweeper: the first trigger of the new period runs the lazy shadow pass and L3 refuses while `shadows_done = 0`); L9b closes every other unresolved entry as `expired_unresolved` so it holds no units against any ceiling in any period, L9c counts a shadow in the new period with `COALESCE(NULLIF(delivered_units,0), units_estimated)` when its snapshot is ready/ingested at or after the boundary even if ingest failed, releases it only when delivered before the boundary, and keeps failed/canceled shadows held (U23); L9d expires ONLY never-ready (or failed/canceled) shadows after 24 h and never a ready one; L9e counts an older scrape later seen ready after the boundary; L12 and L6 record delivered > estimated uncapped; L11 releases at most 5 orphans per run; `external_trip` survives a rollover while a ledger trip does not; the five boundary scenarios of provider-budget.md section 11 pass; and L7b annotates only the closed period; the ingest checkpoint is a record offset (`records_ingested`): a replayed part adds nothing and a changed part size resumes correctly; delivered counts include non-object array entries; a reserve over the class limit returns no row and writes nothing; two concurrent reserves that together exceed the ceiling admit exactly one (the second is refused); a replayed reserve for the same `snapshot_id` is a no-op; every transition is guarded (`reserved -> reconciled | released | uncertain_held`, `uncertain_held -> reconciled | released`; a replay changes zero rows; L5 cannot release an entry with consumed > 0); a reconcile with delivered > estimated records the higher truth; `tripped = 1` refuses; manual reconcile folds uncertain entries and makes `SUM(consumed + adjust)` equal the authoritative figure; boundary shadows count against both periods and are released with the original; rule B1 is tested: a refused H1 (limit reached) returns no row and a following batch is NOT gated by it, so the consumer code is asserted to call H1 standalone first; the cooldown re-arms on a second failure (H1b) and expires; H11 resets `attempts` to 1 when `round` increments and does not re-claim a `retry_wait` row whose `next_attempt_at` is in the future; the sweeper re-send statement increments `resend_count` and pushes `wake_at` atomically (two concurrent sweeps send once); strict `>` timestamp guards: a late replay of an older snapshot does not overwrite newer `products` fields; `EXPLAIN QUERY PLAN` assertions for H2, H5, H6, H10, H14, H15, H16; rows read/written per operation within +/-30 percent of database-design.md section 5.1 (numbers recorded); FK-on and FK-off both pass; CHECK constraints reject invalid enum values and equal the TS arrays; prune deletes children first and respects bounds.
- **QA verifies**: re-runs SQL tests, inspects the migration against the doc column by column, tries hostile inputs (oversized `IN` list, 101 parameters), confirms no index beyond section 6 exists.
- **Dependencies**: M1 (types), M2 (pagination/ranking inputs). **Risks**: D1 metering differs from estimates (adjust docs, not hide); a SQLite feature unsupported in D1 (fallbacks documented in database-design.md H1).
- **Size**: L.

### M4. Providers (mockable, fixtures, never paid in tests)

- **Scope**: `SearchProvider`: Bright Data adapter (`start`, `poll`, `fetchPart`, `normalizeRecord`, alias handling, page hints, embedded nutrition), `fake` provider with scriptable outcomes (ready after N polls, failures, crashes, unknown outcome); `NutritionProvider`: USDA, OFF, listing-embedded, fake; shared HTTP helper (injected `fetch`, timeouts via `AbortSignal`, redacting logger, error classification into `ProviderError`); budgets (`CallBudget`) using the repositories; config guard (no `DEMO_KEY`).
- **Deliverables**: adapters, fixtures (sanitised, hand-authored first), contract test suite run against every `SearchProvider` and `NutritionProvider` implementation.
- **Acceptance tests**: each `SearchProvider` exposes `ProviderCapabilities` and a `ProviderBudgetPolicy` (Bright Data: `delivered_record`, `month`, 5,000, estimate = pages x `RECORDS_PER_PAGE_ESTIMATE`; the `fake` provider is scriptable in delivered counts, failures and unknown outcomes); a provider-neutrality test runs the ledger and ranking suites against a second fake policy (`request`, `day`) to prove no code branches on the provider name; page attribution comes only from the provider page field (a record with `page_number: 2` -> page 2 / `provider_page_field`; a record whose URL contains `ref=sr_1_126` but no page field -> `page = null`; the marker is ignored, PD15); field mapping covers the observed record fields listed in architecture.md U17 (names only; semantics are verified in M9 with a small recorded sample); request shapes match the prototype (Bright Data trigger payload `[{keyword, url, pages_to_search}]` with query params `dataset_id`, `format=json`, `uncompressed_webhook=true`; the USDA FDC search uses `dataType: ["Branded"]`, `pageSize: 20`: M4 QA corrected this line, they are different providers); status mapping table in data-contracts.md section 7; 429 -> `rate_limited` with `retryAfterMs`; timeouts -> `outcome_unknown` for `start`; secrets never appear in thrown errors, logs, or fixtures (scanner test); network access fails any test that forgets to stub; USDA basis from `servingSizeUnit`; OFF single-basis rule; duplicate branded GTIN picks the newest `publishedDate`.
- **QA verifies**: greps for key material, runs with `fetch` unstubbed to prove the guard, reviews that no provider type is imported outside `providers/`.
- **M4 hard gates (from the M3 closeout; each needs an acceptance test; absent proof means scraping stays disabled)**: (1) `SCRAPING_ENABLED` is true only when the environment string is exactly `"true"`; (2) `consumeReservedTrigger(trigger)` succeeds BEFORE any provider request, and the provider-call function accepts only a `ReservedTrigger` from `prepareTrigger`; (3) ledger L4 reconciliation (class from persisted rows) and `autoTrip` are wired into the live finalize/sweeper path and fail closed (an unavailable budget read refuses, never "zero usage"); `publicResetsAt` is used by the public capacity mapper (M6); (4) U22/U23/U25/U26 and the funding/payment-method and record-cap/charging assumptions are verified (provider-budget.md section 12) before ANY live scrape; (5) the listing-nutrition adapter rejects free text containing a second numeric token ("per 100g: 21.5g", "1 lb 4 oz") and never treats the first extracted number as verified; (6) payload-invalid and other provider failures are routed through `failListing`, never `finalizeListing`, and are never classed as legitimate empties; R6 proof only from the persisted `proven_empty_pages` written by the final part; (7) a `superseded` materialisation is retried or left to the deadline sweeper, never marked done; (8) non-positive prices map to `missing` in the normaliser. (9) ledger reconcile (L4/L13/L12b) runs ONLY after the snapshot is `ingested` (a reconcile on a `ready` snapshot permanently stamps `incomplete`); the consumer calls `recordPartsTotal` and the final (possibly empty) `ingestPart` so that `legit_empty`/`delivered` are reachable, with an end-to-end test; (10) `failListing`/`failJob` ordering: a `requested`/ref-less snapshot is owned by the job/ledger path (hold or release), never marked failed by `failListing`; `getSearch.payloadJson` is served only through `readMaterialisedResult` then `toPublicResult` (M6), and `failJob(..., null)` (unfenced) only on admin routes; the `delivered > estimated` alert and a regular manual billing reconcile are wired before live use. (11) any future poll/cancel writer must never leave a snapshot `failed`/`canceled` with a NULL `provider_ref` unless the provider PROVED it did not accept the request (the trigger fence treats that state as retriggerable), and the `fake` provider's ref-less `ready` snapshots must not be used to model real-provider outcomes. Pruning/retention (database-design.md section 9) is owned by M8.
- **Dependencies**: M1, M2, M3 (budgets). **Risks**: U5, U6, U11, U12, U17 unresolved until real fixtures exist (M9); adapters are written to be tolerant and covered by fixtures; field aliases may be wrong until verified.
- **Size**: L.

### M5. Queue handlers (search and nutrition) and DLQ/maintenance helpers

- **Scope**: search consumer (trigger, poll, ingest, finalize) per queue-lifecycle.md sections 4 and 5; fan-out; nutrition consumer per section 6; materialisation per section 7; DLQ consumers; poison handling; re-send helpers used later by the sweeper; configuration for `SNAPSHOT_PART_SIZE` and `NUTRITION_BATCH_SIZE`.
- **Deliverables**: handlers wired into `queue()`; integration scenarios as tests.
- **Acceptance tests** (all with fakes): happy path ends `complete` with correct ranked/unverified/unrankable sections; duplicate delivery of every message type is harmless; crash after trigger HTTP success but before storing the ref -> `trigger_outcome_unknown` and zero second triggers (fake counts triggers); a trigger 5xx and a trigger timeout both end `trigger_outcome_unknown` with zero retries while a 429 retries at most once more; ledger refusal (allowance exhausted, class share, scraping disabled, tripped, boundary guard) ends `search_capacity_reached` with the right `CapacityReason` and no snapshot row; the outcome table of provider-budget.md section 5 is tested end to end (429 and 4xx release the reservation; timeout, 5xx, crash and ref-storage failure hold it as `uncertain_held`; snapshot failed/canceled hold unless the provider reports zero delivered; delivered replaces the estimate, with drift recorded; a partial download reconciles the records seen and holds the rest; an orphaned reservation with no snapshot row is released by the sweeper; polling timeout never re-triggers); F1 (option B): when the live gate is closed an in-flight snapshot is NOT polled or downloaded (zero provider traffic): its ref and reservation are retained, the run is held with `provider_disabled`, and only the fenced admin late-ingest recovers it; ready-but-download-fails, `payload_invalid`, `ingest_failed`, deadline-after-ready, admin cancel and zero-record delivery each produce exactly the ledger state of section 5.4 and are later resolved by late-ingest (L4 from `uncertain_held`), L7, or manual reconcile in the tests while their period is open, and are audit-only (L7b, closed period) once it has closed; a scrape whose finalize arrives after the boundary reconciles against its own closed entry (L7b) and, if its snapshot was delivered after the boundary, against its 24-hour shadow (L9c) and nothing else; the statement-counter guard stops a 5-product nutrition message at 45 statements; `complete` is never written while `page_coverage <> 'full'`; crash after storing the ref -> resumes polling with zero second triggers; deadline exceeded; `failed`/`canceled` snapshots; bad payload; empty result; unattributed pages never fresh; USDA 429 sets cooldown and defers without further USDA calls; OFF down yields `failed`, not `no_match`; late lookups upgrade `partial` to `complete`; polling delays follow the table; per-message D1 statement counts <= 50 and bound params <= 100; no payload in any queue message (size assertion).
- **QA verifies**: replays duplicates and reordered deliveries via the test harness, reads the code for any `sleep`/`setTimeout`-based waiting, confirms the duplicate-trigger guard rails G1 to G10 and the ledger invariants (used never exceeds the ceiling by reservation; no trigger without a reservation), checks rows written per search vs the budget.
- **Dependencies**: M3, M4. **Risks**: queue simulation fidelity (U14); `message.retry` semantics (U9); CPU on Free (U1, U13) cannot be settled locally; keep the chunked configuration tested.
- **Size**: L.

### M6. Public API

- **Scope**: routing, validation, `POST /api/searches`, `GET /api/searches/{id}`, `GET /api/products/{id}`, `GET /api/recent-queries`, `GET /api/health`, admin routes; caps and rate limits; ETag/304, `Retry-After`, poll hints; error model; CORS/headers; admin bearer auth.
- **Deliverables**: handlers, serialisers from internal to public types, OpenAPI-like docs are not required (the types are the contract).
- **Acceptance tests**: each endpoint's success and error table in data-contracts.md section 14; dedupe of concurrent identical POSTs (one job); fresh cache hit makes zero provider and queue calls; stale returns previous results with a new search; the per-client limit (IPv4 address and IPv6 /64 prefix) returns the documented error with `Retry-After`; there is no daily cap; an uncached query when the ledger is exhausted returns `429 search_capacity_reached` with `retry.nextRetryAt` = next UTC month start and `capacity.suggestions` while ALL cached searches (fresh, stale, expired) are still served and labelled; a stale refresh that `decideRefresh` declines returns 200 with `staleReason`; admin budget endpoints (summary, seed, reconcile, resolve, trip/untrip, scraping toggle, curated query seed) are bearer-protected and idempotent; the 2 KB body cap is enforced on the stream (a body with a false or missing `Content-Length` is cut at 2,048 bytes); a flood of identical cache-hit POSTs produces at most one `recent_queries` write per 10 minutes; `GET /api/recent-queries` lists only queries with a completed search; `public_new` queries are refused once used reaches 70 percent of the ceiling while `repeat` and `curated` queries still pass; ETag/304 path reads one row; no-provider-leakage grep on real responses; malformed ids give `404`; admin returns `404` when the secret is unset and rejects wrong tokens in constant time (timing test is structural: both digests compared); oversized body `413`; CORS echo rules.
- **Acceptance tests (additions)**: a new query from the public with `pages > 1` is refused with `invalid_request` while a curated query and a refresh of a cached key may use `MAX_PAGES`; the class limits are integers bound to the SQL (no floats); the ledger exposes no provider detail in any public response.
- **QA verifies**: black-box calls through the handler with the fake providers, tries abuse inputs (very long queries, unicode tricks, URLs, 100 concurrent identical POSTs), confirms cost-control behaviours, confirms POST is read-only on cache hits except `recent_queries`.
- **Dependencies**: M3, M5. **Risks**: U8/U16 (Cloudflare-native rate limiting, Turnstile) unresolved; until then the ledger shares and the per-client limit are the only protection.
- **Size**: M.

### M7. Frontend

- **Scope**: minimal SPA: search form, polling per `poll`, three result sections (`ranked`, `rankedUnverified` clearly labelled "estimated", `unrankable` with human reasons), freshness and page-coverage notices, progress bar for nutrition, product detail with price history; errors and 429 handling. Framework per the open decision. Built into the Worker's static assets directory.
- **Deliverables**: SPA, asset config `asset-first` with `run_worker_first` restricted to `/api/*`, component tests against the public fixtures from M1.
- **Acceptance tests**: renders every `SearchStatus`; never labels `rankedUnverified` as verified; renders titles as text (no `innerHTML`, tested with a `<script>` title); honours `Retry-After`; stops polling at terminal; bundle contains no secrets or provider names (grep); requests to static files do not hit the Worker (config assertion; verified on staging in M9).
- **Acceptance tests (additions)**: every result row visibly shows the price age (`asOf` / observed date) and its `fresh`/`stale`/`expired` state, and the search header shows the list age and `staleReason` / `CapacityNotice` text (the serialiser must expose them; a test fails if a stale item renders without its age); the notices of data-contracts.md section 14 render as distinct messages for `pages_incomplete` vs `pages_unattributed`.
- **QA verifies**: runs component tests, greps the built bundle for forbidden tokens, checks accessibility basics (labels, focus), checks that the frontend only consumes public types.
- **Dependencies**: M1, M6 contract. **Risks**: framework choice (open decision); the SPA fallback behaviour with `run_worker_first` (U9).
- **Size**: M.

### M8. Scheduled maintenance

- **Scope**: `scheduled()` with the three crons in architecture.md section 9: sweeper, hourly, daily; pruning per database-design.md section 9 (M8 implemented subset, dry-run by default; see database-design.md section 9 note); orphan audit (deferred, not implemented in M8); (no prefetch of any kind).
- **Deliverables**: maintenance module, simulated-clock tests.
- **Acceptance tests**: each stuck-state row of queue-lifecycle.md section 13 is repaired as specified; the sweeper never triggers a scrape; ledger sweeps (orphaned reservations, period rollover, boundary shadows, late check, auto-trip) behave as in provider-budget.md sections 10 and 11 (fake counts triggers = 0); work per run respects the bounds (statement and row counts asserted); idempotent when run twice; prune deletes children first and stays within `LIMIT`s; `recent_queries` capped at 200; 24 h queue-retention scenario (messages lost) is recovered from D1.
- **QA verifies**: injects lost messages and expired leases, confirms recovery without duplicate scrapes, reviews cron expressions vs the 5-trigger limit.
- **Dependencies**: M5. **Risks**: sweeper CPU on Free cron (10 ms) for busy runs; mitigated by bounds.
- **Size**: M.

### M9. Staging deployment and live smoke (gates: G-RESOURCES, G-REMOTE-DB, G-DEPLOY, G-LIVE-SCRAPE, and G-BILLING only if the CPU spike requires Paid)

- **Scope**: create staging D1 and queues, set staging secrets (the Bright Data credential only if staging is the single scraping environment, otherwise staging uses the fake/fixture providers), apply `0001_init` remotely, deploy, then, only after G-LIVE-SCRAPE, ONE live Bright Data 1-page scrape through the normal ledger gate (~69 records, with `STORE_RAW_RECORDS=true`), after which the ledger is reconciled by hand against the Billing Overview (U28: credits dropped by the delivered count?), then a handful of USDA/OFF lookups with a real USDA key (never `DEMO_KEY`). Include one deliberately deep, small recorded sample (a rare query) to verify U20 (`page_number` present on every record and page? any per-page or `total_results` signal for empty pages?) and U17 (field semantics: `final_price` vs `initial_price`, `currency`, `variations`); record the sample as a sanitised fixture. Measure and record: snapshot duration (U7), duplicate/sponsored overlap behind the N = 170 assumption, record count/size/fields (U7, U17), `JSON.parse` + normalisation CPU (U13), consumer CPU limit on the plan in use (U1), D1 rows read/written per search, queue ops per search, the ledger drift for the reservation estimate of 80 (U24/U25), the reset timezone and failed/empty delivery charging where observable (U22/U23), whether a per-input record cap exists (U25) and whether a usage endpoint exists (U26); harvest sanitised fixtures; update the docs' numbers.
- **Deliverables**: staging environment, measurement report, new real fixtures, adjusted config defaults (`SNAPSHOT_PART_SIZE`, `NUTRITION_BATCH_SIZE`, deadlines).
- **Acceptance tests**: the staging search completes end to end; no second trigger for one search under injected failures (staging fault flag); `GET /api/admin/budget` matches the Billing Overview within the expected drift and every provider call has exactly one ledger entry; static asset requests do not appear as Worker invocations (check analytics); secrets absent from logs (log scan).
- **QA verifies**: re-reads the measurement outputs, scans logs and bundle for secrets, confirms the number of provider calls equals the number of ledger reservation entries and that no record was spent outside the ledger.
- **Dependencies**: M5 to M8, user approvals. **Risks**: Free CPU cap breaks the pipeline (then switch to Paid or chunked config); field-shape surprises or an unexpected credit drop (trip the ledger and stop); USDA key not yet issued.
- **Size**: M plus waiting on approvals.

### M10. Production launch (gates as M9)

- **Scope**: production resources, secrets, the Bright Data credential is created as a secret ONLY in the single scraping environment (never in staging unless it is that environment, never in tests or on developer machines), plan decision (Free vs Paid, only if the CPU spike requires it), `RECORDS_PER_PAGE_ESTIMATE`, safety margin and class shares tuned from M9 measurements, rollback plan (Time Travel restore point recorded before the migration; 7 days on Free, verified), runbooks (stuck job, allowance exhausted, uncertain_held reconciliation (audit work, not capacity recovery: unresolved entries expire with their period), tripped ledger, USDA cooldown, rotating `IP_HASH_SALT`, turning scraping off), monitoring checklist (architecture.md section 10), go/no-go review.
- **Deliverables**: production deploy, runbook doc, launch checklist.
- **Acceptance tests**: smoke search on production through the ledger gate; kill switch tested; alert checklist walked through; rollback rehearsed on staging.
- **QA verifies**: checklist items one by one with evidence; no scrape beyond the approved count and the ledger agrees with the Billing Overview.
- **Dependencies**: M9, user approval. **Risks**: exhausting the allowance early (abuse or estimate error); mitigated by class shares, the kill switch and auto-trip.
- **Size**: S to M.

### M11. Provider switch to the official Amazon API (future; not scheduled)

- **Scope**: follow the playbook in provider-budget.md section 14: verify Creators API access, quotas, pricing/offers and images (U4, U30; nutrition labels are NOT assumed), write the adapter + `ProviderCapabilities` + `ProviderBudgetPolicy`, record fixtures, run the adapter contract suite and the ranking regression suite, shadow-run on curated queries, switch by configuration.
- **Acceptance tests**: the public API contract tests, ranking tests and queue-lifecycle integration tests pass unchanged with the new adapter; ledger tests pass with the `request`/`day` policy; pagination evidence, price availability and identity coverage reports are produced for the shadow period.
- **QA verifies**: that no file outside `providers/search/`, config, and the provider-specific fixtures changed (diff review), and that a missing price degrades items to `unrankable: price_missing` rather than breaking the pipeline.
- **Dependencies**: M10 and an approved gate for the new provider's account/quotas (same shape as G-LIVE-SCRAPE). **Risks**: offers unavailable (hybrid provider), different pagination model, quota units.

### M12. Label-extraction nutrition provider (future; not scheduled)

- **Scope**: implement `NutritionLabelProvider` per provider-budget.md section 15 behind an approved model service; add it to the lookup orchestrator at the documented precedence.
- **Acceptance tests**: extracted values are never `verified` without human/barcode confirmation; conflicts with USDA/OFF resolve per the rules; enum/CHECK drift test covers the new values.
- **Dependencies**: M10 and an explicit approval for any production model/OCR service and image handling (U31). **Risks**: cost per image, error rates, image rights.

## 5. Dependency graph

```
M0 -> M1 -> M2 -> M3 -> M4 -> M5 -> M6 -> M7
                          \         \-> M8
                           \-------------> M9 -> M10   (M9 requires M5, M6, M7, M8)
```

M2 can start in parallel with the later part of M1 only if the Developer and QA never modify the same working tree concurrently (CLAUDE.md); otherwise strictly sequential.

## 6. Definition of done (per milestone and overall)

Per milestone:

1. Acceptance tests listed above exist, run, and pass; the Developer's report states exact commands and actual output.
2. `tsc --noEmit` clean; no `any` in `domain/` and `contracts/`; no `console.log` outside the logger.
3. No network or provider call in tests (and no live Bright Data call outside G-LIVE-SCRAPE); no secrets in code, fixtures, bundle or logs.
4. Contract tests (leakage, enum drift, import boundaries) green.
5. Docs updated where measured reality differs from the design (the Overseer edits the design docs; contracts, queue shapes and schemas change only with Overseer authorisation).
6. Python prototypes and their tests unchanged and still passing.
7. QA independently re-derived the results and reports pass/fail per criterion; the Overseer reviewed the diff.

Overall (v1 launch): M0 to M10 done; staging measurements recorded; open decisions in section 7 resolved by the user; `UNVERIFIED` items either verified (with source and date) or consciously accepted; kill switch and caps exercised; no critical QA finding open after at most three review cycles per issue.

## 7. Open decisions for the user

| # | Decision | Options | Recommendation |
|---|---|---|---|
| 1 | Workers plan | Free vs Paid ("$5/mo" is UNVERIFIED, U19; enabling it is gate G-BILLING) | **Free first**: with the allowance-bound volume (~65 cold searches per month) quotas are not binding; use Paid only if the M0/M9 CPU spike (U1) shows queue consumers cannot fit the Free CPU cap even chunked |
| 2 | Queues | two queues + two DLQs vs one queue with discriminated messages | **Two queues** (independent backlogs and settings; ops cost is per message, identical either way) |
| 3 | Snapshot completion | polling via delayed redelivery vs Bright Data webhook | **Polling** baseline (works without public ingress and auth design); revisit webhook after U3 is verified and if polling cost matters |
| 4 | Search provider long-term | stay on Bright Data vs migrate to Amazon Creators API (U4: Offers availability and affiliate-sales eligibility unknown) | **Stay on Bright Data for v1**; investigate Creators API eligibility in parallel; the `SearchProvider` interface and `AmazonProductRecord` already isolate the change. If Offers are unavailable there, a hybrid (Creators for catalog data, scraper for price) is the likely outcome |
| 5 | Import the prototype SQLite cache | skip vs one-off import | **Recommended as the first post-gate task** if the cache holds recent results for desirable queries: each imported query saves ~69 records of the 5,000 pool. Read-only COPY, needs your approval to read `.cache/`; imported prices older than 90 days are `unrankable: price_expired` (database-design.md section 13.1) |
| 6 | Ranking materialisation | on read vs materialised blob | **Materialised** (queue-lifecycle.md section 7) |
| 7 | Public abuse protection | D1 counters only vs add Cloudflare rate limiting/WAF vs Turnstile vs login | **D1 counters first**; add Cloudflare-native rate limiting once U8 is verified; Turnstile only if abuse appears; no login in v1 |
| 8 | Admin auth | bearer secret vs Cloudflare Access | **Bearer secret** for v1 (simplest, constant-time compare); move to Access if more than one operator |
| 9 | Frontend framework | vanilla TS + Vite, Preact/React, other | Needs your preference. Recommendation: **Vite + a small component library you already know**; three screens do not justify a heavy stack. If no preference: Vite + Preact |
| 10 | Domain | `*.workers.dev` vs custom domain | **Custom domain** before launch (also needed for WAF-based rules, U8, and for same-origin SPA + API); `workers.dev` fine for staging |
| 11 | Strictness of title-derived quantities | cap at `ranked_unverified` (current) vs allow a single unambiguous title cue as `ranked` | **Keep strict for launch**; revisit with staging data on how many items land in `ranked_unverified` |
| 12 | **RESOLVED** Default and maximum pages | decided by the user | Default **1 page**; `MAX_PAGES` configurable, MVP recommendation **3** (a 3-page search costs ~193 records = 23 per month; multi-page is cumulative, not incremental, because the keyword scraper re-delivers pages 1..N) |
| 13 | Superset page reuse | exact `(query, marketplace, pages)` key (v1) vs serving 3 pages from a cached 5-page search | **Defer**; revisit if the UI offers several page counts |
| 14 | **RESOLVED** Daily paid-call cap | removed by the user | Replaced by the monthly delivered-record ledger (provider-budget.md). No fixed searches-per-day number exists |
| 15 | Open Food Facts | use as fallback vs USDA only | **Keep as fallback** with strict budget; drop if latency or quality is poor |
| 16 | USDA key | request a free key for production | **Required before M9**; never `DEMO_KEY` |
| 17 | Prefetch popular queries | never | **No prefetch**: the allowance cannot fund it; admin-seeded (curated) queries are run one at a time by an explicit admin action |
| 18 | Test tooling | Cloudflare Vitest pool vs Miniflare directly | Decided by the M0 spike (U14); no user input needed unless both fail |
| 19 | Marketplaces beyond US | not in v1 | Defer; keys and types are marketplace-aware |
| 20 | Safety margin | 10 percent (ceiling 4,500 of 5,000) vs 0 or 20 | **10 percent**: the pool is shared with manual/prototype use and per-search counts are estimates; revisit after M9 drift data |
| 21 | Records-per-page reservation estimate | 80 (observed max 69) vs 69 vs 100 | **80**: conservative against sponsored/banner variance from one observed sample (U24); lowering it only increases concurrency headroom, not consumption |
| 22 | Class shares | `public_new` 70 %, `repeat` 90 %, `curated` 100 % | Keep; defines how much of the pool an anonymous flood of distinct queries can burn (at most 3,150 records) |
| 23 | Curated popular queries | who curates, how many | Needed from you: a short list (about 20 to 40) of high-value queries to seed first; each costs ~69 records, so 40 curated queries use ~2,760 of the 4,500 ceiling |
| 24 | Optional pacing | off vs derived from headroom and days left (`PACING_ENABLED`) | **Off** by default; if enabled it is derived (provider-budget.md section 16), never a fixed number |
| 25 | Single scraping environment | production only vs staging only | **One environment scrapes** (the pool is shared across environments but ledgers are per D1); staging uses the fake/fixture providers |
| 26 | User confirmations required before any live use | G-LIVE-SCRAPE evidence (rows 1 to 11 of provider-budget.md section 12) | Needed from you: plan/tier, $0 balance, auto-recharge off, card-add effect, remaining credits, reset date, whether prototype use already consumed credits |
| 27 | Official Amazon API timing | when access exists | The switch is adapter + config only (provider-budget.md section 14); Creators API quotas, offers/pricing and eligibility are UNVERIFIED (U4, U30); do not assume it supplies nutrition labels or prices |
| 28 | Demotion of old prices | keep ranking items whose price is 30 to 90 days old as `ranked` (with `price_stale` and a visible age) vs demote them to `ranked_unverified` after ~30 days | Needs your call (not a silent default). Current design: `ranked` with warning until 90 days, then `unrankable: price_expired`; the UI must show the price age (M7 test). Demoting after ~30 days is safer for correctness but pushes most weekly-refreshed cached results into `ranked_unverified` when the allowance is low |
| 29 | `DAILY_IP_SEARCH_LIMIT` (10 job creations per client per UTC day) | keep as an availability control vs remove | Confirm it does not conflict with "no arbitrary daily cap": it limits abuse by one client, it is NOT a spend cap, and it does not stop distinct IPs or IPv6 prefixes. Recommendation: keep |
| 30 | First-time public queries limited to 1 page | allow multi-page for the public vs curated-only | **1 page for public new queries** (`PUBLIC_NEW_PAGES`); curated queries and refreshes may use `MAX_PAGES` |
