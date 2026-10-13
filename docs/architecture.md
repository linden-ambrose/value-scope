# ValueScope architecture (TypeScript on Cloudflare Workers)

Status: DESIGN ONLY. Nothing described here exists in the repository except the Python prototypes. Companion documents: [data-contracts.md](data-contracts.md), [queue-lifecycle.md](queue-lifecycle.md), [nutrition-normalization.md](nutrition-normalization.md), [database-design.md](database-design.md), [implementation-plan.md](implementation-plan.md).

## 1. Context, goals, and verified platform facts

ValueScope ranks Amazon products by value; v1 ranks by protein per dollar. **MVP data constraint (binding user decision): the Amazon search data comes from Bright Data's FREE monthly allowance of 5,000 delivered records, with no paid usage; Bright Data is a temporary provider.** Everything about that allowance, the usage ledger and the provider switch is specified once in [provider-budget.md](provider-budget.md); earlier statements in these documents about PAYG prices ("$1.5 per 1,000 records", the Scale plan) or a per-day trigger cap are superseded and are reference-only. Agents build the code; they do not run in production requests. Principles (from CLAUDE.md): simplicity, contract consistency, data integrity (provenance, missing vs verified, confidence), reliability (idempotent consumers), security (no secrets in code/bundle/logs), cost (paid Bright Data calls guarded), honest verification.

Platform facts used throughout. Rows are "verified 2026-10-09" (checked by the Overseer against official Cloudflare/provider docs) except the items explicitly marked UNVERIFIED inside a row. Anything else I rely on is tagged `UNVERIFIED (Un)` and listed in section 14.

| Area | Fact (verified 2026-10-09) |
|---|---|
| Workers Free | 100,000 requests/day; CPU 10 ms per HTTP request and per cron trigger; 50 external subrequests/invocation (1,000 internal); 128 MB memory; 6 simultaneous outgoing connections; 100 Workers/account; 5 cron triggers/account |
| Workers Paid | CPU 30 s default (up to 5 min), cron 30 s / 15 min; 10,000 subrequests; 1,000 queries/invocation to D1 |
| Static assets | requests to static assets are free and unlimited; `run_worker_first` invocations count as Worker requests (and return 429 past the Free limit) |
| Queues | available on Free: 10,000 operations/day (an operation = each 64 KB chunk written/read/deleted; about 3 per delivered message; each retry adds a read; a DLQ send adds a write); Free retention fixed 24 h (Paid up to 14 d, default 4 d); message <= 128 KB; <= 100 messages (256 KB) per batch; max retries 100; max `delaySeconds` 24 h; consumer wall time 15 min; consumer CPU 30 s default (configurable up to 5 min); 10,000 queues/account |
| D1 | Free: 10 DBs, 500 MB/DB, 5 GB/account; 5 M rows read/day, 100,000 rows written/day (Paid: 25 B reads/mo, 50 M writes/mo included); 50 queries/Worker invocation (Free), 1,000 (Paid); <= 100 bound parameters/query; SQL statement <= 100 KB; row/string/blob <= 2 MB; 100 columns/table; query duration <= 30 s; `db.batch()` is one round trip (whether it is atomic is UNVERIFIED, U18; the design does not depend on atomicity); Time Travel 7 days (Free); rows written include index writes |
| Bright Data | Amazon keyword dataset `gd_lwdb4vjm1ehb499uxs`, async: `POST /datasets/v3/trigger` -> `snapshot_id`; `GET /datasets/v3/progress/{id}` statuses `starting`, `running`, `ready`, `failed`, `canceled`; snapshot downloadable 30 days; optional webhook via `endpoint` query parameter on trigger; the keyword scraper exposes `pages_to_search` only (no start page). Free tier (verified 2026-10-09): 5,000 credits/month, one shared pool across Web Unlocker, SERP, Web Scraper API, Scraper Studio and Browser API; 1 credit per delivered record; reset on the 1st of each month, no rollover; unfunded account = hard stop at exhaustion, funded account continues at PAYG rates (reference only); pre-commit/custom-PAYG accounts are not eligible. Details V1 to V8 in provider-budget.md section 2 |
| USDA FDC | 1,000 requests/hour per key; exceeding blocks the key for 1 hour (HTTP 429); `DEMO_KEY` is 30/hour and 50/day (never for production); the key must be a Worker secret |
| Open Food Facts | identify the app via `User-Agent`; be polite with request rate |
| Amazon | PA-API 5 is deprecated and replaced by the Creators API using OAuth 2.0 client credentials. UNVERIFIED (U4): the 1-hour cacheable bearer, the `x-marketplace` header, lowerCamelCase fields, whether Offers (pricing) are available, and eligibility (qualifying affiliate sales) |

Provenance of the Bright Data free-tier rows: `docs.brightdata.com/general/account/billing-and-pricing/free-tier`, `brightdata.com/products/web-scraper/amazon`, `brightdata.com/pricing/web-scraper`.

Provenance of the other verified rows (official pages the Overseer checked on 2026-10-09; the paths are as relayed, I did not open them): Workers limits `developers.cloudflare.com/workers/platform/limits` (including 100 Workers/account, Paid 500; 5 cron triggers; CPU, memory, subrequests); Queues limits `developers.cloudflare.com/queues/platform/limits` (message and batch sizes, retries, `delaySeconds`, consumer wall time and CPU 30 s default configurable to 5 min, 10,000 queues/account) and pricing `developers.cloudflare.com/queues/platform/pricing` (10,000 operations/day on Free, operation definition, retention Free 24 h fixed and Paid default 4 d configurable to 14 d); D1 limits `developers.cloudflare.com/d1/platform/limits` (10 databases on Free, sizes, 50/1,000 queries per invocation, 100 bound parameters, statement and row sizes) and pricing `developers.cloudflare.com/d1/platform/pricing` (Free 5 M reads/100,000 writes per day, Paid 25 B reads/50 M writes per month included, rows written include index writes); USDA `fdc.nal.usda.gov/api-guide` (1,000 requests/hour per key, exceeding blocks the key for 1 hour, HTTP 429; `DEMO_KEY` limits); Bright Data `docs.brightdata.com` async requests (trigger, progress statuses, 30-day snapshot availability, `endpoint` parameter). These rows are kept as verified; nothing in them was weakened.

## 2. Component diagram

```
                 +---------------------------+
                 |  Browser (SPA)            |   static files via Workers static assets (asset-first; no Worker invocation)
                 +-------------+-------------+
                               | /api/*  (only these requests invoke the Worker)
                               v
+------------------------------------------------------------------------------------------+
|  ONE deployable Worker "valuescope"                                                       |
|                                                                                           |
|  fetch()  --> api module  --validate/normalize--> D1 (cache lookup, create search+job)    |
|                  |  ^                                |                                     |
|                  |  +--- GET /api/searches/{id} -----+ (reads materialised result)        |
|                  v                                                                        |
|            SEARCH_QUEUE  --------> queue(): search module  --SearchProvider--> Bright Data|
|            (search.advance)              |  trigger -> poll -> ingest -> finalize          |
|                                          v                                                |
|                                    D1 persist ----> NUTRITION_QUEUE (nutrition.lookup)    |
|                                                           |                               |
|                              queue(): nutrition module  --NutritionProvider--> USDA FDC   |
|                                          |                                   --> Open Food|
|                                          v                                      Facts     |
|                              ranking module (pure) --> D1 search_results (materialised)   |
|                                                                                           |
|  scheduled() --> maintenance module (sweeper 5 min, hourly, daily prune)                  |
+------------------------------------------------------------------------------------------+
          D1 "valuescope"  (products, price_observations, nutrition_*, searches, jobs, ...)
```

```mermaid
flowchart LR
  FE[SPA via static assets] -->|/api/*| API[api module]
  API --> D1[(D1)]
  API -->|search.advance| SQ[SEARCH_QUEUE]
  SQ --> SRCH[search module]
  SRCH -->|SearchProvider| BD[Bright Data now / Creators API later]
  SRCH --> D1
  SRCH -->|nutrition.lookup| NQ[NUTRITION_QUEUE]
  NQ --> NUT[nutrition module]
  NUT -->|NutritionProvider| USDA[USDA FDC]
  NUT -->|NutritionProvider| OFF[Open Food Facts]
  NUT --> RANK[ranking module pure]
  RANK --> D1
  CRON[scheduled: maintenance] --> D1
  CRON --> SQ
  CRON --> NQ
```

The single Worker exports `fetch`, `queue` and `scheduled`. The `queue` handler dispatches on the queue name (`SEARCH_QUEUE` consumer vs `NUTRITION_QUEUE` consumer).

## 3. Worker responsibilities and module boundaries

| Module (dir under `worker/src/`) | Responsibility | May depend on | Must not |
|---|---|---|---|
| `domain/` | Pure, deterministic logic: identity, GTIN, query normalisation, number/price/quantity parsing, unit conversion, nutrition normalisation, matching score, ranking, freshness, pagination derivation | `contracts` only | perform I/O, read env, use `Date.now()` directly (time is injected) |
| `providers/search/` | `SearchProvider` adapters: Bright Data, fake (later Creators API); all provider field aliases | `domain`, `internal` types | leak provider shapes outside; read D1 |
| `providers/nutrition/` | `NutritionProvider` adapters: USDA, OFF, listing-embedded, fake | `domain` | scoring or ranking decisions |
| `db/` | Repositories: typed D1 access, the SQL in database-design.md, chunking helpers | `contracts`, `internal` | business rules |
| `api/` | Routing, validation, serialisation to public types, caps/rate limits, ETag/poll hints, admin routes | `db`, `domain`, `search` (create-search service), `ranking` (types) | call providers, parse snapshots |
| `search/` | Job state machine: trigger/poll/ingest/finalize consumer, fan-out | `db`, `providers/search`, `domain` | rank; call nutrition providers |
| `nutrition/` | Lookup orchestrator, budgets, claim/persist, materialisation call | `db`, `providers/nutrition`, `domain`, `ranking` | call the search provider |
| `ranking/` | `rankSearch` wiring (pure function lives in `domain/`), materialise to `search_results` | `domain`, `db` | provider access |
| `budget/` | Provider-record ledger service: `BudgetLedger` (db repository), class shares, `decideRefresh`, kill switch / auto-trip, period rollover, admin budget endpoints; reads `ProviderBudgetPolicy` from the active provider's capabilities and never branches on provider names | `db`, `domain`, `providers/search` (capabilities only) | call providers |
| `maintenance/` | Sweeper, retries of due lookups, pruning (orphan audit designed, not implemented) | `db`, `search`/`nutrition` services (re-send helpers) | provider calls (except optional capped prefetch via the normal create-search path) |
| `config/`, `log/` | typed env parsing; structured redacting logger | `contracts` | read secrets into logs |

Rules that keep a later split into several Workers cheap: modules talk only through (a) their exported service functions, (b) D1 tables, (c) queue messages from data-contracts.md section 10. Cross-module imports of internals are lint-forbidden. A split would move `search/` and `nutrition/` consumers into their own Workers sharing the D1 binding and the same queue names, with no contract change.

Why one Worker (decision by the Overseer, endorsed): a single deploy unit, one set of bindings and secrets, 1 of 100 Workers, and cron triggers used (3 of 5). The cost is shared limits per invocation type, which is why consumers use `max_batch_size = 1`.

## 4. Bindings, secrets, configuration (names only)

| Kind | Name | Purpose |
|---|---|---|
| D1 | `DB` | the database |
| Queue producer | `SEARCH_QUEUE` | `search.advance` messages |
| Queue producer | `NUTRITION_QUEUE` | `nutrition.lookup` messages |
| Queue consumers (same Worker) | queue names `vs-search`, `vs-nutrition`; dead-letter queues `vs-search-dlq`, `vs-nutrition-dlq` (staging: prefix `vs-staging-`) | consumers with `max_batch_size = 1` |
| Static assets | `ASSETS` | SPA files; asset-first |
| Secrets (`wrangler secret put`, never in repo, bundle, tests or logs) | `BRIGHT_DATA_API_KEY`, `FDC_API_KEY`, `ADMIN_TOKEN`, `IP_HASH_SALT`, `OFF_USER_AGENT` (contains a contact address, so treated as a secret) | provider auth, admin auth, IP hashing, OFF identification |
| Local development secrets | `.dev.vars` (git-ignored). The current `.gitignore` does not list `.dev.vars`, `node_modules/`, `.wrangler/` or `dist/`; milestone M0 adds them | |
| Vars (non-secret, in wrangler config) | `ENVIRONMENT`, `PROVIDER_MODE` (`live`, `fixture`, `fake`), `BRIGHT_DATA_DATASET_ID`, `SCRAPING_ENABLED` (default `false`), `BUDGET_ALLOWANCE` (5000), `BUDGET_SAFETY_MARGIN_PCT` (10), `RECORDS_PER_PAGE_ESTIMATE` (80), `MAX_PAGES` (3), `OPEN_SHARE_NEW_PCT` (70), `OPEN_SHARE_REPEAT_PCT` (90), `PUBLIC_NEW_PAGES` (1), `LABEL_CROSSCHECK_ENABLED` (false), `REFRESH_MIN_REQUESTS_NORMAL` (3), `REFRESH_MIN_REQUESTS_LOW` (10), `LOW_HEADROOM_USED_FRACTION` (0.80), `BOUNDARY_GUARD_MIN` (30), `BOUNDARY_SHADOW_WINDOW_MIN` (120), `BOUNDARY_SHADOW_TTL_H` (24), `UNCERTAIN_TRIP_PCT` (10), `DRIFT_TRIP_PCT` (25), `PACING_ENABLED` (false), `DAILY_IP_SEARCH_LIMIT`, `STORE_RAW_RECORDS`, `SNAPSHOT_PART_SIZE`, `NUTRITION_BATCH_SIZE`, `POLL_DEADLINE_MIN`, `JOB_DEADLINE_MIN`, `USDA_HOURLY_BUDGET`, `ALLOWED_ORIGINS`, `FRESHNESS_*` overrides | defaults in provider-budget.md section 4 and queue-lifecycle.md section 9 |

Rules: the code reads `FDC_API_KEY` only through the typed config; if it is absent or equals `DEMO_KEY` the USDA adapter is disabled and lookups end `retry_wait` with a logged `config_error` (the prototype silently fell back to `DEMO_KEY`). Secrets are never serialised into `ProviderError`, logs, test fixtures or error responses. `.env` is never read by agents (denied in `.claude/settings.json`).

## 5. Environments

| Env | D1 / queues | Providers | Caps | Purpose |
|---|---|---|---|---|
| `local` | local D1 + simulated queues (Miniflare/Vitest pool; UNVERIFIED U14) | `PROVIDER_MODE=fake` or `fixture`; network blocked in tests | n/a | development and CI; no network, no cost |
| `staging` | separate D1 and `vs-staging-*` queues | live USDA/OFF; `SCRAPING_ENABLED=false` | n/a | measurement of CPU/duration with the `fake`/`fixture` providers; a live Bright Data call is possible only after the pre-live gate, and the Bright Data pool is ONE pool shared with production (separate D1 databases mean separate ledgers), so at most one environment has `SCRAPING_ENABLED=true` at a time, ONLY that environment holds the `BRIGHT_DATA_API_KEY` secret (no other environment, test or developer machine ever receives it), and any use by the other must be entered as a `seed` entry in the scraping environment's ledger |
| `production` | production D1 and queues | live | monthly ledger, shares and kill switch (provider-budget.md) | users |

Deploys, remote migrations, secret creation, and any live Bright Data call require explicit user approval (CLAUDE.md safety list); see implementation-plan.md gates.

## 6. Budgets and viability

### 6.1 The binding constraint is the Bright Data allowance (arithmetic in provider-budget.md section 3)

Allowance 5,000 delivered records per month; ceiling = floor(5,000 x 0.9) = 4,500 after the 10 percent safety margin. Observed (relayed by the Overseer): one results page = 62 to 69 delivered records.

- 1 page, 69 records: 4,500 / 69 = **65** cold searches per month (5,000 / 69 = **72** with no margin); with the 80-record reservation estimate: 4,500 / 80 = **56**. So **about 55 to 72 cold 1-page searches per MONTH**, roughly two per day on average. No fixed per-day number is imposed.
- 3 pages, 193 records: 4,500 / 193 = **23** per month; 2 pages (138): 32.
- Cache hits are free of allowance. The product depends on long TTLs (7 d fresh, 90 d stale), curated popular queries, and serving stale results when exhausted.

### 6.2 Cloudflare Free-plan budget for the default 1-page search (design example)

Assumptions (UNVERIFIED, U7/U24): 1 page, ~69 records, N = 65 unique products, ~6 progress polls, nutrition batches of 5 (13 messages), 80 percent matched, ~60 client status polls (fetching ~3 min = 40, enriching ~1 min = 20). Derivations: queue-lifecycle.md sections 4 to 6, 15, 16; database-design.md sections 5.1, 5.2.

| Per cold 1-page search (N = 65) | Paid-style config (whole snapshot, batch 5) | Free-chunked config (parts of ~10, batch 1) |
|---|---|---|
| Provider records spent | ~69 delivered (80 reserved, surplus released) | same |
| Queue messages | 1 search + 13 nutrition = 14 | 1 search + 65 nutrition = 66 |
| Queue operations | ~49 (job message 9; 13 x 3 + ~1 retry = 40) | ~218 (job message 17: 7 parts; 65 x 3 + ~6 = 201) |
| Worker invocations | consumer ~22 + API ~61 = ~83 | consumer ~87 + API ~61 = ~148 |
| Provider subrequests | Bright Data ~8 (trigger, ~6 polls, 1 download); USDA ~140 and OFF fallback ~25 calls over 13 invocations (<= ~20 each) | Bright Data ~14; USDA/OFF as left over 65 invocations |
| D1 rows read | ~2,700 | ~2,700 |
| D1 rows written | ~790 at creation + ~210 later pruning = ~1,000 lifetime | ~900 + ~210 |
| Fresh cache hit | 0 queue ops; ~5 rows read; 0 to 2 written | same |

Technical daily ceilings on the Free plan for cold 1-page searches (limits verified 2026-10-09): queue operations 10,000 / 49 = ~204 (chunked: 10,000 / 218 = ~45); D1 writes 100,000 / 1,000 = ~100; D1 reads 5,000,000 / 2,700 = ~1,850; Worker requests 100,000 / 83 = ~1,200 (chunked ~675; whether queue invocations count as requests is UNVERIFIED, U10); USDA 19,200 calls/day / ~140 = ~137. **All of these exceed the allowance-bound rate by more than 20x**: at the allowance limit (~65 cold searches in a month) the app uses about 3,200 queue operations, 65,000 D1 rows written and 9,100 USDA calls over the whole MONTH, i.e. less than one day's Free budget for queue operations and a fraction of one day's for D1 writes.

Sensitivities (same model): 3 pages (N = 170): ~114 / ~557 queue ops, ~2,420 lifetime D1 writes (~41 cold searches/day technical ceiling, but only 23 per month by allowance); 1 page with 70 percent of nutrition cached: ~40 / ~190 queue ops, ~770 lifetime writes; 5 pages (N ~ 280): ~185 / ~900 queue ops, ~4,000 writes.

### 6.3 Viability verdict (honest)

- **Quota-wise** the Cloudflare Free plan is comfortable at the volume the allowance permits. D1, queue operations and USDA are no longer binding.
- **CPU is still the unresolved blocker.** Verified: Free = 10 ms CPU per HTTP request and per cron trigger. Verified for queues: consumer CPU 30 s default. UNVERIFIED (U1): whether the Free 10 ms cap also governs queue consumers. A 1-page snapshot is ~69 records (est. 1 to 3 MB, U7); `JSON.parse` plus normalisation plausibly costs more than 10 ms (U13). The chunked configuration (7 parts of ~10 records, nutrition batch of 1) costs ~218 queue operations per cold search, affordable at ~65 cold searches per month, so Free is a viable fallback if the M0/M9 spikes show queue consumers are capped at 10 ms and chunks fit.
- **Recommendation:** develop and measure on Free; enable Workers Paid (gate G-BILLING; price UNVERIFIED, U19) only if the CPU spike shows chunking cannot fit the Free cap. Paid is no longer needed for quota reasons. This replaces the earlier blanket recommendation of Paid.
- The API request path (3 to 5 D1 reads, one queue send) and the sweeper (a few indexed scans) are CPU-light and fit the Free 10 ms cap.

## 7. CPU-lean strategy (applies to both plans)

1. **Never parse in a request handler.** The POST/GET paths touch only small rows and the materialised JSON blob.
2. **Messages carry ids; payloads stay at the provider.** No snapshot is placed on a queue (128 KB limit).
3. **Paid**: one `JSON.parse` of the snapshot (est. 1 to 3 MB for the default 1 page, 3 to 8 MB for 3 pages), then a single pass `normalizeRecord` (pick-list of fields; precompiled regexes; titles truncated to 300 chars before cue extraction), then batched multi-row D1 statements. **Free fallback**: partitioned download (if supported, U5) or streamed JSONL parsed one record at a time with a checkpointed record offset (`fetch_snapshots.records_ingested`); part size 5 to 10; abort and shrink the part size after repeated CPU kills (queue-lifecycle.md section 10).
4. **Do not store the raw payload** in the hot path (no stringify of whole records; database-design.md section 10).
5. **Batch writes**: multi-row `INSERT ... VALUES`, `db.batch`, chunks of `floor(100 / columns)`; the ingest of 65 products (1 page) is ~36 statements and fits the Free limit of 50; 170 products (3 pages) is ~83 and needs parts on Free.
6. **Cheap hashing and parsing**: `crypto.subtle.digest` only for `url:`/`raw:` identities; ASIN identities need no hashing; decimal parsing is string-based and linear.
7. **Defer expensive work**: fuzzy matching only after cheap exits (listing-embedded, GTIN reuse, exact GTIN); candidate scoring limited to the top 20 candidates; `SequenceMatcher` port with early-out on length ratio.
8. **Materialise rankings** so the polled path does no ranking.
9. **Keep consumers at `max_batch_size = 1`** so CPU, subrequest and D1-query budgets are not shared across messages.
10. **Measure**: record per-invocation CPU time from platform logs (U15) in staging; set `SNAPSHOT_PART_SIZE` and `NUTRITION_BATCH_SIZE` from data, not guesses.

## 8. Allowance protection, cost controls and abuse protection

Spending is limited by the provider allowance (free tier, no paid usage). Controls, strongest first (rules in provider-budget.md):

| Control | Where | Detail |
|---|---|---|
| Provider-side account configuration | Control Panel (pre-live gate G-LIVE-SCRAPE) | free tier, $0 deposited balance (hard stop at exhaustion, verified), auto-recharge OFF, no funds added, card-add effect verified (U21), dedicated API token as a Worker secret. The software ledger is only the second line of defence |
| Monthly delivered-record ledger | D1 `budget_periods`, `budget_ledger` | atomic reserve before every trigger (`pagesRequested x 80`), reconcile to the delivered count, hold uncertain outcomes; ceiling 4,500 of 5,000 |
| Class shares of the ceiling | ledger reserve statement | `public_new` <= 70 percent (and 1 page only), `repeat` <= 90 percent, `curated` 100 percent (integer limits bound by the app): about 45 junk 1-page searches can exhaust the public share and distinct IPs or IPv6 prefixes bypass the per-client limit (honest residual, provider-budget.md section 8.4); a flood of distinct junk queries can use at most the public share |
| Cache-first with long TTLs | api | search list fresh 7 d, stale to 90 d, served labelled when stale or when the allowance is exhausted; stale lists are refreshed only when demand and headroom justify it; no prefetch |
| Kill switch and auto-trip | config `SCRAPING_ENABLED` (default false), D1 runtime flag, `budget_periods.tripped` | read on every trigger decision; trips on high uncertain_held or drift; in-flight snapshots continue |
| Query normalisation and validation | api | length 2..100, charset allow-list, no URLs, `pages` 1..`MAX_PAGES` (default 1), body cap enforced on the stream (queue-lifecycle.md section 2) |
| One active job per `searchKey` | D1 unique partial index | concurrent identical requests share one scrape and reserve nothing extra |
| Per-client creation limit | D1 counter `ip:<hmac>:<day>` | default 10 job creations per UTC day per IPv4 address or IPv6 /64 prefix; protects availability, not spend; the raw IP is never stored |
| Failure cooldown | D1 row `fail:<searchKey>` (own upsert sets `window_end`) | 10 min after provider failure/unknown outcome; re-armed on each failure |
| Bounded polls/retries/deadlines | job fields | ~23 polls max, 2 trigger attempts (429 only), `max_attempts` 60, 30 min deadline |
| USDA/OFF budgets | D1 counters + `provider_state` | 800/h for USDA (80 percent of the verified 1,000/h), cooldown 65 min on 429 |
| Burst/bot protection | Cloudflare-native rate limiting or WAF rules, optional Turnstile | availability on Free and semantics UNVERIFIED (U8, U16); until verified, only D1 limits and 429s protect availability |
| Optional pacing | `PACING_ENABLED` (default false) | derived from remaining headroom and remaining days (provider-budget.md section 16); NOT a fixed number; user decision |
| Cost accounting | `fetch_snapshots` + ledger rows | one row per provider call; `GET /api/admin/budget` reports used/ceiling, uncertain, drift |

Residual risks of the whole design: usage of the shared pool outside the app, unknown free-tier charging of failed/empty/partial deliveries (U23), reset timezone (U22), estimate error; see provider-budget.md section 12.

## 9. Scheduled maintenance

Three cron triggers (of 5 per account, verified), all handled by one `scheduled()` that switches on `event.cron`:

| Cron | Task | Work per run (bounded) | D1 estimate per run |
|---|---|---|---|
| `*/5 * * * *` `sweeper` | Recover stuck work: re-send lost `search.advance` (jobs `queued`/`waiting`/lease-expired via `idx_jobs_wake`), fail jobs past deadline, repair searches whose job is terminal, set `partial` on nutrition deadline, reset expired lookup leases and re-send nutrition messages, retry stuck fan-outs; release orphaned ledger reservations with no snapshot row (L11 + L5) (rules in queue-lifecycle.md section 13) | <= 20 jobs, <= 40 lookups, <= 6 queue sends, <= 5 ledger statements, active searches scan | idle: ~4 indexed range probes; busy: <= ~100 rows read, <= ~50 written |
| `0 * * * *` `hourly` | Re-queue due nutrition work (`no_match`/`failed` retries, expired matches) via H11, <= 25 products; ledger: open the next period row near the UTC boundary (L1), create boundary shadows only for scrapes that could land after the boundary (L9a, auto-expiring after 24 h), period close-out of the rest as `expired_unresolved` (L9b), late check of `uncertain_held` snapshots (up to 24 h), auto-trip evaluation per period | bounded `LIMIT`s | <= ~100 read, <= ~250 written; then one read-only `ops_snapshot` log (<= 4 statements) |
| `0 3 * * *` `daily` | Retention prune per database-design.md section 9 implemented subset (non-latest searches > 30 days and failed > 14 days with children, snapshots > 30 days, `rate_limit_counters` window_end older than 2 days, `recent_queries` beyond 200 except curated/completed); DRY-RUN unless `PRUNE_APPLY` is exactly `true`. NOT implemented (policy only, approval needed): monthly products/nutrition/ledger passes, orphan and ledger audits. NO prefetch: nothing scrapes on a timer | <= 40 searches/run |

CPU: each task is queries plus loops over <= tens of rows, designed to stay within the verified Free cron cap of 10 ms; if a run does not finish its work it simply continues on the next tick (idempotent, bounded). Retry of stuck jobs and expiry are driven by `wake_at` columns, not by scanning whole tables. A stuck-job sweep never triggers a scrape: it only re-sends messages or fails jobs (queue-lifecycle.md section 13).

## 10. Observability and logging (no secrets)

- One structured JSON log line per event via a `log` module (`console.log(JSON.stringify(...))`): fields `ts`, `level`, `event`, `env`, `traceId`/`requestId`, `jobId`, `searchId`, `productId` (when relevant), `stage`, `deliveryAttempt`, `durationMs`, `code`. Event names are an enum in the log module (examples: `search_created`, `cache_hit`, `trigger_started`, `trigger_ok`, `trigger_outcome_unknown`, `poll`, `ingest_part`, `finalize`, `nutrition_claimed`, `nutrition_done`, `provider_429`, `cooldown_set`, `dead_letter`, `poison_message`, `sweeper_resend`, `config_error`).
- Redaction rules (enforced by the logger and tested): never log request/response headers, bodies, `Authorization`, any query string of an outbound URL (the prototype passes the USDA key as `api_key=` in the URL; the adapter must prefer a header if the API supports it, U11, and in any case log only `host + path`), the `ADMIN_TOKEN`, or raw IPs (log the same HMAC used for caps). The provider run reference (e.g. the Bright Data snapshot id, not a secret) is allowed in the internal `trigger_ok` log line as a manual-recovery handle; it never appears in public responses. Provider errors are reduced to `ProviderError { kind, code, httpStatus }` before they reach logs or D1 (`jobs.last_error_message` is capped at 300 chars and sanitised).
- Metrics: no external metrics system in v1. `GET /api/admin/stats` and `GET /api/admin/budget` return ledger used/ceiling, uncertain and drift, searches and lookups by status, USDA calls this hour vs budget (an orphan count is designed but NOT implemented). Platform logs/Workers observability availability and retention on Free: UNVERIFIED (U15); `wrangler tail` is the development tool.
- Alerts (manual checklist until a tool is chosen): spike in `trigger_rejected` (credentials/quota), any `trigger_outcome_unknown`, `dead_letter` events, `cooldown_set`, `ledger_tripped`, `search_capacity_reached` rate, uncertain_held above 5 percent of the allowance, jobs older than the deadline.

## 11. Security

| Topic | Design |
|---|---|
| Input validation | Hand-written strict guards for the three request shapes (no dependency); unknown keys rejected; body <= 2 KB enforced on the byte stream, not by `Content-Length`; ids must match their brand format or the response is `404` (no existence oracle for malformed ids) |
| Output | Titles, brands and image/product URLs come from a third party and are untrusted. The API returns JSON only; the SPA must render text as text (no `innerHTML`). `productUrl`/`imageUrl` are only emitted if `https` and the host is on an allow-list (`*.amazon.com`, `m.media-amazon.com`, `images-na.ssl-images-amazon.com` as examples; list kept in config and tested) |
| CORS | Production is same-origin (SPA and `/api` on one hostname) so no CORS headers are sent. If `ALLOWED_ORIGINS` is set (development), only exact origin matches are echoed with `Vary: Origin`, methods `GET, POST, OPTIONS`, no credentials; no wildcard |
| Response headers | `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control` per endpoint; CSP for the SPA (`default-src 'self'; img-src 'self' https:; connect-src 'self'`) set via static-asset headers or the Worker (asset header support UNVERIFIED, U9) |
| Admin | `/api/admin/*` requires `Authorization: Bearer <ADMIN_TOKEN>` compared in constant time (hash both sides then compare); the routes return `404` when the secret is unset; failed attempts are counted (`rate_limit_counters` key `admin_fail:<hmac>:<yyyymmddhh>`, HMAC with `IP_HASH_SALT`) and answered `429` after 5 per hour (a bound on sequential attempts: parallel guesses may each be evaluated before the counter lands); the operations are idempotent (cancel, late-ingest, recompute). Cloudflare Access in front of `/api/admin/*` is a stronger alternative (UNVERIFIED availability, U16) |
| SSRF | The Worker never fetches a user-supplied URL. Outbound hosts are fixed per adapter (Bright Data API host, USDA, OFF, later Amazon Creators API) |
| Secrets | Only `wrangler secret`; never in `wrangler` config, source, fixtures, bundle, logs, or error bodies; agents never read `.env`; tests scrub provider env vars like `conftest.py` does |
| Privacy | Raw IPs are never stored or logged (HMAC with `IP_HASH_SALT`); no accounts, cookies or user content in v1. Deployment readiness: `IP_HASH_SALT` and `ADMIN_TOKEN` must be set before scraping is enabled (`POST /api/admin/scraping {enabled:true}` is refused with `400 invalid_request` details `{field:'enabled', problem:'readiness_blocked:<ip_hash_salt_missing|admin_token_missing>'}` and NO write until they are set; `{enabled:false}` is always allowed and reports the blockers in `blockedBy`; the limiter's unsalted per-address fallback and its alert remain), and both values are redacted from every log, alert and error |
| Dependencies | Minimal; lockfile committed; installs require user approval (CLAUDE.md); no postinstall-heavy packages; no runtime dependency for validation or HTTP |
| Error bodies | `ApiError` only; stack traces and provider messages never returned |

## 12. What is deliberately NOT built

| Item | Reason |
|---|---|
| User accounts, saved searches, price alerts | no concrete need in v1 |
| Multi-marketplace (only `US`) | the `Marketplace` type and keys are ready; adapters and currencies are not |
| Ranking by other macros / the `macro_search_test` CLI | v1 is protein per dollar; the nutrient columns already exist |
| Server-side per-page cursors (`get_next_item`, `reset_cursor`) | CLI convenience; the API is stateless |
| Webhook ingestion from Bright Data | polling is the baseline (U3); webhook is a later optimisation |
| R2 raw archive, raw snapshot storage | database-design.md section 10 |
| Background prefetch / FILO queue worker | the allowance cannot fund it; nothing ever scrapes on a timer. Admin-seeded queries are run by an explicit admin action |
| A fixed per-day search cap | replaced by the monthly delivered-record ledger; pacing is optional, derived and off by default |
| Paid Bright Data usage (funded balance, PAYG, Scale plan) | out of scope for the MVP; those prices are reference only |
| Label-extraction (OCR/vision) provider | contracts and extension points only (provider-budget.md section 15) |
| Durable Objects, Workflows, extra Workers | no concrete need; D1 CAS suffices |
| Superset page reuse (5-page search serving a 3-page request) | adds an index and attribution rules; open decision |
| Density tables / mass-volume conversion | forbidden by nutrition-normalization.md I5 |
| LLM or ML matching in production | agents do not run in production; matching is the ported deterministic scorer |
| Image proxying, affiliate-link rewriting | out of scope; affiliate eligibility is an open question (U4) |
| Admin UI | admin endpoints only |
| One-off import of the prototype SQLite cache | database-design.md section 13.1 |

## 13. Prototype to TypeScript mapping

Preserve unless stated. "Changed" rows are intentional; every changed behaviour has a test.

| # | Prototype capability (file: function) | TypeScript home | Preserve / change |
|---|---|---|---|
| 1 | Query normalisation (`brightdata_amazon_cache.py: _normalize_query`, `_query_key`; `brightdata_prefetch_queue.py: _normalize_query`, `_query_key`) | `domain/query.ts` | Preserve trim/lower/whitespace collapse and marketplace-in-key. Add NFKC, length/charset limits. Key adds `pages` (`search_key`) |
| 2 | Snapshot cache keyed `(query_key, pages_to_search)` with TTL 168 h (`ttl_hours=168.0`) | `searches` + `fetch_snapshots`; `DEFAULT_FRESHNESS_POLICY` | TTL 7 d fresh (the prototype's 168 h is KEPT, because the allowance makes scrapes scarce) / 90 d stale, expired lists still served when exhausted; one row per run (no overwrite); raw payload not stored |
| 3 | Trigger/poll/download with `time.sleep` (`_trigger_snapshot`, `_wait_until_ready`, `_download_snapshot`, `_scrape`) | `providers/search/brightdata.ts` + `search/` consumer | Preserve request shape (`keyword`, `url`, `pages_to_search`), terminal statuses, defensive download shapes (`data`/`results`/`records`). Changed: no sleeping, delayed re-delivery, deadlines, budget and duplicate-trigger guards |
| 4 | Page attribution `_infer_page` (`page`/`page_number`/`search_page`/`page_num`, then `ref=sr_<page>_<pos>`) | `domain/pagination.ts` | Preserve the explicit provider page fields (observed `page_number`) and the "single page request = unambiguous" rule. Changed: the `ref=sr` URL marker is dropped (it was never a page number, PD15); no fold-onto-page-1; `attribution_unknown` (PD3) |
| 5 | `_save_snapshot` page bucketing and item replacement | `search/ingest` + `search_products`, `page_fetch_state` | Changed: atomic `db.batch` per part with CAS; membership dedupe by `UNIQUE (search_id, product_id)`; atomicity preserved (prototype rolls back on failure, `test_failed_save_snapshot_rolls_back_and_stays_stale`) |
| 6 | Page freshness `_page_fetched_at`, `_page_is_fresh`, `ensure_page` | `domain/pagination.ts`, `domain/freshness.ts` | Changed (PD4): positive evidence only. Preserve: failed fetch records nothing and stays stale; empty successful single-page fetch is fresh; force refresh |
| 7 | Cursors `get_next_item`, `get_item`, `reset_cursor`, `item_count`, `list_cached_pages` | not built | Replaced by stateless `limit`/`cursor` over the materialised result |
| 8 | Prefetch LIFO queue (200 entries, dedupe by moving to top, `--pages <= 5`, `--prefetch-all`) | `recent_queries` (+ `curated`, `requests_since_scrape`) | Preserve 200 cap, case/whitespace dedupe. Changed: ordering by recency/popularity, NO prefetch (the allowance cannot fund `--prefetch-all`: 200 queries x 5 pages x ~65 records = ~65,000 records), admin-curated queries instead |
| 8b | (new) Provider spend control | `budget/` module, `budget_periods`, `budget_ledger`, `runtime_flags` | The prototype had none: any run could scrape. Now every trigger reserves delivered records first (provider-budget.md) |
| 9 | `_item_key` fallback chain (`asin:` -> `url:` -> `raw:` -> `unidentified:`) | `domain/identity.ts` | Preserve blank-ASIN fall-through, case-insensitive ASIN, `unidentified` uniqueness, no shared `asin:` key. Changed: marketplace scope, ASIN format check, canonical URL before hashing (PD7), explicit `IdentityConfidence` |
| 10 | Dedupe of the same ASIN across pages/queries (`iter_cache_items`, `load_query_items`) | `UNIQUE (search_id, product_id)`; one `products` row; one lookup per product | Preserved |
| 11 | Barcode extraction/normalisation (`_find_barcode`, `_normalize_barcode`) | adapter + `domain/gtin.ts` | Preserve key list, depth <= 4, list cap 50, exact-GTIN priority. Changed: GTIN-14 + check digit (PD9) |
| 12 | Listing-embedded nutrition (`_extract_brightdata_nutrition`, `_recursive_find_value`) | adapter -> `nutrition_records` (`listing_embedded`) | Preserve container keys and >= 2 macros rule. Changed: unit-aware parsing, basis detection, source renamed (no provider name) (PD5) |
| 13 | Title/brand fuzzy matching (`_normalize_text`, `_similarity`, `_candidate_score`, `_search_text`, `STOP_WORDS`, `min_match_score=72`) | `domain/matching.ts` | Preserve formulas, weights (0.82/0.18), 14-token search text, threshold 72. Changed: confidence tiers; size/pack-conflict cap (PD10) |
| 14 | USDA search/detail (`_usda_search`, `_usda_get_food`, `_find_usda_match`, `match_usda`, nutrient ids) | `providers/nutrition/usda.ts` | Preserve branded filter, `pageSize` 20, GTIN-first, title-only retry, nutrient id sets, first-energy rule. Changed: basis from `servingSizeUnit` (U11), 429 handling, no `DEMO_KEY`, newest-published duplicate rule (from `macro_search_test.dedupe_products`) |
| 15 | OFF fallback (`_off_by_barcode`, `_off_search`, `_off_nutrition`, `_off_wait`) | `providers/nutrition/off.ts` | Preserve endpoints' roles, barcode-then-text, sodium g -> mg, "no nutrients = no match". Changed: single basis per record (PD6); throttle becomes budget + delayed retry, never a sleep |
| 16 | `process_item` order (embedded -> USDA -> OFF -> no_match) | `nutrition/orchestrator.ts` | Preserve order. Changed: provider errors are not `no_match`; USDA 429 defers instead of silent OFF fallback; GTIN reuse step added |
| 17 | `already_processed` / `--retry-unmatched` / `stats` | `nutrition_lookups` (TTL, backoff) + admin stats | Changed (PD8): nothing is permanent |
| 18 | `parse_number`, `_float` | `domain/number.ts` | Changed: locale-safe, sign-aware (open defects PD1, PD2) |
| 19 | `extract_price` key priority/nesting, `extract_image`, `product_title` | adapter | Preserve priority lists and `> 0` rule. Changed: currency, minor units, state; `extract_image` accepted `http://` URLs, the TS adapter emits `https` only (an `http` image URL is dropped, mixed content) |
| 20 | `rank_items` (`protein_g / price`, sort desc, excludes no_match/error/None/0) | `domain/ranking.ts` | Changed (PD11): total package protein, gating, reasons instead of silent skips; deterministic tie-break |
| 21 | `PAGES = 3` for ranking | default `pages` = 3 | Preserved |
| 22 | `macro_search_test`: `normalize_macro` aliases, `nutrient_amount`, `dedupe_products`, `rank_foods` | alias/id constants + USDA candidate dedupe in `providers/nutrition/usda.ts` | Dedupe rule preserved (GTIN else `fdc:<id>`, newest date wins). CLI and rank-by-any-macro not built |
| 23 | Test hermeticity (`conftest.py`: no `.env`, scrubbed env vars, network blocked, tmp DBs) | Vitest setup | Preserved as a principle: `fetch` stubbed to throw, no real bindings to providers |
| 24 | Env/secrets via `dotenv` | `wrangler secret`, `.dev.vars` | Changed |
| 25 | Per-process `httpx` clients with 20 to 60 s timeouts | `AbortSignal.timeout` per call (10 to 20 s) | Changed: shorter, per-call |

### 13.1 Prototype defects

Known and open (documented by `xfail(strict=True)` tests; do not fix in Python):

| ID | Defect | TypeScript behaviour |
|---|---|---|
| PD1 | `parse_number("12,50")` -> `1250.0` (comma stripped unconditionally) | locale-safe parsing (nutrition-normalization.md section 4.1) |
| PD2 | `_float("-5")` -> `5.0` (no sign handling) | sign-aware; amounts and prices reject negatives with a reason |

Found during this review (not covered by tests; must be intentionally changed in TS and tested):

| ID | Defect | Where | TypeScript behaviour |
|---|---|---|---|
| PD3 | Unattributed records fold onto page 1 | `_save_snapshot` | `attribution_unknown`, never fresh/empty |
| PD4 | A snapshot with `pages_to_search >= p` makes page `p` look fresh even if it produced nothing attributable | `_page_fetched_at` | positive evidence only |
| PD15 | The `ref=sr_<a>_<b>` URL marker was treated as a page marker. Reported by the Overseer from a read-only look at the prototype cache (2026-10-09): the cache holds 69 + 62 + 62 = 193 items for one 3-page scrape, of which 156 had a `ref=sr` marker in the URL; in those 156 `a` is always 1 and `b` is a running index across ALL pages (1..126 observed). So the marker never carried a page number. The prototype's page numbers therefore came from the explicit record field (`page_number`), and any record without it was attributed to page 1 | `_infer_page`, `AMAZON_PAGE_PATTERNS` | the marker is dropped from the contracts; a record without the provider page field is unattributed (`page = NULL`), and its pages are `attribution_unknown`, never fresh or empty |
| PD5 | Embedded nutrition ignores units/sign/basis (`"20000 mg"` -> 20000 g) | `_float`, `_extract_brightdata_nutrition` | unit-aware, basis detected |
| PD6 | OFF mixes `_serving` and `_100g` within one record | `_off_nutrition` | one basis per record |
| PD7 | `url:` key hashes the raw URL including `ref=sr_<page>_<pos>`, so the same product at two positions is two products | `_item_key` | canonical URL |
| PD8 | `error` (e.g. USDA 429) is stored and skipped forever by default; USDA exception skips OFF | `already_processed`, `process_item`, `main` | retry with backoff; errors are not `no_match` |
| PD9 | UPC-A vs EAN-13 mismatch; no check digit | `_normalize_barcode`, `_usda_gtin` equality | GTIN-14 normalisation |
| PD10 | Stop words remove size/pack words so different pack sizes match at 100 | `_normalize_text` | size/pack conflict caps confidence |
| PD11 | Ranks per-serving/per-100g protein as if it were package protein | `rank_items` | F1 to F4, gating |
| PD12 | Silent `DEMO_KEY` fallback; USDA key in URL query | `NutritionEnricher.__init__`, `_usda_search` | refuse; header or redacted logging |
| PD13 | `snapshots` row overwritten per `(query_key, pages_to_search)`: price history lost | `_save_snapshot` | append-only observations |
| PD14 | `parse_number("-4")` (string) returns `4.0` while int `-4` returns `None` from `extract_price` | `parse_number` | negative rejected in both |

## 14. UNVERIFIED registry and recommended checks

Every `Un` tag in the six documents refers to this table. None is listed in the Overseer's verified facts.

| ID | Unverified item | Recommended check | Milestone |
|---|---|---|---|
| U1 | Whether the Workers Free 10 ms CPU cap also governs queue consumers (queue consumer CPU 30 s default is verified) | Read the Queues + Workers limits pages; run a CPU-heavy consumer on staging Free | M0 spike |
| U2 | D1 foreign-key behaviour (`PRAGMA foreign_keys`, `defer_foreign_keys`) | D1 docs; local + staging test with violating inserts | M3 |
| U3 | Bright Data webhook semantics (`endpoint`, auth header, notify, retries) | Bright Data docs; only if webhook is pursued | post-v1 |
| U4 | Creators API: whether Offers (pricing) are available; eligibility (qualifying affiliate sales); the 1-hour cacheable bearer, `x-marketplace` header and lowerCamelCase fields (only "replaces PA-API 5, OAuth 2.0" is taken as given) | Amazon Creators API docs / account check | before any Creators migration |
| U5 | Bright Data snapshot download partitioning (`batch_size`, `part`) and JSONL/NDJSON format support | Bright Data docs; one capped staging call | M4/M5 |
| U6 | Bright Data trigger idempotency token; listing recent snapshots for reconciliation; whether re-download is billed | Bright Data docs / support | M4 |
| U7 | Typical snapshot duration, record size in bytes, duplicate/sponsored overlap across pages (the ~170 unique products of 193 records is an assumption), which of the fields GTIN, currency, availability, item weight, unit count, nutrition panel actually occur and with what frequency, per-record price | One capped staging scrape (user-approved, paid) with `STORE_RAW_RECORDS=true` | M9 |
| U8 | Cloudflare-native rate limiting (Workers rate limiting binding, WAF rules) availability on Free and semantics | Cloudflare docs | M6 |
| U9 | Wrangler/queue configuration key names and behaviours (`max_batch_size`, `max_concurrency`, `max_retries`, `retry_delay`, `dead_letter_queue`, `message.attempts`, sharing one DLQ, static-asset `run_worker_first` / header support names) | Cloudflare docs at scaffolding time | M0 |
| U10 | D1 specifics: whether each statement of `db.batch` counts toward the 50-query limit (assumed yes), `WITHOUT ROWID`, `RETURNING`, `ON CONFLICT ... WHERE`, partial indexes, `changes()`, how `rows_read` is metered for indexes, whether queue-consumer invocations count as Worker requests | D1 docs; instrument via `meta.rows_read` in tests | M3 |
| U11 | USDA FDC: branded `foodNutrients` basis (per 100 g/ml) vs `labelNutrients` (per serving), `servingSizeUnit` codes, `X-Api-Key` header support, `publishedDate` field, rolling vs fixed rate window | FDC API guide + recorded fixture | M4 |
| U12 | Open Food Facts rate limits (search ~10/min, product ~100/min recollection) and nutriment field semantics (`*_100g`, `*_serving`, `_value`, `_unit`), `serving_quantity` unit | OFF API docs + fixture | M4 |
| U13 | CPU cost of `JSON.parse` and normalisation per MB on Workers; `SequenceMatcher` port cost | Microbenchmark on staging with a fixture of realistic size | M5 |
| U14 | Vitest + Cloudflare pool / Miniflare support for D1 and Queues locally (current versions and APIs) | Docs + a spike in M0 | M0 |
| U15 | Workers logs/observability availability, retention and CPU-time visibility on Free | Cloudflare docs | M10 |
| U16 | Turnstile and Cloudflare Access availability/limits for this use | Cloudflare docs | M6 |
| U21 | Whether OUR Bright Data account is on the free tier (not pre-commit/custom), has $0 deposited balance, auto-recharge OFF, and whether adding a payment card grants a bonus/trial balance that would make it "funded" (third-party sources mention a one-time $2 proxy trial credit and a $5 card-add bonus) | Control Panel > Billing Overview, recorded as evidence in gate G-LIVE-SCRAPE, BEFORE any live usage | gate before M9 |
| U22 | Timezone and exact instant of the monthly credit reset (assumed UTC, 1st 00:00) | Billing Overview reset date plus a reading of remaining credits just before/after the first boundary; until then the +-30-minute boundary guard and boundary shadows apply | M9; also WHICH month Bright Data bills (and credits) a record that is triggered before and delivered after the boundary (L9a/L9c assume the conservative answer: counted in the new period) |
| U23 | Whether failed, empty or partial deliveries are charged on the free tier (the pricing page says no charges for failed deliveries; the free-tier page is silent; empty results not addressed) | provider support/docs; compare the ledger against the Billing Overview after a failed or empty run | M9; also whether a late-ingested old snapshot changes any current-month balance (the design treats it as audit-only for the closed period) |
| U24 | Whether sponsored, banner and duplicate records count as delivered records | compare delivered record count (including `sponsored`/`is_banner_product` records) with the credit drop for the same scrape | M9 |
| U25 | Whether the trigger API has a per-input record cap (a limit parameter) that bounds records per search | Bright Data API reference for the dataset; a potentially large lever (it would turn the estimate into a hard bound) | M4/M9 |
| U26 | Whether an API or usage endpoint exposes remaining credits or per-snapshot delivered counts for reconciliation (otherwise reconcile manually from Billing Overview via the admin endpoint) | Bright Data API reference | M4 |
| U27 | Whether the zone-level daily "Usage spent limit" (evaluated every 15 minutes, can overshoot) or any other scraper-level limit applies to the Web Scraper API | Control Panel / docs | gate G-LIVE-SCRAPE |
| U28 | Credit-versus-record mapping nuance ("records" and "credits" are used interchangeably on the pages) | compare credits consumed with records delivered after the first scrape | M9 |
| U29 | Credits already consumed this month by the prototype or manual tests (the prototype scraped 193 records in one 3-page run) | Billing Overview; seed the ledger opening balance | gate G-LIVE-SCRAPE |
| U30 | Amazon Creators API quotas, unit of billing (requests/TPS/TPD), whether Offers/pricing are available (U4) and whether it provides images or GTIN; it is NOT assumed to provide nutrition labels | official Creators API docs / account | before the provider switch |
| U32 | Page statements about Bright Data that are NOT in the verified list: that no payment card is required to start, that the Amazon Scraper API has "no specific usage limits", that a call may carry up to 5,000 target URLs, a "Set monthly spend limits" control, and a zone-level daily "Usage spent limit" possibly applying to the Web Scraper API | confirm in the Control Panel / docs before relying on any of them (the design does not) | gate G-LIVE-SCRAPE |
| U31 | Label-extraction inputs: availability of label images per product, image rights and terms, OCR/vision cost and error rates, hosting of any model service | design spike when the feature is scheduled | future |
| U17 | Semantics of the Bright Data record fields. Names observed in the prototype cache (reported by the Overseer 2026-10-09; not independently verified by me): `page_number`, `rank_on_page`, `sponsored`, `total_results`, `keyword`, `timestamp`, `input`, `domain`, `final_price`, `initial_price`, `currency`, `url`, `asin`, `name`, `brand`, `image`, `rating`, `num_ratings`, `bought_past_month`, `is_prime`, `is_subscribe_and_save`, `is_coupon`, `variations`, `delivery`, `badge`, `sold`, `is_amazon_fresh`, `is_banner_product`, `business_type`, `sponsored_video`. Still unverified: what `final_price` vs `initial_price` mean for coupons / Subscribe & Save / multi-offer listings, whether `currency` is always present, availability and net-weight/unit-count/GTIN/nutrition-panel fields (none are in the observed list, so the adapter will usually have to parse the title), whether `name` can be truncated | Fixtures from the M9 capped scrape plus a small recorded sample | M4, M9 |
| U18 | `db.batch()` atomicity (all-or-nothing, in order). The design does not depend on it: all batches are made of idempotent statements and preconditions are separate statements (database-design.md rules B1, B2) | D1 docs; local + staging fault injection | M3 |
| U19 | Workers Paid price ("$5/mo" is the Overseer's working figure, not in the verified list) and which Paid allowances apply to Queues | Cloudflare pricing page | before the plan decision (M9/M10 gate) |
| U20 | Whether `page_number` is present on every Bright Data keyword record and every page; whether the provider returns any per-page or total signal that could prove an empty page (the observed `total_results` field might help but its meaning is unverified). Until verified, an empty page of a multi-page scrape is never `fetched_empty` | Small recorded sample in M9 (a deliberately deep page request on a rare query), fixtures | M9 |

### 14.1 M0 spike results (2026-10-10; local toolchain only: Vitest 4.1.11, @cloudflare/vitest-plugin 1.4.0, wrangler 4.149.0, workerd 2026-10-06)
- **U14 (partly resolved):** tests run inside workerd with real local D1 and Queues bindings (verified by passing tests). Migrations are applied by `readD1Migrations("migrations")` at config time plus `applyD1Migrations` in a setup file. Queues: observed during the spike but NOT locked in by a passing test: `env.SEARCH_QUEUE.send()` resolves and the local queue delivers to the consumer, and a consumer that throws surfaces as an uncaught workerd exception that fails the whole Vitest run (so the M0 send test is skipped); `getQueueResult` did not reflect a thrown error. The only queue behaviour asserted in M0 is that the stub `worker.queue(...)` rejects (`worker/test/workers/queue.test.ts`); do NOT read M0 as proof that a throw means retry. A handler can be driven directly with `worker.queue(createMessageBatch(...), env, createExecutionContext())`. Later queue tests must use handlers that `retry()`/`ack()` instead of throwing.
- **U10 (local D1 only):** partial unique indexes, `INSERT .. ON CONFLICT .. DO UPDATE .. WHERE .. RETURNING` (no row returned when the WHERE is false), `WITHOUT ROWID`, row-value `IN`, and `db.batch` atomicity (a failing statement rolls back the earlier ones) all behave as the design assumes; `run().meta` exposes `changes`, `rows_read`, `rows_written`. NOT verifiable locally: per-statement counting of `batch` against the 50-query limit and how `rows_read` is metered for indexes.
- **U2 (local D1 only):** `PRAGMA foreign_keys` is 1 by default and violations are rejected (the doc's `DEFERRABLE INITIALLY DEFERRED` FKs still reject at statement end in autocommit). Remote D1 behaviour is unconfirmed; the doc 4.5 run with `foreign_keys` OFF has not been executed.
- **U9 (partly):** `wrangler deploy --dry-run` accepted `wrangler.jsonc` (compatibility date 2026-09-01) and listed the D1 and Queue bindings and the variable; cron triggers and queue consumer settings (`max_batch_size`, `max_retries`, dead-letter queues) are accepted but not echoed, so their effect is unverified.
- **Toolchain note:** npm 10.9.9 crashes while resolving `vitest@4.1.11` (`Cannot read properties of null (reading 'edgesOut')`); the five approved packages install with npm 11.21.0 (via `npx`, nothing replaced globally). npm 11 blocks the `esbuild` and `workerd` postinstall scripts (not approved); both binaries run without them.
- **Known test noise:** the D1 constraint tests print workerd stderr lines (`FOREIGN KEY constraint failed`, `inputGateBroken`) for the intentional rejections; the suite passes.
- **Deferred foreign keys surface as an opaque error:** the documented FKs are `DEFERRABLE INITIALLY DEFERRED`; in local D1 an orphan insert or a delete of a referenced parent fails with workerd `internal error` (the SQLite text `FOREIGN KEY constraint failed` appears only in workerd's stderr), so repository code and tests must not depend on the FK message; the DB tests assert it with a control row that proves the FK was the only violation.
- **Parser reason:** `ParseErr` has no reason for a number embedded in a longer expression (`1e5`, `1/2`, `3x4`, `5%`); M0 returns `ambiguous_separator` (an unrankable outcome either way). Add a dedicated reason in a contracts revision if the UI needs to distinguish it.
- **Doc discrepancies found while implementing M0 (no behaviour change made):** nutrition E2 prints 2.667 where 80/29.99 = 2.66756 rounds to 2.668; section 4.1 says the wrappers return `negative` for a negative price while E19 says `price_invalid` (implemented: `negative` from the parser, `price_invalid` is the adapter gate); `CanonicalUrl` is named in data-contracts but not exported by `@valuescope/contracts` (defined locally in `worker/src/domain/url.ts`); the `0001_init` migration seeds `runtime_flags` with a runtime timestamp; enum arrays are grouped by domain files, not one file per enum.

## 15. Deviations from the Overseer's decisions and points to confirm

None of the Overseer decisions is contradicted. Refinements that need confirmation:

1. **Polling via `message.retry`** instead of new delayed messages (1 read op instead of 3 per poll). Consequence: the job message body is immutable; D1 holds the stage. If `message.retry` cannot be used for non-error delays in practice (U9), fall back to `send({ delaySeconds })` (3 ops per poll; about +15 ops per cold search on top of ~114; still within the daily budget).
2. **Nutrition work is tracked in `nutrition_lookups`, not in `jobs`.** `jobs.type` has the single value `search_fetch`; a generic job per product would add ~340 writes per 170-product search.
3. **Result ranking is materialised** (recommended in queue-lifecycle.md section 7), not computed on read.
4. **Title-derived quantities cap results at `ranked_unverified`.** Strict by design (data integrity); the open decision is whether to relax this for single unambiguous title cues.
5. **Two queues, not one.** Justification: different consumer settings (search: delayed re-delivery, no concurrency need; nutrition: `max_concurrency`, batch size 1 and rate-limit deferral), independent DLQs, and independent backlogs so a USDA cooldown does not delay a search job. Operations are per message, so two queues cost nothing extra in the 10,000 ops/day budget. A single queue with discriminated messages is workable (the `QueueMessage` union already discriminates) and would be the fallback if the per-account queue count or config duplication became a burden; 10,000 queues/account is far above the need.
6. **Cloudflare plan:** section 6.3 now recommends developing on Free and enabling Paid only if the CPU spike (U1) requires it, because the allowance-bound volume (~65 cold searches/month) makes quotas non-binding.
7. **No daily cap:** removed by the user's decision; replaced by the monthly delivered-record ledger. An availability DoS by many distinct queries is mitigated by class shares, per-client limits and optional Turnstile, not by a fixed number.
8. **Staging and production share one Bright Data pool but not one D1:** at most one environment may have scraping enabled, with manual `seed` entries for the other (section 5). This is a deliberate limitation of a per-environment ledger.
