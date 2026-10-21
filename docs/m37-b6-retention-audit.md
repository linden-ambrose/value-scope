# M37 B6/B5: full-mode data storage, retention and IP hashing audit

Read-only code audit. Paths are under `worker/`. This describes full mode (D1 + queues + crons: `wrangler.jsonc`, staging configs, local). It does not describe the production website-first release (section 6). No retention numbers are invented: the only numbers below are constants already fixed in code, and each says so.

## 1. Summary table

| Cat | Tables / column groups | Visitor data? | Pruned today (code) | Deletion runs |
|---|---|---|---|---|
| 1 Visitor-related | `rate_limit_counters` (`ip:<hash>:<day>`, `admin_fail:<hash>:<hour>`); `recent_queries` (query text); `searches.query_normalized/query_display` | Yes: derived from IP, and visitor-typed text | counters: `window_end` older than 2 d; recent_queries: keep newest 200 + curated + completed < 365 d; searches: see cat 2 | Daily 03:00 UTC; dry run unless `PRUNE_APPLY === "true"`; never applied in any shipped config |
| 2 Search processing | `searches` (rest), `jobs`, `page_fetch_state`, `budget_ledger`, `budget_periods`, `runtime_flags`, `provider_state`, `nutrition_lookups`, `rate_limit_counters` `fail:`/provider keys | Indirect (`searches` ties a query text to timestamps) | searches/jobs/page_fetch_state: 30 d / 14 d / 365 d rules; ledger, periods, flags, provider_state, nutrition_lookups: none | Same daily prune (searches family only) |
| 3 Reusable results | `search_results`, `search_products`, `fetch_snapshots` (and the dedup keys `search_key`, `idempotency_key`) | Derived from query text only | Deleted with their parent search; snapshots also 30 d standalone | Same daily prune |
| 4 Product / nutrition evidence | `products`, `product_identifiers`, `price_observations`, `nutrition_records`, `nutrition_nutrients`, `nutrition_matches`, `label_evidence` | No | `price_observations` only (365 d, opportunistic at ingest). All others: none (policy only, prune.ts:4-5) | Ingest-time delete only; no cron |
| 5 Aggregate metrics | `ops_snapshot` (log event, no table); `budget_periods`/`budget_ledger` usage counts | No | n/a (not a table); budget rows: none | Hourly cron emits a log event |

Key findings: (a) nothing stores a raw IP; (b) no pruning is ever applied unless an operator sets `PRUNE_APPLY="true"`, and no config in the repo sets it, so in full mode all visitor-related rows are currently kept indefinitely; (c) `IP_HASH_SALT` is only partly enforced (section 5).

## 2. How deletion actually runs

- Cadence: `src/app/scheduled.ts:7` `CRONS = {*/5, 0 *, 0 3 * * *}`; the daily cron calls `runDailySweep` (scheduled.ts:53). `wrangler.jsonc:53`, `wrangler.staging.jsonc:54` and `wrangler.staging.example.jsonc:54` declare the three crons. `wrangler.production.jsonc` declares none.
- Gate: `src/app/compose.ts:167` `const pruneApply = e.PRUNE_APPLY === "true"` (exact string). `src/scheduled/sweeper.ts:780` maps it to `mode = pruneApply === true ? "apply" : "dry_run"`, then `pruneRetention` (sweeper.ts:783). In dry run only SELECT/COUNT run (prune.ts:16, 219-228).
- No config sets `PRUNE_APPLY`: `wrangler.jsonc` vars hold only `SCRAPING_ENABLED:"false"` (:55-57); staging configs say "no PRUNE_APPLY" (wrangler.staging.jsonc:6). `docs/m10-staging-evidence.md:104` records that the staging cron can only dry-run; `docs/m11-operational-evidence.md:14` says the daily sweep was "never observed". So the apply path has never run against real data in any recorded evidence.
- Limits per run (`PRUNE_LIMITS`, prune.ts:33-38): 40 searches, 100 standalone snapshots, 1000 rate-limit counters, 500 recent_queries. A backlog drains over several daily runs (`hasMore`).
- Failures are reported in the report/alert `prune_error` (scheduled.ts:25), never thrown.
- Other deleters outside prune.ts: `db/ingest.ts:19,528` (price_observations, 365 d); `db/nutrient-rows.ts:90,213,259` and `db/label-ingest.ts:486-487` (replacing nutrient/label rows on refresh, not retention). There is no per-visitor, per-query or erasure-on-request delete path in code.

## 3. Per category and table

### Category 1: visitor-related

**`rate_limit_counters`** (`migrations/0001_init.sql:278-282`: `counter_key`, `count`, `window_end`). The key text carries the client data (comment at :279):
- `ip:<32-hex>:<yyyymmdd>`: per-client daily creation limit (written `db/search.ts:111`, key built `http/handlers-public.ts:365`, `http/client-key.ts:120`).
- `admin_fail:<32-hex>:<yyyymmddhh>`: admin lockout (`http/admin-auth.ts:62-65, 99`).
- Non-visitor keys in the same table: `usda_fdc:`, `off_search:`, `off_product:` windows and `fail:<searchKey>` cooldown (`db/search.ts:133`; the search key embeds the query text).
- Retention: prune.ts:282-297, `window_end < now - 2 d` (`RETENTION.rateLimitDays = 2`, prune.ts:27), 1000 rows/run. The 2 days is a fixed code constant.
- Dependencies: the counter must live for its window (day for `ip:`, hour for `admin_fail:`, cooldown length for `fail:`) or the limit/lockout/cooldown resets. Deleting after the window has no functional cost (window is part of the key).
- Privacy: IP-derived (section 5). Indefinite if apply is off.
- Approach: delete as soon as the window has ended; owner to set the grace period (the existing 2 d constant exceeds the longest window).

**`recent_queries`** (`0001_init.sql:266-276`: `query_key`, `query_display`, `last_requested_at`, `last_completed_at`, `curated`, `requests_since_scrape`, `request_count`). Written on every search create and cache hit (`db/search.ts:300, 363`); `last_completed_at` set at `:407`. No per-visitor id is stored, but the text is whatever visitors typed.
- Retention: prune.ts:299-325. Deletes rows where `curated = 0` AND not completed within 365 d AND not in the newest 200 by `last_requested_at`; 500/run. 200 and 365 are fixed constants (prune.ts:28-29).
- Dependencies: `requests_since_scrape`/`curated` drive refresh demand and the curated ceiling (`db/read.ts:60` `QUERY_STATS_SQL`); a missing row reads as non-curated, zero demand. The public "recent queries" route was removed from the public API (handlers-public.ts:601 now only holds health; index.ts:70 comment); the table is no longer displayed to visitors but is still written and read for demand signals.
- Privacy: free text typed by visitors, kept up to the 200-newest window regardless of age (the newest 200 are never pruned), plus 365 d for completed ones. Free text could contain personal data.
- Approach: shortest period compatible with the refresh-demand window; consider whether the text needs keeping at all once the demand counter is derived; owner to set.

**`searches.query_normalized`, `query_display`, `search_key`, `requested_at`** (`0001_init.sql:135-137,153`): the same visitor text plus a request timestamp, without a visitor id. Retention in cat 2.

**Request ids**: `safeRequestId` ids appear in response headers and logs only (`http/headers`, website-first.ts:13); no table column stores them. Log retention is Cloudflare's, not controlled by this code.

### Category 2: search-processing state

- **`searches`** (`0001_init.sql:133-160`). prune.ts:108-122 (`PRUNABLE`): a search is deletable when (a) finished (`complete|partial`) and not the latest for its `search_key`, older than 30 d (`nonLatestFinishedDays`, :23); (b) `failed`, older than 14 d (:24); (c) finished AND latest for its key, older than 365 d (:25). Age is `COALESCE(completed_at, updated_at)`. Never deleted while: it is `previous_search_id` of an active search, its job is `queued|running|waiting`, or a snapshot has an open ledger hold `reserved|uncertain_held` (prune.ts:93-112). Non-terminal searches are never candidates. 40/run (:34). Children are deleted first, same batch (prune.ts:211-238). Dependencies: the latest finished search per key is the cache served to repeat visitors (`idx_searches_key_done`, :165); `uq_searches_active` (:162) dedups concurrent identical requests; early deletion forces re-scraping (provider spend).
- **`jobs`** (`:236-264`; `idempotency_key` UNIQUE `search_fetch:<searchId>`): deleted with the parent search (prune.ts:124,218). Non-terminal jobs protect the search. Dependency: duplicate queue delivery relies on the key and CAS fields; a job is only removed after its search is old, so idempotency is not at risk.
- **`page_fetch_state`** (`:220-234`): same, with the parent search. Holds per-page coverage/expiry; deleting it loses page freshness for that search only.
- **`budget_ledger`, `budget_periods`** (`:291-332`): NOT pruned (prune.ts:5). No visitor data (`search_id`, `snapshot_id` are internal ids; `reason` is operator text). Dependencies: the ledger is the provider spend record (rule B1, L1-L14); deleting any row can under-count usage and let the free allowance be exceeded; `snapshot_id` deliberately has no FK (`:314`).
- **`runtime_flags`, `provider_state`** (`:284-289, 334-339`): singletons/provider rows, no pruning, no visitor data.
- **`nutrition_lookups`** (`:118-131`): sweeper state per product, not pruned; no visitor data.
- Approach: keep searches only as long as the cache and refresh window need; the owner chooses the periods (existing values above are code defaults, not privacy-reviewed). Keep ledger for as long as the provider billing period needs.

### Category 3: reusable search results

- **`search_results`** (`:181-191`, `payload_json` up to 1.5 MB), **`search_products`** (`:168-179`), **`fetch_snapshots`** (`:193-218`): children of `searches`, deleted in the same transaction-batch as the parent (prune.ts:124). `fetch_snapshots` additionally: `fetched_at < now - 30 d` for searches not in this run's selection, not held, not belonging to non-terminal searches or active jobs (prune.ts:246-280; `fetchSnapshotDays = 30`, :26), 100/run.
- Dependencies: snapshots feed ledger reconciliation (`delivered_units`) and are protected while a hold is open; `products.latest_snapshot_id` and `price_observations.snapshot_id` are intentionally FK-less so snapshots can go first (`0001_init.sql:25,47`). `provider_ref` is internal only. Dedup keys (`search_key`, `uq_fetch_snapshots_provider_ref`) vanish with their rows.
- Privacy: no visitor identity, but rows are linked to a query text and a request time through `search_id`.
- Approach: same horizon as the parent search; owner to set.

### Category 4: product and nutritional evidence

- Tables: `products`, `product_identifiers`, `price_observations` (`0001_init.sql:4-56`), `nutrition_records`, `nutrition_matches` (:58-116), `nutrition_nutrients` (`0003:13-`), `label_evidence` (`0004:11-`, plus `source_key` `0005:7`).
- Retention: `price_observations` only: rows older than 365 d (`RETENTION_MS`, `db/ingest.ts:19`) for the products in the part being ingested, executed inside the ingest batch only when the snapshot is `ready` (ingest.ts:528). This is opportunistic, so products that are never re-ingested keep their history. All other tables: none, "policy only" (prune.ts:4-5). `nutrition_records.expires_at` and `nutrition_matches.expires_at` drive re-fetch freshness, not deletion.
- Dependencies: matches, records and label evidence are the reusable ranked evidence and OCR reuse (`source_key`, `bundle_hash`); deletion sooner costs re-fetch/re-OCR and external API calls (USDA/OFF limits). `label_evidence` holds image sha256 and OCR provenance, no image bytes or URL (`0004` header).
- Privacy: public marketplace and database data, no visitor data. Seller/brand names and product text are third-party content.
- Approach: retain while it serves ranking and is within provider terms; owner to set; no visitor-privacy driver.

### Category 5: non-identifying aggregates

- `ops_snapshot` is a structured log event emitted by the hourly cron (`app/scheduled.ts:31-45`, from `db/ops.ts` read-only counts: queue counts, oldest age, jobs overdue, ledger reserved/held units, three flags). It is not a table and has no migration. Retention is that of the Cloudflare log, outside this code.
- Budget usage lives in `budget_periods`/`budget_ledger` (cat 2); counts are non-identifying but rows carry `search_id`.
- The daily `sweep_daily` log event carries only row counts (scheduled.ts:53-78).

## 4. Dependencies when deleting too soon (short)
Counters before window end (limits reset), `fail:` cooldown (repeated failing scrape), active searches/jobs (protected in code), ledger rows (budget safety), latest finished search (cache miss, extra provider cost), `nutrition_*` (extra API calls). Everything prune.ts removes is guarded by the protection predicates in prune.ts:93-122 and re-checked in each DELETE.

## 5. B5: IP hashing and IP_HASH_SALT

Code paths that derive an identifier from an IP (only these; grep of `CF-Connecting-IP` finds one reader):
1. `http/client-key.ts:114` reads only `CF-Connecting-IP` (X-Forwarded-For is deliberately ignored), canonicalises to `v4:a.b.c.d` or IPv6 `/64` (:76-89).
2. `client-key.ts:113-118` `clientBucket`: salt set -> `HMAC-SHA256(IP_HASH_SALT, identity)` truncated to 32 hex; salt missing/empty -> `u` + unsalted `SHA-256(identity)` (32 hex) with `saltMissing: true`; no parseable address -> shared bucket `unknown`. Raw IP never stored or logged (client-key.ts:7-8).
3. Public path: `http/handlers-public.ts:363-366` (POST search create) -> `ip:<bucket>:<day>` row in `rate_limit_counters`; alert `ip_hash_salt_missing` with `path:"post_searches"` (:364, helper `http/admin-auth.ts:67-74`).
4. Admin path: `http/admin-auth.ts:62-65, 89-90` -> `admin_fail:<bucket>:<hour>`; same alert with `path:"admin"`.
5. Salt wiring: `http/app-deps.ts:140` `ipHashSalt: nonEmpty(e["IP_HASH_SALT"])` (null when unset or empty); `app/compose.ts:138` redacts it in logs.

Safeguards requiring the salt:
- Hard: `http/handlers-admin.ts:408-410, 417`: ENABLING scraping via the admin route is refused with no write (400 `readiness_blocked:ip_hash_salt_missing`) while the salt is unset; disabling is always allowed. `docs/deployment-readiness.md:49` states the same.
- Soft: the public search endpoint and admin auth still work without the salt, using unsalted SHA-256 buckets and emitting an alert on each request. The unsalted hash of an IPv4 address is trivially reversible by enumeration (client-key.ts:5).

Status: the salt is ENFORCED only as a gate on enabling scraping through the admin route (a runtime flag). It is only RECOMMENDED ("recommended before public traffic", deployment-readiness.md:49) for serving requests, because the fallback keeps working. Scraping also stays off by default (`SCRAPING_ENABLED:"false"`). The gate lives only in the admin handler; a flag set earlier or a config-only change that bypasses that route would not re-check the salt (I did not trace other writers of `runtime_flags`). Also, if the salt is later changed, existing `ip:` keys no longer match (harmless; they expire).

## 6. Production website-first release stores nothing
- `wrangler.production.jsonc`: no `d1_databases`, no `queues`, no `triggers`/crons, no routes (comment :3); vars only `SCRAPING_ENABLED:"false"`, `VALUESCOPE_MODE:"website_first"` (:15-18).
- `src/index.ts:32` routes to `handleWebsiteFirst` when `isWebsiteFirst(env)`; `website-first.ts:17-24` is true when mode is `website_first` OR the DB binding is absent or null (fail closed). `index.ts:42-44` returns from `queue()` untouched. The header (`website-first.ts:1-4`) states it never calls `buildHttpDeps`/`buildAppDeps`, never reads `env.DB`, never constructs a provider, never calls `fetch`. No `scheduled` cron fires because none is declared.
- Search create in this mode validates the body and answers capacity-off (`website-first.ts:35-52`, `WEBSITE_FIRST_CAPACITY_MESSAGE`); no counter, no query text is written, no `CF-Connecting-IP` is read (grep of the file finds no IP header read).
- The only side effect is the contact form (`/api/contact`, `website-first.ts:61`, `http/contact.ts`) via the optional `CONTACT_EMAIL` binding. That sends an email through Cloudflare Email Service and is outside D1. Its content is held in the mailbox and Cloudflare, not in this code; the privacy policy should cover it separately (not audited in detail here).

## 7. Surprises / open questions for the policy
1. Visitor-related rows are kept indefinitely in full mode today: `PRUNE_APPLY` is set nowhere, so the 2 d counter prune and the others are dry runs only.
2. `recent_queries` keeps the newest 200 visitor query texts with no age limit, and completed ones for 365 d (fixed constants).
3. `searches` keeps the latest finished search per key (with query text) for 365 d, and nothing implements erasure on request.
4. The unsalted fallback is live behaviour, not an error; only scraping enablement is blocked.
5. `fail:<searchKey>` counters embed query text in `rate_limit_counters`, so that table is not purely hashed-IP data.
6. Log retention (`ops_snapshot`, alerts, request ids) is a Cloudflare setting, not controlled in code.

## 8. M42 owner clarification (2026-10-20): what counts as personal data (future full mode only)
The findings in §1-§7 stand. They are **future full-mode prerequisites**, not exposures of the website-first release
(§6). No D1, pruning, ranking, queue or provider code was changed.

**Owner position (not legal advice; re-assess with counsel under N9 before full mode):** ordinary shared product-search
keywords and reusable cached results are not personal data merely because visitors requested them.

| Class | Examples (tables) | Treatment |
|---|---|---|
| A. Shared, non-identifying application data | normalised product keywords (e.g. "whey protein"), cached `search_results`/`search_products`, rankings, `fetch_snapshots`, cat 4 product and nutrition evidence | Keep as long as it is operationally useful. No arbitrary deletion period. Refresh and replace by freshness rules. |
| B. Free text that identifies a person or is sensitive | a query containing a name, email address, phone number, address or health detail | Do not keep beyond the request. Future work: detect and refuse to cache or list it; give it a short retention; delete on request. |
| C. Query records linkable to a person through other data | `searches`/`recent_queries` rows joined with timestamps, request ids, or counters near in time | Minimise linkage. Keep no per-visitor history, store no IP or request id with query rows, and use coarse timestamps where possible. |
| D. IP-derived identifiers, operational logs, abuse counters | `rate_limit_counters` (`ip:`, `admin_fail:`), Cloudflare logs, `fail:<searchKey>` | Short, fixed windows (the 2-day counter prune, once applied). Salted hashing is mandatory (B5). Log retention is a Cloudflare setting to document. |

**Recommendation:**
- Retain class A according to operational need.
- Bound classes B to D, and avoid linking query text to visitors.

**Still required before full mode** (unchanged from §7 and `docs/m38-publication-readiness.md`):
1. Pruning is dry-run only (`PRUNE_APPLY` is unset).
2. `recent_queries` keeps the newest 200 regardless of age. Drop or narrow this so it applies only to class A curated keywords.
3. Some cached searches persist long term (365 days). This is acceptable for class A only, once class B and C text is
   excluded.
4. IP hashing has an unsalted fallback. Full mode must refuse it (B5).
5. There is no erasure-on-request path.

**Proposed future Privacy text** (NOT published; for the full-mode release only after class B-D handling and items 1-5 are implemented, and after counsel review):
> When search processing is enabled, ValueScope keeps the product keywords people search for, and the results and
> rankings found for them, so that later searches can reuse them. These are shared with everyone and are not linked to
> you. Please do not enter personal or health information in a search. If a search contains it, we do not keep it longer
> than needed to answer, and you can ask us to delete it. Abuse-prevention counters use a salted one-way hash of your
> network address and are deleted after [period set in code before launch]. We will update this page before search
> processing is enabled. [LEGAL REVIEW]
