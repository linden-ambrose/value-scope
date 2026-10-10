-- ValueScope initial schema (docs/database-design.md section 3). Plain DDL; D1 wraps migrations itself.
-- Excludes provider_raw_records (section 10, deferred). Tables are ordered parents first.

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
  last_error_code   TEXT CHECK (last_error_code IN ('trigger_rejected','trigger_retries_exhausted','trigger_outcome_unknown','snapshot_failed','snapshot_canceled','snapshot_deadline_exceeded','download_failed','payload_invalid','ingest_failed','search_capacity_reached','canceled_by_admin','internal_error')),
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

-- Seed runtime flags: scraping off until the pre-live gate; no external trip.
INSERT INTO runtime_flags (flag, value, reason, updated_at) VALUES
  ('scraping_enabled', 0, 'default off until the pre-live gate', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('external_trip', 0, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000);
