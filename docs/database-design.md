# D1 database design

Status: DESIGN ONLY. The SQL below is a specification inside Markdown; no `.sql` files, migrations or wrangler config exist. Enum values come from [data-contracts.md section 15](data-contracts.md#15-enum-registry-single-definition-per-name); pagination state rules from [data-contracts.md section 7](data-contracts.md#7-fetch-status-and-pagination-evidence-internal-summarised-in-public); lifecycle from [queue-lifecycle.md](queue-lifecycle.md). The provider budget ledger (section 3.7) is specified in [provider-budget.md](provider-budget.md), which owns its rules and exact statements L1 to L11; this document owns the DDL. Platform unknowns are tagged `UNVERIFIED (Un)` (registry: [architecture.md section 14](architecture.md#14-unverified-registry-and-recommended-checks)).

## 1. Platform limits that shape the schema (verified 2026-10-09)

| Limit | Value | Design consequence |
|---|---|---|
| Rows read/day (Free) | 5 million | Index every hot lookup; avoid scans; materialise rankings (1 row read instead of the ~5N-row join, ~850 rows for N = 170) |
| Rows written/day (Free) | 100,000 | Rows written include index writes: prefer `WITHOUT ROWID` with natural keys, few secondary indexes, `INSERT OR IGNORE`, no per-call counters |
| Queries per Worker invocation (Free / Paid) | 50 / 1,000 | Multi-row `VALUES`, `db.batch()`; this document assumes each statement inside `db.batch()` counts as one query (UNVERIFIED U10), the conservative reading |
| Bound parameters per query | 100 | Chunk multi-row inserts and `IN (...)` lists: `rowsPerStatement = floor(100 / columns)`, `IN` chunks of <= 90 |
| SQL statement size | 100 KB | |
| Row / string / blob size | 2 MB | Raw snapshots do not fit reliably (section 12) |
| Columns per table | 100 | All tables here have < 25 |
| DB size | 500 MB per DB (Free), 5 GB per account | ~2,000 rows per cold 3-page search (section 5.1) at ~200 B average is ~400 KB/search; ~1,000 retained searches fit well under 500 MB |
| `db.batch()` | one round trip. Transaction-like atomicity is UNVERIFIED (U18: D1 docs say batch statements run sequentially as a transaction, not checked) | Used for multi-statement units of work. Every batch here is built from idempotent statements (upserts, `INSERT OR IGNORE`, guarded `UPDATE`s) so that a partially applied batch is repaired by the retry; no correctness rule depends on all-or-nothing. A statement that matches zero rows or returns no row is NOT an error and does NOT stop the other statements of a batch (rule B1, section 2) |
| Time Travel | 7 days (Free) | Rollback safety net for bad migrations; record a restore point before any remote migration |
| Foreign keys | UNVERIFIED (U2): whether `PRAGMA foreign_keys` is enforced / `defer_foreign_keys` | Declare FKs as documentation and local-test aid, never rely on them; section 10 lists app-level integrity checks |

## 2. Schema conventions

- Timestamps: `INTEGER` epoch milliseconds UTC, column suffix `_at`.
- Money: `*_minor INTEGER` plus a `currency TEXT` column; never `REAL`.
- Enums: `TEXT` with `CHECK (col IN (...))` copied from the enum registry; a contract test compares the TS enum arrays with the `CHECK` lists (data-contracts.md section 15).
- Booleans: `INTEGER CHECK (col IN (0,1))`.
- Ids: text ids from data-contracts.md section 2; `product_id` is the natural dedupe key.
- `WITHOUT ROWID` for tables with a text or composite primary key and small rows (the key is the clustered key, so there is no second b-tree write per row). `WITHOUT ROWID` support in D1 is standard SQLite and expected to work (UNVERIFIED U10; fallback is plain rowid tables at ~2x writes for those tables).
- Nutrient/quantity values: `REAL`, `NULL` = missing, `CHECK (value >= 0)`.
- Every table that is written by queue consumers has a natural idempotency anchor (primary key or `UNIQUE`), so a retried message re-writes identical rows.
- FKs use `DEFERRABLE INITIALLY DEFERRED` so statement order inside a batch does not matter if they happen to be enforced.
- **B1 (batch rule)**: never put a statement whose success is a precondition for another statement in the same `db.batch`. A refused cap (`ON CONFLICT DO UPDATE ... WHERE` that matches nothing, returning no row), a `UPDATE` that changes 0 rows, or a CAS miss does not fail the batch. Preconditions are therefore separate, preceding statements whose result is inspected in application code (H1, H6, H7). Data-dependent inserts use `INSERT ... SELECT ... WHERE EXISTS(...)` (H3).
- **B2 (counters over-count, never under-count)**: a cap increment that succeeds followed by a failed batch leaves the counter one too high; this is acceptable and fail-safe (the cap is a cost ceiling).

## 3. DDL

### 3.1 Products and identity

```sql
CREATE TABLE products (
  product_id               TEXT NOT NULL PRIMARY KEY,   -- ProductId, e.g. 'asin:US:B0ABC12345'
  marketplace              TEXT NOT NULL CHECK (marketplace IN ('US')),
  identity_kind            TEXT NOT NULL CHECK (identity_kind IN ('asin','url','raw','unidentified')),
  identity_confidence      TEXT NOT NULL CHECK (identity_confidence IN ('high','medium','low')),
  asin                     TEXT,
  asin_source              TEXT CHECK (asin_source IN ('record_field','url_path')),
  title                    TEXT,
  brand                    TEXT,
  product_url              TEXT,
  image_url                TEXT,
  gtin                     TEXT,                        -- best known GTIN-14
  packaging_json           TEXT,                        -- PackagingFacts (Field<> JSON), <= 4 KB, internal only
  first_seen_at            INTEGER NOT NULL,
  last_seen_at             INTEGER NOT NULL,
  metadata_fetched_at      INTEGER NOT NULL,
  -- compact latest-price denormalisation (see justification below)
  latest_price_minor       INTEGER,
  latest_list_price_minor  INTEGER,
  latest_currency          TEXT,
  latest_availability      TEXT CHECK (latest_availability IN ('in_stock','out_of_stock','limited','unknown')),
  latest_price_state       TEXT CHECK (latest_price_state IN ('missing','unverified','verified')),
  latest_observed_at       INTEGER,
  latest_snapshot_id       TEXT,                        -- plain provenance, deliberately NOT an FK (snapshots are pruned earlier)
  CHECK ((identity_kind = 'asin') = (asin IS NOT NULL)),
  CHECK ((identity_kind = 'asin') = (asin_source IS NOT NULL)),
  CHECK (latest_price_minor IS NULL OR latest_price_minor > 0),
  CHECK (latest_price_minor IS NULL OR latest_currency IS NOT NULL)
) WITHOUT ROWID;

CREATE TABLE product_identifiers (
  kind        TEXT NOT NULL CHECK (kind IN ('asin','gtin','url_hash')),
  value       TEXT NOT NULL,
  product_id  TEXT NOT NULL REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (kind, value, product_id)
) WITHOUT ROWID;
```

- `products` PK: dedupe key; upserts are `ON CONFLICT (product_id) DO UPDATE` (section 5, H9).
- `product_identifiers` exists so a GTIN can map to several ASINs (variants/resellers sharing a barcode): the nutrition orchestrator reuses a nutrition record found by GTIN instead of spending USDA calls (H12). The PK `(kind, value, product_id)` serves the only read path (`WHERE kind='gtin' AND value=?`). No secondary index on `product_id`: reads by product use `products.gtin`.
- Latest-price denormalisation justification: ranking and the list view need the current price of ~170 products; without it the query needs "latest row per product" over `price_observations` (a correlated subquery or window function that scans history, rows read grows with history length). Cost: ~0 extra rows written because the price columns are part of the `products` row already being upserted. The update is monotonic (an older observation never overwrites a newer `latest_observed_at`).

### 3.2 Price history

```sql
CREATE TABLE price_observations (
  product_id        TEXT NOT NULL REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED,
  observed_at       INTEGER NOT NULL,                  -- == fetch_snapshots.fetched_at of the source snapshot (deterministic)
  snapshot_id       TEXT NOT NULL,                     -- internal provenance, no FK (pruned earlier)
  currency          TEXT,                               -- NULL when the listing gave no price
  price_minor       INTEGER CHECK (price_minor IS NULL OR price_minor > 0),
  list_price_minor  INTEGER CHECK (list_price_minor IS NULL OR list_price_minor > 0),
  unit_price_minor  INTEGER CHECK (unit_price_minor IS NULL OR unit_price_minor > 0),
  unit_price_per_value REAL,
  unit_price_per_unit  TEXT,
  availability      TEXT NOT NULL CHECK (availability IN ('in_stock','out_of_stock','limited','unknown')),
  price_state       TEXT NOT NULL CHECK (price_state IN ('missing','unverified','verified')),
  PRIMARY KEY (product_id, observed_at, snapshot_id),
  CHECK (price_minor IS NULL OR currency IS NOT NULL)
) WITHOUT ROWID;
```

- The composite PK is the idempotency key (a replay of the same snapshot inserts identical keys: `INSERT OR IGNORE`) and the access path for history (`WHERE product_id = ? ORDER BY observed_at DESC LIMIT 30` is a reverse range scan of the clustered key). No secondary index.
- Optional later optimisation (not in v1): insert only when price/availability changed or the last row is > 6 h old, to cut ~170 writes per search; `products.latest_*` is updated regardless.

### 3.3 Nutrition

```sql
CREATE TABLE nutrition_records (
  nutrition_id      TEXT NOT NULL PRIMARY KEY,          -- '<source>:<source_ref>'
  source            TEXT NOT NULL CHECK (source IN ('listing_embedded','usda_fdc','open_food_facts','label_extraction')),
  source_ref        TEXT NOT NULL,                      -- fdcId string / OFF barcode / productId for listing_embedded
  basis_kind        TEXT CHECK (basis_kind IN ('per_serving','per_100g','per_100ml','per_package')),
  basis_issue       TEXT CHECK (basis_issue IN ('mixed','unknown')),
  serving_amount    REAL CHECK (serving_amount IS NULL OR serving_amount > 0),
  serving_unit      TEXT CHECK (serving_unit IN ('mg','g','kg','oz','lb','ml','l','fl_oz','cup','tbsp','tsp','pt','qt','gal','piece')),
  serving_household_text TEXT,
  pieces_per_serving REAL CHECK (pieces_per_serving IS NULL OR pieces_per_serving > 0),
  servings_per_package REAL CHECK (servings_per_package IS NULL OR servings_per_package > 0),
  protein_g         REAL CHECK (protein_g IS NULL OR protein_g >= 0),
  calories_kcal     REAL CHECK (calories_kcal IS NULL OR calories_kcal >= 0),
  fat_g             REAL CHECK (fat_g IS NULL OR fat_g >= 0),
  carbs_g           REAL CHECK (carbs_g IS NULL OR carbs_g >= 0),
  fiber_g           REAL CHECK (fiber_g IS NULL OR fiber_g >= 0),
  sugar_g           REAL CHECK (sugar_g IS NULL OR sugar_g >= 0),
  sodium_mg         REAL CHECK (sodium_mg IS NULL OR sodium_mg >= 0),
  name              TEXT,
  brand             TEXT,
  gtin              TEXT,
  -- label_extraction provenance (all NULL for other sources; future, provider-budget.md section 15)
  label_source_kind TEXT CHECK (label_source_kind IN ('listing_text','product_page_text','label_image_ocr','label_image_vision','manual_curation')),
  label_image_url   TEXT,
  extraction_method TEXT CHECK (extraction_method IN ('ocr','vision_model','text_parse','manual')),
  extraction_model  TEXT,
  extraction_version TEXT,
  extraction_confidence REAL CHECK (extraction_confidence IS NULL OR (extraction_confidence >= 0 AND extraction_confidence <= 1)),
  label_confirmation TEXT CHECK (label_confirmation IN ('none','human','barcode_bound')),
  payload_hash      TEXT,                               -- sha256 of the provider payload for change detection; payload itself is NOT stored
  fetched_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,
  CHECK ((basis_kind IS NULL) = (basis_issue IS NOT NULL)),
  CHECK ((source = 'label_extraction') = (label_source_kind IS NOT NULL)),
  CHECK (source = 'label_extraction' OR (label_image_url IS NULL AND extraction_method IS NULL AND extraction_confidence IS NULL AND label_confirmation IS NULL))
) WITHOUT ROWID;
CREATE INDEX idx_nutrition_records_gtin ON nutrition_records(gtin) WHERE gtin IS NOT NULL;

CREATE TABLE nutrition_matches (
  product_id        TEXT NOT NULL PRIMARY KEY REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED, -- one selected match per product
  nutrition_id      TEXT NOT NULL REFERENCES nutrition_records(nutrition_id) DEFERRABLE INITIALLY DEFERRED,
  source            TEXT NOT NULL CHECK (source IN ('listing_embedded','usda_fdc','open_food_facts','label_extraction')),
  method            TEXT NOT NULL CHECK (method IN ('listing_embedded','barcode_exact','fuzzy_title_brand','label_extraction')),
  score             REAL NOT NULL CHECK (score >= 0 AND score <= 100),
  confidence        TEXT NOT NULL CHECK (confidence IN ('verified','high','medium','low')),
  verified          INTEGER NOT NULL CHECK (verified IN (0,1)),
  matched_name      TEXT,
  matched_brand     TEXT,
  matcher_version   TEXT NOT NULL,
  matched_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,
  CHECK (verified = (confidence = 'verified')),
  CHECK (method <> 'barcode_exact' OR score = 100),
  CHECK (method <> 'listing_embedded' OR source = 'listing_embedded'),
  CHECK (method <> 'listing_embedded' OR confidence IN ('high','medium')),   -- seller label is never 'verified'
  CHECK (verified = 0 OR method = 'barcode_exact'),
  CHECK ((method = 'label_extraction') = (source = 'label_extraction')),
  CHECK (method <> 'label_extraction' OR confidence IN ('high','medium','low'))   -- never verified; fields are verified only via human/barcode confirmation
) WITHOUT ROWID;

CREATE TABLE nutrition_lookups (
  product_id        TEXT NOT NULL PRIMARY KEY REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED,
  status            TEXT NOT NULL CHECK (status IN ('in_progress','retry_wait','matched','no_match','failed')),
  round             INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  attempts          INTEGER NOT NULL DEFAULT 0,         -- attempts within the current round
  lease_until       INTEGER,
  next_attempt_at   INTEGER,
  wake_at           INTEGER,                            -- sweeper index: in_progress = lease_until; retry_wait/no_match/failed = next_attempt_at; matched = expires_at
  last_error_code   TEXT,
  last_error_at     INTEGER,
  resolved_at       INTEGER,
  updated_at        INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_nutrition_lookups_wake ON nutrition_lookups(wake_at) WHERE wake_at IS NOT NULL;
```

- Prototype `nutrition_enrichment` (one wide row: match fields + nutrients + raw payload, keyed by `item_key`) is split into: facts about a food (`nutrition_records`, shareable across products with the same GTIN), the decision linking a product to a food (`nutrition_matches`: candidate score, confidence tier, source, method, verified flag), and the retry state machine (`nutrition_lookups`). Rationale: facts are reusable and re-normalisable; matches have a confidence lifecycle; lookup state changes often and should not rewrite wide rows.
- A match with `confidence IN ('low')` is stored (score >= 72) so the UI can say "we tried"; ranking treats it as `unrankable: low_confidence_match`. Scores below 72 create no match row (lookup ends `no_match`).
- `nutrition_lookups` rows are created at claim time by the consumer (not at fan-out), halving writes; products without a row inside an `enriching` search count as pending (H14). `idx_nutrition_lookups_wake` covers every row that has a wake time; `matched` rows set `wake_at = expires_at` so the sweeper finds revalidation work with one range scan.
- Provider payloads are not stored (only `payload_hash`): USDA food payloads are ~10 to 30 KB each (UNVERIFIED size estimate, U7) and the prototype's `source_payload_json` was only used for debugging.
- `idx_nutrition_records_gtin`: lets a second product with the same GTIN reuse an existing record (saves rate-limited USDA calls); costs one index write per record that has a GTIN.

### 3.4 Searches, membership, results

```sql
CREATE TABLE searches (
  search_id            TEXT NOT NULL PRIMARY KEY,
  search_key           TEXT NOT NULL,                   -- '<marketplace>|<query_normalized>|<pages_requested>'
  marketplace          TEXT NOT NULL CHECK (marketplace IN ('US')),
  query_normalized     TEXT NOT NULL CHECK (length(query_normalized) BETWEEN 2 AND 100),
  query_display        TEXT NOT NULL,
  pages_requested      INTEGER NOT NULL CHECK (pages_requested BETWEEN 1 AND 5),
  status               TEXT NOT NULL CHECK (status IN ('queued','fetching','enriching','complete','partial','failed')),
  failure_code         TEXT CHECK (failure_code IN ('upstream_failed','upstream_timeout','search_capacity_reached','canceled','internal_error')),
  capacity_reason      TEXT CHECK (capacity_reason IN ('allowance_exhausted','headroom_reserved','scraping_disabled','period_boundary','low_demand')),
  listing_stage        TEXT NOT NULL CHECK (listing_stage IN ('pending','running','done','failed','skipped')),
  nutrition_stage      TEXT NOT NULL CHECK (nutrition_stage IN ('pending','running','done','failed','skipped')),
  products_total       INTEGER NOT NULL DEFAULT 0,
  nutrition_resolved   INTEGER NOT NULL DEFAULT 0,
  page_coverage        TEXT CHECK (page_coverage IN ('full','partial','unattributed')),
  ranking_version      TEXT,
  previous_search_id   TEXT,                            -- finished search whose blob is served while this one is queued/fetching (stale refresh); no FK, may be pruned
  version              INTEGER NOT NULL DEFAULT 1,      -- bumps on every visible change; ETag input
  as_of                INTEGER,                         -- snapshot fetchedAt of the listing
  nutrition_deadline_at INTEGER,
  requested_at         INTEGER NOT NULL,
  listing_done_at      INTEGER,
  completed_at         INTEGER,
  updated_at           INTEGER NOT NULL,
  CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CHECK ((failure_code = 'search_capacity_reached') = (capacity_reason IS NOT NULL)),
  CHECK (status IN ('queued','fetching','failed') OR as_of IS NOT NULL)
) WITHOUT ROWID;
-- At most one ACTIVE search per key: concurrent identical requests share one job.
CREATE UNIQUE INDEX uq_searches_active ON searches(search_key)
  WHERE status IN ('queued','fetching','enriching');
-- Latest finished search per key (cache lookup).
CREATE INDEX idx_searches_key_done ON searches(search_key, as_of)
  WHERE status IN ('complete','partial');

CREATE TABLE search_products (
  search_id         TEXT NOT NULL REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED,
  position          INTEGER NOT NULL CHECK (position >= 1),       -- 1-based order in the provider output
  product_id        TEXT NOT NULL REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED,
  page              INTEGER CHECK (page IS NULL OR page BETWEEN 1 AND 5),
  position_on_page  INTEGER,
  attribution       TEXT NOT NULL CHECK (attribution IN ('provider_page_field','single_page_request','none')),
  snapshot_id       TEXT NOT NULL,
  PRIMARY KEY (search_id, position),
  UNIQUE (search_id, product_id),
  CHECK ((page IS NULL) = (attribution = 'none'))
) WITHOUT ROWID;

CREATE TABLE search_results (
  search_id         TEXT NOT NULL REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED,
  ranking_version   TEXT NOT NULL,
  input_version     INTEGER NOT NULL,                  -- searches.version at computation time
  computed_at       INTEGER NOT NULL,
  ranked_count      INTEGER NOT NULL,
  unverified_count  INTEGER NOT NULL,
  unrankable_count  INTEGER NOT NULL,
  payload_json      TEXT NOT NULL CHECK (length(payload_json) <= 1500000),
  PRIMARY KEY (search_id, ranking_version)
) WITHOUT ROWID;
```

- Search identity: `search_key` (`US|protein bars|3`) = marketplace + `normalizedQuery` + `pagesRequested`, the dedupe triple. `uq_searches_active` makes the "one active run per key" rule a database invariant; the create path uses `INSERT ... ON CONFLICT DO NOTHING` and reads back the active row when no row was inserted (H3).
- Run-per-row (not one mutable row per key): a stale-refresh creates a new `search_id`, so a client polling the old id keeps seeing stable results, results are reproducible, and the latest finished run per key is `idx_searches_key_done` (`ORDER BY as_of DESC LIMIT 1`).
- `search_products` has two keys on purpose: `(search_id, position)` is the clustered order for reads; `UNIQUE (search_id, product_id)` enforces the ASIN dedupe within a search (first position wins). Cost: 2 index writes per row (110 per 55-product search). `page IS NULL` iff `attribution = 'none'` encodes the unattributed rule at the DB level.
- Why materialise `search_results`: one JSON blob of the ranked structure per `(search_id, ranking_version)`. Reading results = 1 row instead of the ~5N-row join (~850 rows for N = 170); a new `ranking_version` can be computed side by side. It is rewritten by the nutrition consumer about every 20 settled products and at status changes (~9 writes for a cold 3-page search). The blob is INTERNAL and time-independent: it stores epoch-ms inputs (`priceObservedAt`, `matchedAt`, `asOf`) and the API classifies freshness, `price_expired` demotion and `price_stale`/`nutrition_stale` warnings at read time (data-contracts.md section 11.1), so a blob read 60 hours after it was written is not frozen as "fresh". Items are not stored as rows because nothing queries across searches (YAGNI). Size: ~170 items x ~0.8 KB ~ 140 KB, far below 2 MB; the `CHECK` is a guard.
- Alternative not chosen: ranking on read from the join. Cheaper on writes (no blob) but re-ranks on every poll (~850 rows read per GET), makes results drift as shared products get new prices, and spends CPU (10 ms budget on Free, U1/U13) on every GET.

### 3.5 Fetch snapshots, pagination state, jobs

```sql
CREATE TABLE fetch_snapshots (
  snapshot_id        TEXT NOT NULL PRIMARY KEY,         -- INTERNAL id
  search_id          TEXT NOT NULL REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED,
  job_id             TEXT NOT NULL,
  provider           TEXT NOT NULL CHECK (provider IN ('brightdata','creators_api','fake')),
  provider_ref       TEXT,                              -- provider's run/snapshot id; internal only, never in API
  status             TEXT NOT NULL CHECK (status IN ('requested','triggered','ready','ingested','failed','canceled')),
  pages_requested    INTEGER NOT NULL CHECK (pages_requested BETWEEN 1 AND 5),
  requested_at       INTEGER NOT NULL,                  -- written BEFORE the provider call
  triggered_at       INTEGER,
  ready_at           INTEGER,
  fetched_at         INTEGER,                           -- deterministic observation time = ready_at (set once)
  provider_expires_at INTEGER,                          -- ready_at + 30 days for Bright Data (verified 2026-10-09)
  record_count       INTEGER,
  unattributed_count INTEGER,
  evidence_kind      TEXT CHECK (evidence_kind IN ('provider_page_field','single_page_request','none')),
  proven_empty_pages TEXT,                              -- JSON array of pages the provider proved empty (rule R6), written from the final part; usually NULL
  parts_total        INTEGER,
  parts_done         INTEGER NOT NULL DEFAULT 0,
  records_ingested   INTEGER NOT NULL DEFAULT 0,      -- RECORD OFFSET of the ingest checkpoint (not a part index): survives part-size changes
  delivered_units    INTEGER NOT NULL DEFAULT 0,      -- provider-unit count (records delivered), accumulated per part by a guarded update; feeds ledger reconciliation (provider-budget.md section 7)
  CHECK (status IN ('requested','failed','canceled') OR provider_ref IS NOT NULL OR provider = 'fake')
) WITHOUT ROWID;
CREATE INDEX idx_fetch_snapshots_search ON fetch_snapshots(search_id);   -- prune and per-search lookups
CREATE UNIQUE INDEX uq_fetch_snapshots_provider_ref ON fetch_snapshots(provider, provider_ref)
  WHERE provider_ref IS NOT NULL;

CREATE TABLE page_fetch_state (
  search_id      TEXT NOT NULL REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED,
  page           INTEGER NOT NULL CHECK (page BETWEEN 1 AND 5),
  state          TEXT NOT NULL CHECK (state IN ('never_fetched','fetched_with_results','fetched_empty','failed','incomplete','attribution_unknown')),
  record_count   INTEGER NOT NULL DEFAULT 0,
  evidence_kind  TEXT NOT NULL CHECK (evidence_kind IN ('provider_page_field','single_page_request','none')),
  fetched_at     INTEGER,
  expires_at     INTEGER,
  snapshot_id    TEXT,
  PRIMARY KEY (search_id, page),
  CHECK (state IN ('fetched_with_results','fetched_empty') OR fetched_at IS NULL),
  CHECK (state NOT IN ('fetched_with_results','fetched_empty') OR (fetched_at IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK (state <> 'fetched_empty' OR evidence_kind IN ('single_page_request','provider_page_field')),
  CHECK (state <> 'fetched_with_results' OR evidence_kind IN ('single_page_request','provider_page_field'))
) WITHOUT ROWID;

CREATE TABLE jobs (
  job_id            TEXT NOT NULL PRIMARY KEY,
  type              TEXT NOT NULL CHECK (type IN ('search_fetch')),
  search_id         TEXT NOT NULL REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED,
  idempotency_key   TEXT NOT NULL UNIQUE,               -- 'search_fetch:<searchId>'
  status            TEXT NOT NULL CHECK (status IN ('queued','running','waiting','succeeded','failed','canceled')),
  stage             TEXT NOT NULL CHECK (stage IN ('trigger','poll','ingest','finalize')),
  attempts          INTEGER NOT NULL DEFAULT 0,         -- total consumer executions
  max_attempts      INTEGER NOT NULL DEFAULT 60,        -- arithmetic in queue-lifecycle.md section 4.3
  resend_count      INTEGER NOT NULL DEFAULT 0,         -- sweeper re-sends; > 5 fails the job
  stage_attempts    INTEGER NOT NULL DEFAULT 0,         -- consecutive failures in the current stage
  trigger_attempts  INTEGER NOT NULL DEFAULT 0,         -- trigger tries (HTTP 429 retries)
  poll_count        INTEGER NOT NULL DEFAULT 0,
  snapshot_id       TEXT,                               -- current fetch_snapshots row
  lease_until       INTEGER,
  next_attempt_at   INTEGER,
  wake_at           INTEGER,                            -- sweeper index: running = lease_until; waiting = next_attempt_at + 120000; queued = enqueue time + 120000; NULL when terminal
  deadline_at       INTEGER NOT NULL,
  last_error_code   TEXT CHECK (last_error_code IN ('trigger_rejected','trigger_retries_exhausted','trigger_outcome_unknown','snapshot_failed','snapshot_canceled','snapshot_deadline_exceeded','download_failed','payload_invalid','ingest_failed','search_capacity_reached','provider_disabled','canceled_by_admin','internal_error')),
  last_error_message TEXT CHECK (last_error_message IS NULL OR length(last_error_message) <= 300),
  last_error_at     INTEGER,
  enqueued_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  CHECK ((status IN ('succeeded','failed','canceled')) = (finished_at IS NOT NULL)),
  CHECK (status IN ('succeeded','failed','canceled') OR wake_at IS NOT NULL)
) WITHOUT ROWID;
CREATE INDEX idx_jobs_wake ON jobs(wake_at) WHERE wake_at IS NOT NULL;
```

- `fetch_snapshots` is the **provider-call audit log**: a row is inserted with status `requested` before the trigger HTTP call. A `requested` row without `provider_ref` after the trigger window means the outcome is unknown and no second trigger is allowed (queue-lifecycle.md sections 4 and 13). It also records `provider_expires_at` (30-day download window, verified 2026-10-09) so crash recovery knows whether a snapshot can still be downloaded.
- `page_fetch_state` implements the six `PageState` values. The CHECKs encode the evidence rules: only the two fetched states have `fetched_at`/`expires_at`; `fetched_empty` requires `single_page_request` or `provider_page_field` evidence; no state can claim freshness from `evidence_kind = 'none'`.
- `jobs.wake_at` unifies lease expiry and next attempt time so the sweeper needs one index range scan (section 5, H15). A `running` job has `wake_at = lease_until`; a `waiting` job has `wake_at = next_attempt_at + SWEEP_GRACE_MS` (120,000 ms, so the sweeper only acts when the delayed message is overdue by two minutes); a `queued` job has `wake_at = enqueue time + SWEEP_GRACE_MS`. The claim (H6) compares `next_attempt_at`, never `wake_at`.
- `jobs` has no `search_id` index: the one job of a search is found through `idempotency_key = 'search_fetch:' || search_id`, which is UNIQUE (already indexed). `fetch_snapshots` does have `idx_fetch_snapshots_search` (prune and per-search reads); +1 row written per snapshot.
- `idempotency_key UNIQUE` makes job creation idempotent; the key equals `search_fetch:<searchId>` so there is exactly one job per search run.
- `job_events` is deliberately NOT included. Justification: `fetch_snapshots` already audits every provider call, `jobs` holds the last error and counters, and structured logs hold the timeline; a per-transition event table would add ~8 rows written per search (about 1 percent of the budget) without a query that needs it. Add it only if debugging stuck jobs proves insufficient.

### 3.6 Query popularity, caps, provider state

```sql
CREATE TABLE recent_queries (
  query_key          TEXT NOT NULL PRIMARY KEY,         -- '<marketplace>|<query_normalized>'
  marketplace        TEXT NOT NULL CHECK (marketplace IN ('US')),
  query_display      TEXT NOT NULL,
  last_requested_at  INTEGER NOT NULL,
  last_completed_at  INTEGER,                           -- set when a search for this query reaches complete/partial; only such rows are listed publicly
  curated            INTEGER NOT NULL DEFAULT 0 CHECK (curated IN (0,1)),          -- admin-seeded query: may use the full ceiling (provider-budget.md section 8.4)
  requests_since_scrape INTEGER NOT NULL DEFAULT 0,     -- cache-hit requests since the last reservation for this query (refresh demand signal)
  request_count      INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;
CREATE INDEX idx_recent_queries_last ON recent_queries(last_requested_at);

CREATE TABLE rate_limit_counters (
  counter_key  TEXT NOT NULL PRIMARY KEY,               -- windowed keys (the window is part of the key): 'ip:<hmac of IPv4 or IPv6 /64>:<yyyymmdd>' (per-client availability limit, NOT a spend cap) | 'usda_fdc:<yyyymmddhh>' | 'off_search:<yyyymmddhhmm>' | 'off_product:<yyyymmddhhmm>' | 'admin_fail:<hmac>:<yyyymmddhh>'; cooldown key (window in window_end): 'fail:<searchKey>'
  count        INTEGER NOT NULL CHECK (count >= 0),
  window_end   INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE provider_state (
  provider        TEXT NOT NULL PRIMARY KEY CHECK (provider IN ('usda_fdc','open_food_facts','brightdata')),
  cooldown_until  INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  updated_at      INTEGER NOT NULL
) WITHOUT ROWID;
```

- `recent_queries.last_completed_at` limits what `GET /api/recent-queries` exposes to queries that actually produced a result, so flooding junk queries does not pollute suggestions (the table is bounded at 200 rows by pruning).
- `recent_queries` replaces the prototype's FILO `request_queue` (`query_key` PK, `last_requested_at`, `request_count`, `sequence`, `queue_meta.next_sequence`). The LIFO `sequence` is dropped (ordering is by `last_requested_at`); the 200-entry cap (`MAX_QUEUE_ITEMS = 200`) is preserved by pruning (section 9). The index on `last_requested_at` serves `GET /api/recent-queries` (top 20, descending) and the prune; one extra write per upsert.
- `rate_limit_counters`: for the day/hour/minute counters the window is encoded in the key, so a new window is a new row and `window_end` is used for pruning only. The `fail:<searchKey>` cooldown has no window in its key: it is armed by its own unconditional upsert that sets `window_end = now + 600000` (H1b) and is tested by `window_end > now`; pruning also keys on `window_end`. Raw IP addresses are never stored: the key holds an HMAC of the IP with the `IP_HASH_SALT` secret (rotated by changing the secret).
- `provider_state.cooldown_until`: set when a provider returns HTTP 429 (USDA blocks a key for one hour after exceeding 1,000 requests per hour, verified 2026-10-09; the cooldown is set to now + 65 min).

### 3.7 Provider budget ledger and runtime flags

Rules, SQL statements L1 to L11 and the state machine live in [provider-budget.md](provider-budget.md); the schema is here. The ledger is the only source of truth; buckets are `SUM`s over entries, so there are no stored counters that can drift.

```sql
CREATE TABLE budget_periods (
  provider          TEXT NOT NULL CHECK (provider IN ('brightdata','creators_api','fake')),
  period_key        TEXT NOT NULL,                      -- 'YYYY-MM' (month, UTC) or 'YYYY-MM-DD' (day)
  period_kind       TEXT NOT NULL CHECK (period_kind IN ('month','day')),
  unit              TEXT NOT NULL CHECK (unit IN ('delivered_record','request')),
  allowance         INTEGER NOT NULL CHECK (allowance >= 0),          -- 5000 for the Bright Data free tier
  safety_margin_pct INTEGER NOT NULL CHECK (safety_margin_pct BETWEEN 0 AND 100),
  ceiling           INTEGER NOT NULL CHECK (ceiling >= 0 AND ceiling <= allowance),   -- floor(allowance * (100 - margin) / 100) = 4500
  tripped           INTEGER NOT NULL DEFAULT 0 CHECK (tripped IN (0,1)),     -- ledger-derived trip, per period
  trip_reason       TEXT,
  shadows_done      INTEGER NOT NULL DEFAULT 0 CHECK (shadows_done IN (0,1)),  -- 1 once the boundary shadow pass (L9a + L9f) ran for this period; L3 refuses while 0
  starts_at         INTEGER NOT NULL,
  ends_at           INTEGER NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (provider, period_key)
) WITHOUT ROWID;

CREATE TABLE budget_ledger (
  provider          TEXT NOT NULL,
  period_key        TEXT NOT NULL,
  entry_id          TEXT NOT NULL,                      -- snapshot_id for reservations; 'seed:<n>' | 'adj:<n>' | 'shadow:<entryId>'
  kind              TEXT NOT NULL CHECK (kind IN ('reservation','seed','manual_adjustment','boundary_shadow')),
  state             TEXT NOT NULL CHECK (state IN ('reserved','reconciled','released','uncertain_held','expired_unresolved')),
  snapshot_id       TEXT,                               -- no FK (snapshots are pruned earlier than the ledger)
  search_id         TEXT,
  units_estimated   INTEGER NOT NULL DEFAULT 0 CHECK (units_estimated >= 0),     -- immutable original reservation
  units_reserved    INTEGER NOT NULL DEFAULT 0 CHECK (units_reserved >= 0),
  units_consumed    INTEGER NOT NULL DEFAULT 0 CHECK (units_consumed >= 0),
  units_uncertain   INTEGER NOT NULL DEFAULT 0 CHECK (units_uncertain >= 0),
  units_adjust      INTEGER NOT NULL DEFAULT 0,                                  -- signed; manual_adjustment only
  reason            TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider, period_key, entry_id),
  FOREIGN KEY (provider, period_key) REFERENCES budget_periods(provider, period_key) DEFERRABLE INITIALLY DEFERRED,
  CHECK (units_adjust = 0 OR kind = 'manual_adjustment'),
  CHECK (state <> 'reserved' OR (units_reserved > 0 AND units_consumed = 0 AND units_uncertain = 0)),
  CHECK (state <> 'released' OR (units_reserved = 0 AND units_consumed = 0 AND units_uncertain = 0)),
  CHECK (state <> 'reconciled' OR (units_reserved = 0 AND units_uncertain = 0)),
  CHECK (state <> 'expired_unresolved' OR (units_reserved = 0 AND units_uncertain = 0)),   -- closed-out entries hold nothing against any ceiling
  CHECK (kind <> 'reservation' OR snapshot_id IS NOT NULL)
) WITHOUT ROWID;

CREATE TABLE runtime_flags (
  flag        TEXT NOT NULL PRIMARY KEY CHECK (flag IN ('scraping_enabled','external_trip')),
  value       INTEGER NOT NULL CHECK (value IN (0,1)),
  reason      TEXT,
  updated_at  INTEGER NOT NULL
) WITHOUT ROWID;
-- migration 0001 inserts ('scraping_enabled', 0, 'default off until the pre-live gate', <created_at>) and ('external_trip', 0, NULL, <created_at>)
```

- The ledger table has no secondary index: all statements address `(provider, period_key)` prefixes of the clustered primary key; a period has at most a few hundred entries (one per snapshot plus seeds and adjustments), so the `SUM` in the reserve statement reads that many rows (design example: ~65 reservations per month).
- `runtime_flags` is read on every trigger decision, so the kill switch needs no deploy. `external_trip` holds NON-ledger trips (unexpected funded balance, admin kill, credential problem) so they survive the monthly rollover; ledger-derived trips live in `budget_periods.tripped` and end with the period.
- Rows written per cold 1-page search: reserve 1, reconcile 1 (2 more only for uncertain paths; a boundary shadow is normally 0 or 1 rows per month), well inside the budget of section 5.1.
- `expired_unresolved` entries keep `units_estimated` (and any partial `units_consumed`) for audit; the closed period's unresolved remainder is `SUM(MAX(units_estimated - units_consumed, 0))` over its expired reservation entries and known consumption is `SUM(units_consumed + units_adjust)`, so a late audit annotation (L7b) moves units from the remainder to consumed without double counting (provider-budget.md section 11); neither is ever counted against a ceiling.
- Retention: ledger and period rows are kept 24 months (a few hundred rows per month; audit value, negligible size).

## 4. Foreign keys and application-level integrity

FKs above are documentation plus a local test aid; behaviour in D1 is UNVERIFIED (U2). The design does not depend on them:

1. **Write order**: repositories always write parents first (`searches` -> `fetch_snapshots`/`jobs` -> `products` -> `search_products`/`price_observations`).
2. **No FK where pruning would conflict**: `price_observations.snapshot_id`, `products.latest_snapshot_id`, `search_products.snapshot_id` are plain text so snapshots can be pruned at 30 days while observations live a year.
3. **Delete order** (bounded batches): `search_results`, `page_fetch_state`, `search_products`, `fetch_snapshots`, `jobs`, then `searches`. Products and nutrition rows are pruned by their own rules.
4. **Orphan audit (DESIGNED, NOT IMPLEMENTED in M8)**: a daily bounded query set (architecture.md section 9, `daily` cron) counts orphans (`search_products` without `searches`, `nutrition_matches` without `products`, `jobs` without `searches`); non-zero results would be logged and surfaced in `GET /api/admin/stats`; neither exists in the code today (the only orphan logic implemented is the ledger L11 orphan-reservation release).
5. **Tests**: integration tests run twice, with `PRAGMA foreign_keys = ON` and `OFF`, and both must pass.

## 5. Hot-path queries, exact SQL, row estimates

`N` = unique products in a search (design example: 170 for a 3-page search, from the observed 69 + 62 + 62 records per page in the prototype cache with an assumed ~12 percent duplicate/sponsored overlap, UNVERIFIED U7; a 1-page search is N ~ 65). Estimates assume the schema above; every number is checked in milestone M3 using D1/Miniflare `meta.rows_read`/`rows_written` and `EXPLAIN QUERY PLAN` (UNVERIFIED U10: how D1 meters index reads). "W" counts index writes.

**H1. Check-and-increment a rate counter** (per-client creation limit at POST on a miss, an availability control not a spend cap; USDA/OFF call reservations). Provider-record budgeting does NOT use H1: it uses the ledger statements L3 to L8 of provider-budget.md. Always executed as a STANDALONE statement whose result is inspected in application code; never inside a `db.batch` together with statements that depend on it (rule B1).

```sql
INSERT INTO rate_limit_counters (counter_key, count, window_end)
VALUES (?1, ?2, ?3)                               -- ?2 = increment (1; or 3 x claimed products for a USDA reservation)
ON CONFLICT (counter_key) DO UPDATE SET count = count + excluded.count
  WHERE count + excluded.count <= ?4              -- ?4 = limit
RETURNING count;
```

No row returned = limit reached (reject; write nothing else). A refused conflict-update is not an SQL error, which is exactly why this statement may not share a batch with the work it guards. Reads 1, writes 1 (no secondary index). `RETURNING` and `ON CONFLICT ... WHERE` are standard SQLite features; D1 support UNVERIFIED (U10), fallback `UPDATE ... WHERE count + ? <= ?` followed by `INSERT OR IGNORE`. If H1 succeeds and a later statement fails, the counter is one too high (rule B2): fail-safe.

**H1b. Failure cooldown (arm and test)**

```sql
-- arm (unconditional upsert, re-arms on every failure): standalone statement
INSERT INTO rate_limit_counters (counter_key, count, window_end) VALUES ('fail:' || ?1, 1, ?2)   -- ?2 = now + 600000
ON CONFLICT (counter_key) DO UPDATE SET count = count + 1, window_end = excluded.window_end;
-- test at POST (read only)
SELECT window_end FROM rate_limit_counters WHERE counter_key = 'fail:' || ?1 AND window_end > ?now;
```

A row returned means the cooldown is active (429 `rate_limited`, `retry.nextRetryAt = window_end`). Reads 1, writes 1 (only on failure).

**H2. Cache lookup** (three reads, one `db.batch`; reads only, so batching is safe)

```sql
-- active run for this key (served as "already in progress")
SELECT search_id, status, version, as_of FROM searches
WHERE search_key = ?1 AND status IN ('queued','fetching','enriching') LIMIT 1;          -- uq_searches_active
-- latest finished run, with what the cache decision needs
SELECT search_id, status, version, as_of, products_total, page_coverage FROM searches
WHERE search_key = ?1 AND status IN ('complete','partial') ORDER BY as_of DESC LIMIT 1;   -- idx_searches_key_done
-- failure cooldown (H1b test)
SELECT window_end FROM rate_limit_counters WHERE counter_key = 'fail:' || ?1 AND window_end > ?now;
```

Predicates repeat the index predicates verbatim so the planner can use the partial indexes. The application computes `effectiveSearchWindow` (data-contracts.md rule SX; it also needs `fetched_empty` page states, read from `page_fetch_state` only when `products_total > 0` and the search has a single page, otherwise the `page_coverage` and `products_total` columns suffice) to decide fresh/stale/expired. Reads <= 3 rows + <= 2 index entries. Writes 0.

**H3. Create search + job** (cache miss; runs only after H1 on `ip:...`, the kill-switch/tripped read, and the read-only ledger headroom pre-check L2 passed; the batch contains NO limit statement; the authoritative reservation happens later, at trigger time, in L3)

```sql
INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested,
                      status, listing_stage, nutrition_stage, previous_search_id, requested_at, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', 'pending', 'pending', ?12, ?7, ?7)   -- ?12 = latest finished search id for the key or NULL
ON CONFLICT DO NOTHING;                                   -- loses to uq_searches_active when a concurrent identical request won

INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, max_attempts, wake_at, deadline_at, created_at, updated_at)
SELECT ?8, 'search_fetch', ?1, 'search_fetch:' || ?1, 'queued', 'trigger', 60, ?7 + 120000, ?10, ?7, ?7
WHERE EXISTS (SELECT 1 FROM searches WHERE search_id = ?1);   -- data-dependent insert: no orphan job when the search insert was ignored

INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, request_count)
VALUES (?11, ?3, ?5, ?7, 1)
ON CONFLICT (query_key) DO UPDATE SET query_display = excluded.query_display,
  last_requested_at = excluded.last_requested_at, request_count = request_count + 1;
```

After the batch: if the first statement's `meta.changes = 0`, re-run the first query of H2 and return that active search (the caller does NOT enqueue; the already-counted IP increment is an acceptable over-count, rule B2). Otherwise `SEARCH_QUEUE.send(...)` then `UPDATE jobs SET enqueued_at = ?, wake_at = ?now + 120000 WHERE job_id = ?`. Rows read ~3, written: searches 2 (row + `uq_searches_active`), jobs 3 (row + `idempotency_key` + `idx_jobs_wake`), recent_queries 2 = 7; the IP counter adds 1.

**H4. Cache hit** (fresh finished search): H2 (<= 5 reads) plus a THROTTLED popularity update, so a flood of identical hits costs reads, not writes:

```sql
INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, request_count)
VALUES (?1, ?2, ?3, ?4, 1)
ON CONFLICT (query_key) DO UPDATE SET request_count = request_count + 1, requests_since_scrape = requests_since_scrape + 1,
  last_requested_at = excluded.last_requested_at
  WHERE recent_queries.last_requested_at < excluded.last_requested_at - 600000;   -- at most one write per key per 10 minutes
-- consequence: `requests_since_scrape` counts distinct 10-minute demand windows, not raw requests (the refresh thresholds 3 and 10 are in those units)
```

No counter, no job, no provider call.

**H5. GET search**

```sql
SELECT s.search_id, s.status, s.failure_code, s.listing_stage, s.nutrition_stage, s.products_total,
       s.nutrition_resolved, s.page_coverage, s.version, s.as_of, s.requested_at, s.completed_at,
       s.ranking_version, s.previous_search_id, r.payload_json, r.computed_at
FROM searches s
LEFT JOIN search_results r ON r.search_id = s.search_id AND r.ranking_version = s.ranking_version
WHERE s.search_id = ?1;
-- only while status IN ('queued','fetching') AND previous_search_id IS NOT NULL: the stale blob to serve (servedFrom 'previous_search')
SELECT p.search_id, p.as_of, p.page_coverage, p.products_total, r.payload_json
FROM searches p JOIN search_results r ON r.search_id = p.search_id AND r.ranking_version = p.ranking_version
WHERE p.search_id = ?2;
-- plus, only for the pages[] summary (cached by version in the ETag path):
SELECT page, state, record_count, evidence_kind, fetched_at, expires_at FROM page_fetch_state WHERE search_id = ?1 ORDER BY page;
```

Reads 2 + <= 5 rows (PK point lookups, clustered range). A `304` path reads only the first row's version (1 row): compare `If-None-Match` before touching `payload_json` is not possible in one statement, so the handler first runs `SELECT version, status, as_of FROM searches WHERE search_id = ?1` (1 row), derives the freshness class F from `as_of` (and, only when F is not `fresh`, reads `budget_periods` + `runtime_flags` for the capacity reason C; the ETag is `...-<F>-<C>`, see data-contracts.md) and only loads the blob on mismatch. Writes 0. While `queued`/`fetching` with no previous results there is no blob: 1 row; with a previous search it is 2 more rows (the `previous_search_id` lookup). The blob is classified at read time (data-contracts.md section 11.1), so a cached `complete` search never reports stale data as fresh.

**H6. Job claim (compare-and-set lease)**

```sql
UPDATE jobs
SET status = 'running', lease_until = ?now + ?lease_ms, wake_at = ?now + ?lease_ms,
    attempts = attempts + 1, updated_at = ?now
WHERE job_id = ?1
  AND (status IN ('queued','waiting') OR (status = 'running' AND lease_until < ?now))
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?now + 2000)   -- early/duplicate deliveries are dropped, the sweeper rescues
  AND deadline_at > ?now AND attempts < max_attempts
RETURNING job_id, search_id, stage, snapshot_id, poll_count, trigger_attempts, deadline_at;
```

Zero rows returned = another consumer holds the lease, the delivery is early (a duplicate or a re-sent message while the real delayed delivery is still pending), the job is terminal, or it is past its deadline: ack the message without work. The handler to run is chosen from the returned `stage`, not from the message body. Reads 1, writes 2 (row + `idx_jobs_wake`). ~7 executions per cold search.

**H7. Trigger: ledger reservation, kill switch and snapshot audit rows.** Ledger effects of every outcome after this point are defined once in provider-budget.md section 5.4. Order of operations in the consumer (each numbered item is a separate round trip; items 1 to 3 are NOT part of the batch in item 4, rule B1):

1. Kill switch and trip: read `runtime_flags.scraping_enabled`, the config `SCRAPING_ENABLED` and `budget_periods.tripped` for the current period (L1 ensures the period row, then L2). Off or tripped -> fail the job `search_capacity_reached` with reason `scraping_disabled`; write nothing else. Within `BOUNDARY_GUARD_MIN` of the UTC month boundary -> `period_boundary`.
2. Idempotency read: `SELECT state FROM budget_ledger WHERE provider=?1 AND period_key=?2 AND entry_id=?3` (entry id = the new `snapshot_id`; a retried consumer reuses the snapshot id stored in `jobs.snapshot_id`). An existing `reserved` entry means the reservation already happened.
3. Reserve: L3 (atomic check-and-reserve with the class share). No row and no existing entry -> fail the job `search_capacity_reached` (reason `allowance_exhausted` or `headroom_reserved`, classified with L2) and write nothing else: no snapshot row, no provider call.
3b. Reset the demand signal (standalone, after L3 succeeded): `UPDATE recent_queries SET requests_since_scrape = 0 WHERE query_key = ?1;`
4. (M3 fencing, closes a gap in this sequence: two consumers across a lease expiry could each reach step 4 with different snapshot ids, and the orphan sweeper could release the reservation before the insert) One `db.batch` whose FIRST statement is a guarded `INSERT ... SELECT ... WHERE EXISTS (the job is `running`, `attempts` equals the claimed attempt, `lease_until >= now`, `snapshot_id` is NULL / the same id / a previous failed or canceled snapshot) AND EXISTS (the ledger entry is still `reserved`)`; the job UPDATE carries the same fence; `changes = 1` on the insert is the only success signal, otherwise the result is `lease_lost` or `reservation_lost` and NO trigger is issued. The provider call function requires the `ReservedTrigger` that only this step can produce and consumes it (single use). Statements (idempotent):

```sql
INSERT INTO fetch_snapshots (snapshot_id, search_id, job_id, provider, status, pages_requested, requested_at)
VALUES (?1, ?2, ?3, ?4, 'requested', ?5, ?6);
UPDATE jobs SET snapshot_id = ?1, trigger_attempts = trigger_attempts + 1, updated_at = ?6 WHERE job_id = ?3;
```

5. The provider call.
6. After the provider returns a ref, retried in-process up to 3 times (immediate, 200 ms, 1 s) if D1 errors:

```sql
UPDATE fetch_snapshots SET provider_ref = ?2, status = 'triggered', triggered_at = ?3 WHERE snapshot_id = ?1 AND provider_ref IS NULL;
UPDATE searches SET status = 'fetching', listing_stage = 'running', version = version + 1, updated_at = ?3 WHERE search_id = ?4 AND status = 'queued';
UPDATE jobs SET stage = 'poll', status = 'waiting', next_attempt_at = ?5, wake_at = ?5 + 120000, updated_at = ?3 WHERE job_id = ?6;
```

The ref is also written to the structured log (`trigger_ok`, internal only) as a manual-recovery handle.

Crash-window analysis (ledger effects in provider-budget.md section 5.1 diagram and queue-lifecycle.md section 4.2): (a) crash after step 3 but before step 4: a `reserved` entry with no snapshot row and no call; the sweeper (L11) finds it after 10 minutes and releases it (L5), safe because the call can only follow the snapshot row; (b) crash after step 4, before or during step 5: a `requested` snapshot row with no ref and a `reserved` entry -> outcome unknown -> the job fails `trigger_outcome_unknown` and the entry is HELD as `uncertain_held` (L6), never re-triggered and never released automatically; (c) crash after step 5 returned, before step 6 lands: same as (b), the full estimate stays held; (d) step 6 fails after retries: same as (c). If L3 succeeded and a later statement fails, the reservation is held until released by the sweeper or resolved: it can only over-count (fail-safe, rule B2). Writes: ledger 1 + snapshot 1 + job 1 + snapshot update 2 + searches 1 + job 2 = 8.

**H8. Ingest persist (one part; whole snapshot on Paid).** Sequence per part: (1) the application de-duplicates the part's records by `ProductId`, first position wins, so that `price_observations` and `products.latest_*` always come from the SAME record; a duplicate that appears in a later part loses on the timestamp guards below; (2) one idempotent data `db.batch`; (3) the checkpoint as ONE guarded statement AFTER the data batch (a CAS miss is not an error, rule B1; the data statements are replay-safe, so a lost race only repeats harmless work). `INSERT` statements are chunked by `floor(100 / columns)`.

```sql
-- products: 22 columns -> 4 rows per statement (88 params).
-- Guard Gm (metadata):  excluded.metadata_fetched_at > products.metadata_fetched_at
-- Guard Gp (price):     excluded.latest_observed_at  > COALESCE(products.latest_observed_at, -1)
-- Strict ">" makes equal-timestamp replays and later duplicates in the same snapshot no-ops, and a late ingest of an OLDER snapshot cannot overwrite newer data.
INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand,
  product_url, image_url, gtin, packaging_json, first_seen_at, last_seen_at, metadata_fetched_at,
  latest_price_minor, latest_list_price_minor, latest_currency, latest_availability, latest_price_state,
  latest_observed_at, latest_snapshot_id)
VALUES (?1,...,?22), (?23,...,?44), (?45,...,?66), (?67,...,?88)
ON CONFLICT (product_id) DO UPDATE SET
  title           = CASE WHEN Gm THEN COALESCE(excluded.title, products.title)             ELSE products.title END,
  brand           = CASE WHEN Gm THEN COALESCE(excluded.brand, products.brand)             ELSE products.brand END,
  product_url     = CASE WHEN Gm THEN COALESCE(excluded.product_url, products.product_url) ELSE products.product_url END,
  image_url       = CASE WHEN Gm THEN COALESCE(excluded.image_url, products.image_url)     ELSE products.image_url END,
  gtin            = CASE WHEN Gm THEN COALESCE(excluded.gtin, products.gtin)               ELSE products.gtin END,
  packaging_json  = CASE WHEN Gm THEN excluded.packaging_json                              ELSE products.packaging_json END,
  metadata_fetched_at = MAX(products.metadata_fetched_at, excluded.metadata_fetched_at),
  last_seen_at    = MAX(products.last_seen_at, excluded.last_seen_at),
  latest_price_minor      = CASE WHEN Gp THEN excluded.latest_price_minor      ELSE products.latest_price_minor END,
  latest_list_price_minor = CASE WHEN Gp THEN excluded.latest_list_price_minor ELSE products.latest_list_price_minor END,
  latest_currency         = CASE WHEN Gp THEN excluded.latest_currency         ELSE products.latest_currency END,
  latest_availability     = CASE WHEN Gp THEN excluded.latest_availability     ELSE products.latest_availability END,
  latest_price_state      = CASE WHEN Gp THEN excluded.latest_price_state      ELSE products.latest_price_state END,
  latest_snapshot_id      = CASE WHEN Gp THEN excluded.latest_snapshot_id      ELSE products.latest_snapshot_id END,
  latest_observed_at      = MAX(COALESCE(products.latest_observed_at, -1), excluded.latest_observed_at);
-- (Gm and Gp stand for the guard expressions above; the written SQL expands them literally.)

-- price_observations: 11 columns -> 9 rows per statement. One row per listed record, price_minor/currency NULL when the listing gave no price.
INSERT OR IGNORE INTO price_observations (product_id, observed_at, snapshot_id, currency, price_minor, list_price_minor,
  unit_price_minor, unit_price_per_value, unit_price_per_unit, availability, price_state) VALUES (...), ...;

-- membership: 7 columns -> 14 rows per statement; first position wins (UNIQUE (search_id, product_id))
INSERT OR IGNORE INTO search_products (search_id, position, product_id, page, position_on_page, attribution, snapshot_id)
VALUES (...), ...;

-- identifiers (gtin / url_hash only)
INSERT OR IGNORE INTO product_identifiers (kind, value, product_id, first_seen_at) VALUES (...), ...;

-- embedded nutrition panels (guarded: an older snapshot cannot overwrite a newer panel)
INSERT INTO nutrition_records (...) VALUES (...)
ON CONFLICT (nutrition_id) DO UPDATE SET protein_g = excluded.protein_g, /* ... all columns ... */ fetched_at = excluded.fetched_at, expires_at = excluded.expires_at
  WHERE excluded.fetched_at > nutrition_records.fetched_at;

-- opportunistic retention for the products of this part (chunks of <= 90 ids): a PK-prefix range delete, no extra index
DELETE FROM price_observations WHERE product_id IN (?1, ?2, /* ... */) AND observed_at < ?cutoff_365d;
```

Then, as separate statements:

```sql
UPDATE fetch_snapshots
SET records_ingested = records_ingested + ?array_entries_in_part,       -- offset checkpoint: ALL array entries consumed, incl. non-objects
    delivered_units  = delivered_units  + ?array_entries_in_part,       -- the provider's unit (provider-budget.md section 7)
    parts_done       = parts_done + 1
WHERE snapshot_id = ?2 AND records_ingested = ?expected_offset;         -- single guarded statement: a replayed part adds nothing
```

Statement counts, rows written and read for the design example are in sections 5.1 and 5.2.

**H9. Finalize listing.**

```sql
-- (1) read: post-dedupe per-page counts; page NULL = unattributed
SELECT page, COUNT(*) AS n FROM search_products WHERE search_id = ?1 GROUP BY page;
```

The application runs `derivePageStates` (data-contracts.md section 7) on these counts plus the snapshot's `proven_empty_pages`, then one `db.batch` of independent idempotent statements:

```sql
INSERT INTO page_fetch_state (search_id, page, state, record_count, evidence_kind, fetched_at, expires_at, snapshot_id)
VALUES (?,?,?,?,?,?,?,?), (...), (...)   -- one row per requested page (<= 5)
ON CONFLICT (search_id, page) DO UPDATE SET state = excluded.state, record_count = excluded.record_count,
  evidence_kind = excluded.evidence_kind, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at,
  snapshot_id = excluded.snapshot_id;

UPDATE fetch_snapshots SET status = 'ingested', record_count = ?products_total, unattributed_count = ?n_null, evidence_kind = ?kind
WHERE snapshot_id = ?;

-- the single SearchStatus rule (data-contracts.md section 9): enriching while products remain; with 0 products complete only if coverage is full
UPDATE searches SET
  status          = CASE WHEN ?products_total > 0 THEN 'enriching' WHEN ?coverage = 'full' THEN 'complete' ELSE 'partial' END,
  listing_stage   = 'done',
  nutrition_stage = CASE WHEN ?products_total > 0 THEN 'running' ELSE 'skipped' END,
  products_total = ?products_total, page_coverage = ?coverage, as_of = ?fetched_at, listing_done_at = ?now,
  nutrition_deadline_at = ?now + 1800000,
  completed_at    = CASE WHEN ?products_total = 0 THEN ?now ELSE NULL END,
  version = version + 1, updated_at = ?now
WHERE search_id = ?1 AND status IN ('queued','fetching');

UPDATE jobs SET stage = 'finalize', status = 'succeeded', wake_at = NULL, finished_at = ?now, updated_at = ?now WHERE job_id = ?;
```

If `products_total = 0` the recent-queries completion mark is written too (`UPDATE recent_queries SET last_completed_at = ?now WHERE query_key = ?`). Writes: pages 3, snapshot 1, searches 1 (+2 index flips when it becomes terminal), jobs 2. Reads: 1 grouped scan of `search_products` (N rows) + ~5.

Pages for a FAILED job (rules R7/R8) use one statement, then the failure writes:

```sql
WITH RECURSIVE n(page) AS (SELECT 1 UNION ALL SELECT page + 1 FROM n WHERE page < ?2)
INSERT INTO page_fetch_state (search_id, page, state, record_count, evidence_kind, snapshot_id)
SELECT ?1, page, ?3, 0, 'none', ?4 FROM n WHERE true       -- ?3 = 'failed' (R7) or 'incomplete' (R8)
ON CONFLICT (search_id, page) DO UPDATE SET state = excluded.state, snapshot_id = excluded.snapshot_id;

UPDATE searches SET status = 'failed', failure_code = ?code, listing_stage = 'failed', nutrition_stage = 'skipped',
  completed_at = ?now, version = version + 1, updated_at = ?now
WHERE search_id = ?1 AND status IN ('queued','fetching');
```

followed (standalone) by the cooldown arm H1b for provider failures. The failure `UPDATE` above is only used for job failures BEFORE finalize, so its status guard is `IN ('queued','fetching')`; a search that has finalized (`enriching`, `complete`, `partial`) is never marked `failed`, because its job already `succeeded`. Later problems (nutrition deadline, late lookups) can only produce `partial`.

**H10. Fan-out selection** (which products need a lookup; chunked <= 90 ids)

```sql
SELECT p.product_id
FROM products p
LEFT JOIN nutrition_lookups nl ON nl.product_id = p.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = p.product_id
WHERE p.product_id IN (?1, ?2, /* ... up to ?90 */)
  AND (nl.product_id IS NULL
       OR (nl.status IN ('no_match','failed') AND nl.next_attempt_at <= ?now)
       OR (nl.status = 'matched' AND nm.expires_at <= ?now));
```

Alternatively `search_products` joins by `search_id` to avoid long `IN` lists (preferred; same row counts, no parameter chunking):

```sql
SELECT sp.product_id
FROM search_products sp
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = sp.product_id
WHERE sp.search_id = ?1
  AND (nl.product_id IS NULL
       OR (nl.status IN ('no_match','failed') AND nl.next_attempt_at <= ?2)
       OR (nl.status = 'matched' AND nm.expires_at <= ?2))
ORDER BY sp.position;
```

Reads ~3 x N (sp scan by PK prefix, then PK probes). The result is split into messages of <= 5 ids. No writes (rows are created at claim).

**H11. Nutrition claim** (per message, products listed explicitly, <= 5). `queued` does not exist: a missing row means "not yet claimed".

```sql
INSERT INTO nutrition_lookups (product_id, status, round, attempts, lease_until, wake_at, updated_at)
VALUES (?1,'in_progress',1,1,?now+?lease,?now+?lease,?now), (?2,...), ...
ON CONFLICT (product_id) DO UPDATE SET
  status   = 'in_progress',
  attempts = CASE WHEN nutrition_lookups.status IN ('matched','no_match','failed') THEN 1                      -- new round: attempts restart
                  ELSE nutrition_lookups.attempts + 1 END,
  round    = CASE WHEN nutrition_lookups.status IN ('matched','no_match','failed') THEN nutrition_lookups.round + 1
                  ELSE nutrition_lookups.round END,
  lease_until = excluded.lease_until, wake_at = excluded.wake_at, updated_at = excluded.updated_at
WHERE (nutrition_lookups.status = 'retry_wait' AND nutrition_lookups.next_attempt_at <= excluded.updated_at)   -- retry only when due
   OR (nutrition_lookups.status = 'in_progress' AND nutrition_lookups.lease_until < excluded.updated_at)      -- crashed consumer
   OR (nutrition_lookups.status IN ('no_match','failed') AND nutrition_lookups.next_attempt_at <= excluded.updated_at)
   OR (nutrition_lookups.status = 'matched' AND nutrition_lookups.wake_at <= excluded.updated_at)             -- revalidation due
RETURNING product_id;
```

All `SET` expressions read the pre-update row, so the `CASE` on `status` is evaluated against the old status. The returned ids are the ones this consumer now owns; products not returned are skipped (done, fresh, not yet due, or leased elsewhere). A product with `retry_wait` whose `next_attempt_at` is in the future is therefore NOT re-processed by an early duplicate delivery. 5 products: reads 5, writes 10 (row + `idx_nutrition_lookups_wake`).

**H12. Nutrition read for the claimed products and reuse by GTIN**

```sql
SELECT p.product_id, p.title, p.brand, p.gtin, nr.nutrition_id AS listing_nutrition_id
FROM products p
LEFT JOIN nutrition_records nr ON nr.nutrition_id = 'listing_embedded:' || p.product_id
WHERE p.product_id IN (?1, ?2, ?3, ?4, ?5);

SELECT nutrition_id, source, fetched_at, expires_at FROM nutrition_records
WHERE gtin = ?1 AND source IN ('usda_fdc','open_food_facts') AND expires_at > ?now LIMIT 1;   -- idx_nutrition_records_gtin
```

Reads ~10 + <= 5 index probes.

**H13. Persist lookup outcomes** (one `db.batch` per message; one set per product)

```sql
INSERT INTO nutrition_records (...) VALUES (...) ON CONFLICT (nutrition_id) DO UPDATE SET protein_g = excluded.protein_g, /* ... */ fetched_at = excluded.fetched_at, expires_at = excluded.expires_at;
INSERT INTO nutrition_matches (product_id, nutrition_id, source, method, score, confidence, verified, matched_name, matched_brand, matcher_version, matched_at, expires_at)
VALUES (...)
ON CONFLICT (product_id) DO UPDATE SET nutrition_id = excluded.nutrition_id, source = excluded.source, method = excluded.method,
  score = excluded.score, confidence = excluded.confidence, verified = excluded.verified, matched_name = excluded.matched_name,
  matched_brand = excluded.matched_brand, matcher_version = excluded.matcher_version, matched_at = excluded.matched_at, expires_at = excluded.expires_at
  WHERE excluded.score >= nutrition_matches.score OR nutrition_matches.expires_at <= excluded.matched_at OR nutrition_matches.matcher_version <> excluded.matcher_version;
UPDATE nutrition_lookups SET status = 'matched', lease_until = NULL, next_attempt_at = NULL, wake_at = ?expires_at,
  resolved_at = ?now, last_error_code = NULL, updated_at = ?now WHERE product_id = ?1 AND status = 'in_progress';
```

`no_match` outcome: no record/match rows; `UPDATE nutrition_lookups SET status = 'no_match', next_attempt_at = ?now + backoff, wake_at = ?now + backoff ...`. Transient failure: `status = 'retry_wait'`, `next_attempt_at = ?now + delay`. The `AND status = 'in_progress'` guard means a stale consumer whose lease expired cannot overwrite a newer outcome. Per matched product: writes ~2 (record + gtin index) + 1 (match) + 2 (lookup row + wake index) = 5; reads ~3.

**H14. Progress, finalize nutrition, materialise results.** After each nutrition message for a search (the message carries `searchId`):

```sql
-- (1) incremental progress (no scan): ?k = products of this search settled by this message
UPDATE searches SET nutrition_resolved = MIN(products_total, nutrition_resolved + ?k), version = version + 1, updated_at = ?now
WHERE search_id = ?1 AND status IN ('enriching','partial')
RETURNING products_total, nutrition_resolved, page_coverage, status, nutrition_deadline_at;

-- (2) only when nutrition_resolved >= products_total (or the sweeper checks): authoritative recount. Products settled by other searches' messages are only seen here.
SELECT COUNT(*) AS pending
FROM search_products sp
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
WHERE sp.search_id = ?1 AND (nl.product_id IS NULL OR nl.status IN ('in_progress','retry_wait'));
```

Materialisation cadence (stateless rule): materialise when `floor(new_resolved / 20) > floor(old_resolved / 20)` (about every 20 products; 9 times for 170 products) and always when `pending = 0` or the status changes. The ranking input query (~5N rows) and the blob upsert:

```sql
-- ranking input (single statement, ~5N rows read)
SELECT sp.position, sp.page, sp.attribution,
       p.product_id, p.identity_kind, p.identity_confidence, p.title, p.brand, p.product_url, p.image_url, p.packaging_json,
       p.latest_price_minor, p.latest_currency, p.latest_availability, p.latest_price_state, p.latest_observed_at,
       nl.status AS lookup_status,
       nm.nutrition_id, nm.method, nm.score, nm.confidence, nm.verified, nm.matched_name, nm.matched_at, nm.expires_at AS match_expires_at,
       nr.source, nr.source_ref, nr.basis_kind, nr.basis_issue, nr.serving_amount, nr.serving_unit, nr.serving_household_text,
       nr.pieces_per_serving, nr.servings_per_package, nr.protein_g, nr.fetched_at AS nutrition_fetched_at
FROM search_products sp
JOIN products p              ON p.product_id = sp.product_id
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = sp.product_id
LEFT JOIN nutrition_records nr ON nr.nutrition_id = nm.nutrition_id
WHERE sp.search_id = ?1
ORDER BY sp.position;

INSERT INTO search_results (search_id, ranking_version, input_version, computed_at, ranked_count, unverified_count, unrankable_count, payload_json)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
ON CONFLICT (search_id, ranking_version) DO UPDATE SET input_version = excluded.input_version, computed_at = excluded.computed_at,
  ranked_count = excluded.ranked_count, unverified_count = excluded.unverified_count, unrankable_count = excluded.unrankable_count,
  payload_json = excluded.payload_json;

-- status: THE rule from data-contracts.md section 9 (pending = 0 -> complete only with full page coverage, else partial)
UPDATE searches SET ranking_version = ?2, nutrition_resolved = ?products_total - ?pending, version = version + 1, updated_at = ?now,
  status = CASE WHEN ?pending = 0 AND page_coverage = 'full' AND status IN ('enriching','partial') THEN 'complete'
                WHEN ?pending = 0 AND status = 'enriching' THEN 'partial'
                ELSE status END,
  nutrition_stage = CASE WHEN ?pending = 0 THEN 'done' ELSE nutrition_stage END,
  completed_at = CASE WHEN ?pending = 0 AND completed_at IS NULL THEN ?now ELSE completed_at END
WHERE search_id = ?1;
```

The blob stores epoch-ms inputs and is classified at read time (data-contracts.md section 11.1). When the status becomes `complete` or `partial` for the first time, `UPDATE recent_queries SET last_completed_at = ?now WHERE query_key = ?` is issued (1 write per search).

Per nutrition message: reads ~38 (claim, product/record/GTIN probes, persist) plus, for the ~every-20-products materialisation, 5N = 850 (N = 170); writes 1 (progress) plus the blob on materialisation (1) plus per-product writes of H13. Over the 34 messages of a cold 3-page search: ~1,300 reads for the messages, ~7,650 for 9 materialisations, ~340 for the one recount; see 5.1.

**H15. Sweeper selects**

```sql
SELECT job_id, search_id, stage, status, snapshot_id FROM jobs
WHERE wake_at IS NOT NULL AND wake_at <= ?now ORDER BY wake_at LIMIT 20;               -- idx_jobs_wake range scan

SELECT product_id, status FROM nutrition_lookups
WHERE wake_at IS NOT NULL AND wake_at <= ?now ORDER BY wake_at LIMIT 40;               -- idx_nutrition_lookups_wake

SELECT search_id, status, nutrition_deadline_at FROM searches
WHERE status IN ('queued','fetching','enriching');                                     -- uq_searches_active scan (active rows only)
```

Each reads only the rows it returns (+ index entries). The partial `WHERE wake_at IS NOT NULL` predicate is repeated so the planner uses the partial index. Idle cost per sweep: ~3 empty range probes.

Sweeper re-send is atomic with the push-forward, so two overlapping sweeps (or a sweep and a live consumer) cannot both re-send:

```sql
UPDATE jobs SET wake_at = ?now + 120000, resend_count = resend_count + 1, updated_at = ?now
WHERE job_id = ?1 AND status IN ('queued','waiting','running') AND wake_at <= ?now AND resend_count < 5
RETURNING job_id, search_id, resend_count;     -- send the message ONLY if a row is returned
-- resend_count already 5: standalone, fails the job
UPDATE jobs SET status = 'failed', last_error_code = 'internal_error', last_error_message = 'too many re-sends', wake_at = NULL, finished_at = ?now, updated_at = ?now
WHERE job_id = ?1 AND status IN ('queued','waiting','running') AND resend_count >= 5;
```

Nutrition lookup sweeps use the same pattern: the claim (H11) is the atomic step; lookups are re-sent in groups of <= 5 only for ids the sweeper's own H11 claim returned. Nutrition deadline: `UPDATE searches SET status = 'partial', completed_at = ?now, version = version + 1 WHERE search_id = ?1 AND status = 'enriching' AND nutrition_deadline_at < ?now`.

**H16. Product detail**

```sql
SELECT p.*, nm.*, nr.* FROM products p
LEFT JOIN nutrition_matches nm ON nm.product_id = p.product_id
LEFT JOIN nutrition_records nr ON nr.nutrition_id = nm.nutrition_id
WHERE p.product_id = ?1;
SELECT observed_at, price_minor, currency, availability FROM price_observations
WHERE product_id = ?1 ORDER BY observed_at DESC LIMIT 30;
```

Reads <= 33.

### 5.1 Per-operation totals for the budget

The default search is now ONE results page. Design example (arithmetic from the model, not measurements): 1 page, ~69 delivered records (observed 62 to 69 per page, relayed by the Overseer), N = 65 unique products (assumed ~6 percent duplicate/sponsored overlap, UNVERIFIED U24), 80 percent of products matched, nutrition batches of 5 (13 messages), a materialisation about every 20 settled products (4 times), nothing cached ("cold"). Rows written include index writes.

| Operation | Rows read | Rows written | Derivation |
|---|---|---|---|
| POST miss (H1 ip, flag/ledger reads, H2, H3) | ~14 | 8 | searches 2, jobs 3, recent_queries 2, ip counter 1 |
| Job deliveries x8 (H6 claim, step updates, H7 incl. ledger L1/L3, snapshot rows, reconcile L4) | ~40 | ~41 | claim 2 + step update 2 per delivery (~33), snapshot rows 6, ledger reserve 1 + reconcile 1 |
| Searches status updates (fetching, listing done, complete) | ~6 | ~6 | |
| Ingest (H8), whole snapshot | ~270 | ~280 | products 65, observations 65, membership 130, identifiers ~6, listing nutrition ~12, progress/delivered 2 |
| Finalize (H9) + fan-out select (H10) | ~260 | ~8 | grouped count 65, fan-out 3 x 65; page row 1, snapshot 1, searches 1, jobs 2 |
| Nutrition x13 messages, excluding materialisation (H11 to H13) | ~490 | ~440 | lookups 4 x 65 = 260, records ~52 x 2 = 104, matches 52, reservation counters ~16, searches progress 13 |
| Materialisation x4 + final recount (H14) | ~1,430 | ~6 | 4 x 5N = 1,300 reads, recount 2N = 130; blob upserts 4, status flips |
| GET polls ~80 (H5) | ~160 | 0 | ~2 rows each |
| **Total, cold, 1 page (N = 65)** | **~2,700** | **~790** | |
| Later pruning of this search (section 9) | ~230 | ~210 | search_products 130, other rows ~12, observations 65 |
| **Lifetime writes per cold search** | | **~1,000** | creation + pruning |
| Sensitivity: cold, 3 pages (N = 170, ~193 records, 34 messages, 9 materialisations) | ~10,900 | ~1,900 (lifetime ~2,420) | previous model, same method |
| Sensitivity: 1 page with 70 percent of nutrition already matched | ~1,700 | ~560 (lifetime ~770) | only ~20 new lookups, 4 messages |
| Fresh cache hit | ~5 | 0 to 2 | H2 reads; throttled `recent_queries` upsert |

Cloudflare capacity on the Free plan for 1-page cold searches, by D1 only: writes 100,000 / ~1,000 lifetime = ~100 per day; reads 5,000,000 / ~2,700 = ~1,850 per day. **These are far above the real limit**: the Bright Data allowance caps the product at about 55 to 72 cold 1-page searches per MONTH (provider-budget.md section 3), i.e. about 2 per day on average, so D1 usage is ~2,000 rows written per day at the monthly ceiling, 2 percent of the daily Free budget. D1 is therefore no longer a binding resource; the allowance is. Figures must be re-measured at M3/M5.

### 5.2 Statement budget per invocation (assumption U10: each batched statement counts toward the Free limit of 50)

| Invocation | Statements (1 page, N = 65; 3 pages, N = 170 in brackets) | Free (50) | Rule |
|---|---|---|---|
| POST miss | H1 ip 1, reads 4, H3 batch 3, enqueue update 1 = 9 | fits | |
| Trigger delivery | claim 1, flag/period reads 3, existing-entry read 1, L3 1, H7 batch 2, ref updates 3 = ~11 | fits | |
| Poll delivery | claim 1, step update 1 = 2 | fits | |
| Ingest, whole snapshot | products 17 (43), observations 8 (19), membership 5 (13), identifiers 1, panels 1 (2), retention 1 (2), progress/delivered 2, claim 1 = ~36 (~83) | fits for 1 page; the 3-page snapshot exceeds the Free limit, so `SNAPSHOT_PART_SIZE` is required there (Paid 1,000 fits) | a 10-record part uses ~12 statements |
| Finalize + reconcile | grouped count 1, H9 batch 4, H10 1, L4 reconcile 1, shadow release 1, first materialisation 3-4 = ~12 | fits alone | If the invocation already used more than 35 statements, `finalize` runs in its own delivery |
| Nutrition message, 5 products, worst case | claim 1; H12 product read 1 + GTIN probes <= 5; `provider_state` read 1; USDA reservation 1 (+ up to 2 extra); per-product outcome either persist (record, match, lookup update = 3 x 5 = 15) OR `retry_wait` update (5), never both for one product, so at most 15; progress update 1; materialisation: rank 1 + blob 1 + searches 1 + recount 1 = 4; `recent_queries` completion mark 1 = 1 + 6 + 1 + 3 + 15 + 1 + 4 + 1 = **32**, or **37** when every product also falls back to Open Food Facts (assumption: one separate OFF reservation statement per product, reservations are not batched across products; +5) | fits | **Statement counter guard**: the repository layer counts statements per invocation; at 45 the consumer stops, marks unprocessed products `retry_wait` (next attempt now + 30 s) and retries the message. On Free use `NUTRITION_BATCH_SIZE` 1 to 2 |
| Sweeper (5-minute cron) | 3 selects + <= 6 re-send updates + <= 6 claims + <= 8 ledger statements (L11 select 1, <= 5 L5 releases per run, L12 1, L13 1) = ~23 | fits | bounded by LIMITs; a larger orphan backlog drains over several ticks |
| Hourly cron, ledger part | L1 1, L9f/lazy flag 1, L9a 1, L9b 1, L9c 2, L9d 1, L9e 1, late check <= 5, auto-trip reads 2 = ~15, plus <= 25 nutrition claims in separate batches | fits | at the boundary only; otherwise L9 statements match no rows |

So "under 50 statements" holds per invocation only for the splits above; the whole pipeline is not a single invocation.

## 6. Index justification

Every hot-path query (H1 to H16) is served by a primary key or the indexes below. The only bounded scans are in maintenance: the daily search prune (a few thousand `searches` rows, section 9) and the designed (not yet implemented) orphan audit.

| Index | Table | Serves | Extra writes |
|---|---|---|---|
| PK `(search_id, position)` | `search_products` | ordered read of one search | 0 (clustered) |
| `UNIQUE (search_id, product_id)` | `search_products` | dedupe invariant, `product -> position` joins | 1 per row |
| PK `(product_id, observed_at, snapshot_id)` | `price_observations` | idempotent insert, history range scan, opportunistic per-product retention delete | 0 |
| `uq_searches_active` | `searches` | one active run per key; active scan for sweeper | 1 per insert; membership flips on terminal |
| `idx_searches_key_done` | `searches` | latest finished search per key | 1 when a search becomes terminal |
| `idx_jobs_wake` | `jobs` | sweeper | ~2 per claim (old entry removed, new added) |
| `jobs.idempotency_key UNIQUE` | `jobs` | idempotent job creation; lookup of the one job of a search (`'search_fetch:' || search_id`) so no `jobs(search_id)` index is needed | 1 per job |
| `idx_nutrition_lookups_wake` | `nutrition_lookups` | sweeper, revalidation | ~2 per state change |
| `idx_nutrition_records_gtin` | `nutrition_records` | reuse nutrition across ASINs with the same GTIN | 1 per record with GTIN |
| `uq_fetch_snapshots_provider_ref` | `fetch_snapshots` | never record the same provider snapshot twice | 1 per snapshot |
| `idx_fetch_snapshots_search` | `fetch_snapshots` | prune by search, per-search lookup | 1 per snapshot |
| `idx_recent_queries_last` | `recent_queries` | recent list, 200-cap prune | 1 per effective upsert |
| PK `(provider, period_key, entry_id)` | `budget_ledger` | all ledger statements L1 to L11 (period prefix range for the `SUM`) | 0 (clustered) |

Deliberately NOT indexed: `search_products(product_id)` (nothing queries "which searches contain product X" in v1), `products(gtin)` (reverse lookup uses `product_identifiers`), `searches(requested_at)` (the daily prune scans a few thousand rows; revisit if searches exceed ~50,000), and `price_observations(observed_at)`: an `observed_at` index would add one write per observation (~170 per cold search, +9 percent of the write budget) only to support a global age scan; instead old observations are deleted opportunistically per product during ingest (H8, a PK-prefix range delete) and with the product when a product is pruned (section 9), so a product that is never seen again keeps its history only until the monthly product prune.

## 7. EXPLAIN-style reasoning (to be confirmed in M3 with `EXPLAIN QUERY PLAN`)

| Query | Expected plan | Failure signal |
|---|---|---|
| H2 first | `SEARCH searches USING INDEX uq_searches_active (search_key=?)` | `SCAN searches` |
| H2 second | `SEARCH searches USING INDEX idx_searches_key_done (search_key=?)` with ordered index, no temp b-tree | `USE TEMP B-TREE FOR ORDER BY` |
| H5 | `SEARCH searches USING PRIMARY KEY`, `SEARCH search_results USING PRIMARY KEY (search_id=? AND ranking_version=?)` | scan of `search_results` |
| H6 | `SEARCH jobs USING PRIMARY KEY` | any scan |
| H10/H14 | `SEARCH search_products USING PRIMARY KEY (search_id=?)`, then PK probes of `products`, `nutrition_*` | `SCAN` of any joined table |
| H15 | `SEARCH jobs USING INDEX idx_jobs_wake (wake_at<?)` | `SCAN jobs` (predicate mismatch with the partial index) |
| H16 history | `SEARCH price_observations USING PRIMARY KEY (product_id=?)` | temp b-tree for ORDER BY |

A test asserts the plan text contains the expected index names for each hot query (miniflare/SQLite), so an accidental predicate change cannot silently introduce a scan.

## 8. Cross-references to pagination and freshness

- Per-page state, evidence and expiry: `page_fetch_state`, `fetch_snapshots.evidence_kind`, `search_products.attribution` implement data-contracts.md section 7 verbatim; rows for pages 2..N are created `attribution_unknown`/`incomplete` per rules R3 to R5 and never `fetched_*` without evidence.
- Expiry timestamps: `page_fetch_state.expires_at` = `fetched_at + searchList.freshMs` (24 h) or `+ emptyPageFreshMs` (6 h) for `fetched_empty`; `nutrition_matches.expires_at` and `nutrition_records.expires_at` = `+ nutritionMatched.staleMs` (180 d) with the fresh boundary (90 d) computed from `matched_at`; `nutrition_lookups.next_attempt_at` follows `nutritionNoMatch`/`nutritionFailedRetryMs` (data-contracts.md section 12).

## 9. Retention and pruning (scheduled maintenance, bounded per run)

Deletes count as rows written; each statement is bounded (`LIMIT`) and ordered children-first.

| Data | Retention | Mechanism |
|---|---|---|
| `fetch_snapshots` | 30 days after `fetched_at` | matches the provider download window (verified 2026-10-09); delete with their search |
| `searches` + `search_products` + `page_fetch_state` + `search_results` + `jobs` | a search that is NOT the latest finished run of its `search_key` is pruned 30 days after `completed_at` (failed searches and their jobs: 14 days). **The latest finished run per `search_key` is never pruned before 365 days**, because the app serves expired lists when the monthly allowance is exhausted (provider-budget.md section 8.5) | daily, <= 40 searches per run (~210 deleted rows each for a 1-page search, ~350 for 3 pages; LIMIT-bounded statements, remainder on the next tick) |
| `budget_periods` + `budget_ledger` | 24 months | monthly; a few hundred rows per month |
| `price_observations` | 365 days | opportunistic per-product delete during ingest (H8); with the product when the monthly product prune removes it (no `observed_at` index, section 6) |
| `products` | not seen for 365 days and not referenced by any `search_products` | monthly pass |
| `nutrition_matches` / `nutrition_records` | `nutrition_records` unreferenced by any match and older than 365 days; matches follow product deletion | monthly |
| `nutrition_lookups` | follow product deletion | monthly |
| `recent_queries` | newest 200 rows by `last_requested_at` (prototype `MAX_QUEUE_ITEMS = 200`, preserved), EXCEPT rows with `curated = 1` or `last_completed_at IS NOT NULL` within 365 days (they feed suggestions and curation) | daily |
| `rate_limit_counters` | rows with `window_end < now - 2 days` | daily |
| `provider_raw_records` (if ever enabled) | 14 days | daily |

**Implemented subset (M8).** The daily cron (`0 3 * * *`, `runDailySweep` in `worker/src/scheduled/sweeper.ts`, `worker/src/db/prune.ts`) implements only: the search family (`fetch_snapshots`, and `searches` with `search_results`, `page_fetch_state`, `search_products`, `jobs`, with the protections for active searches, previous-list serving, recovery references and open ledger holds), `rate_limit_counters`, and `recent_queries`. It is a **dry run by default**: rows are counted and reported (`sweep_daily`, `mode:"dry_run"`) but never deleted. Deletes happen only when the env var `PRUNE_APPLY` is exactly the string `"true"` (any other value or unset is a dry run). Still **policy-only, not implemented, and needing explicit approval** because they cascade over product/nutrition provenance and the audit ledger: monthly `products`, `nutrition_records`/`nutrition_matches`/`nutrition_lookups`, the 24-month `budget_periods`/`budget_ledger` pass, and `provider_raw_records`; `price_observations` remains opportunistic during ingest.

## 10. Raw provider payload storage

| Option | Fit | Decision |
|---|---|---|
| Whole snapshot in a D1 row | One row counts as one row written regardless of bytes, but the 2 MB row limit (verified 2026-10-09) is below the estimated 3 to 8 MB for ~190 records (UNVERIFIED U7), and storage is shared with hot data | No |
| Chunked across rows | Many rows, more writes, complexity, read-amplified on replay | No |
| R2 | New resource, new bindings, billing and lifecycle rules; not needed for correctness | Not in v1 (optional later; would be the place for raw snapshot archives) |
| Do not store | Normalised fields, `packaging_json` (cues included) and listing nutrition panels are persisted; Bright Data keeps a snapshot downloadable for 30 days (verified 2026-10-09), so a re-parse of a recent snapshot is possible (whether re-download is billed: UNVERIFIED U6) | **Default** |
| Bounded debug excerpt | Table below: one row per product, <= 64 KB, truncated, off by default (`STORE_RAW_RECORDS=false`), on in staging to harvest fixtures; pruned at 14 days | Designed, NOT in the initial migration |

```sql
-- OPTIONAL, not part of 0001: enable only with an explicit decision
CREATE TABLE provider_raw_records (
  product_id   TEXT NOT NULL REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED,
  snapshot_id  TEXT NOT NULL,
  captured_at  INTEGER NOT NULL,
  body_json    TEXT NOT NULL CHECK (length(body_json) <= 65536),
  PRIMARY KEY (product_id, snapshot_id)
) WITHOUT ROWID;
```

Differs from the prototype, which stored every snapshot's full `raw_json` plus per-item `raw_json` in SQLite. That was convenient for re-parsing (the enricher re-read items) but duplicates the data twice and has no size cap.

## 11. Tradeoffs

| Choice | Benefit | Cost | Why acceptable |
|---|---|---|---|
| Normalised tables (products, observations, nutrition split in three) | reusable facts, price history, confidence lifecycle, small row rewrites | more tables and joins than the prototype's three | joins are PK probes; blob materialisation removes joins from the read path |
| Materialised result blob | 1-row reads, reproducibility, no ranking CPU on GET | duplicate data; rewritten about every 20 settled products | blob is ~140 KB; ~9 writes per search; recomputable from tables; freshness classified at read time so nothing is frozen |
| `WITHOUT ROWID` everywhere | ~half the index writes | wide rows are slower to split; cannot change later without rebuild | rows are small (< 1 KB except blobs); D1 write budget is the scarce resource |
| CHECK constraints on enums | invalid states impossible | changing an enum needs a table rebuild migration | enums are stable; rebuild is a documented pattern (section 12) |
| Lookup rows created at claim | about -340 writes per 170-product search | pending products need LEFT JOIN logic | one query pattern, tested |
| No raw payload | -storage, -writes | cannot re-parse after 30 days without re-scraping | normalised fields and cues kept; fixtures harvested in staging |
| FKs declared, not relied on | works whichever way D1 behaves | duplicate integrity code | U2 unresolved |

## 12. Migration strategy (notes only; no migration files in this task)

- One forward-only numbered SQL file per change, applied with the D1 migrations tooling to a local D1 first (tests), then staging, then production. Remote application of migrations requires explicit user approval (CLAUDE.md safety list). Record a Time Travel restore point (7 days on Free, verified 2026-10-09) before each remote migration.
- `0001_init` creates every table in section 3 except `provider_raw_records`. Later changes are additive (`ALTER TABLE ... ADD COLUMN` nullable or defaulted). SQLite cannot alter a `CHECK` or `WITHOUT ROWID`; adding an enum value means: create `<table>_new`, copy in chunks that respect the write budget, rename. Plan for it by keeping enums in one TS file that generates the `CHECK` text (data-contracts.md section 15 test).
- `0002_job_failure_provider_disabled` (M5 closeout) is the first use of that pattern: `jobs` is renamed, recreated with the extended `last_error_code` CHECK, copied row for row, the old table dropped and `idx_jobs_wake` recreated (nothing references `jobs(job_id)`; one D1 migration batch, so atomic). It is tested over a populated 0001 database (`test/unit/migration-0002.test.ts`, real SQLite) and its CHECK list is compared with `JOB_FAILURE_CODES` over the concatenated migrations (`enum-drift.test.ts`). Remote application still needs explicit approval and a Time Travel restore point first.
- Data migrations that rewrite many rows (rebuilds, ranking version bumps) run as scheduled, bounded passes, not in one invocation (50 queries / 100,000 rows-written-per-day budget on Free).
- `ranking_version` bump: write new `search_results` rows lazily on next read of a search whose `ranking_version` differs; old rows pruned with the search.
- Never edit an applied migration; fix forward.

## 13. Relationship to the Python prototype tables

| Prototype table (SQLite) | Columns | TypeScript/D1 mapping | Notes |
|---|---|---|---|
| `snapshots` PK `(query_key, pages_to_search)` | `query`, `marketplace_url`, `snapshot_id`, `fetched_at`, `raw_json` | `fetch_snapshots` (+ `searches.search_key`) | one row per run, not overwritten per key; no raw payload; `snapshot_id` becomes `provider_ref` |
| `items` PK `(query_key, page, item_index)` | `asin`, `product_url`, `raw_json`, `fetched_at` | `products` + `search_products` + `price_observations` | page may be NULL (unattributed); duplicates collapsed by `UNIQUE (search_id, product_id)`; prices become history |
| `cursors` PK `(query_key, page)` | `next_index` | not mapped | server-side per-page cursors were a CLI convenience; the API is stateless (`limit`/`cursor` query params over the materialised result) |
| `nutrition_enrichment` PK `item_key` | match fields, nutrients, `source_payload_json`, `status`, `error_message` | `nutrition_records` + `nutrition_matches` + `nutrition_lookups` | `item_key` -> `ProductId` (marketplace-scoped); `status` `matched/no_match/error` -> `NutritionLookupStatus` |
| `request_queue` + `queue_meta` | `query_key`, `sequence`, `request_count` | `recent_queries` | LIFO `sequence` dropped; cap 200 preserved |

### 13.1 One-off import of the prototype cache: worth it?

I did not open `.cache/` (out of scope), so the following is a decision framework, not a measurement.

- Value: under the free-allowance MVP this is more attractive than before. The SQLite cache may hold already-delivered Bright Data records (the prototype scraped e.g. 193 records in one 3-page run, relayed by the Overseer); importing a recent result as the first cached search of a curated query saves ~69 records per query (about 1.4 percent of the monthly pool each). Prices are as old as the scrape: still within the 90-day stale window (rankable with `price_stale`) if the scrape is recent, `unrankable: price_expired` beyond 90 days. USDA/OFF payloads (`nutrition_enrichment.source_payload_json`) re-normalised with the basis-aware adapters seed `nutrition_records` and `nutrition_matches` without spending the 1,000-requests/hour USDA budget (verified 2026-10-09).
- Risks: prototype matches have no confidence tier beyond `match_score` (map: score 100 with GTIN -> `verified`; otherwise recompute with the TS matcher); OFF rows may be mixed-basis (must be re-derived from the stored payload, never from stored nutrient columns); item keys are not marketplace-scoped.
- Recommendation: not part of v1 scaffolding, but a good first post-gate task: a separate read-only import that operates on a COPY of the SQLite file, creates one finished `searches` row per cached query (`provider = 'brightdata'`, snapshot flagged imported, `as_of` = the original `fetched_at`), and records the imported records as a `seed` ledger entry only if they were scraped in the CURRENT month (so the ledger reflects real consumption). Decide after counting cached queries, their ages, and whether this month's credits were already consumed (U29). Needs explicit user approval (reads `.cache/`).
