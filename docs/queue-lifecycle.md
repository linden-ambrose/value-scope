# Search and nutrition pipeline: queue lifecycle

Status: DESIGN ONLY. Types and enum values: [data-contracts.md](data-contracts.md). Tables, SQL statements `H1` to `H16`: [database-design.md](database-design.md). Components and budgets: [architecture.md](architecture.md). Pagination states and freshness policy are defined once in data-contracts.md sections 7 and 12 and only referenced here. The provider allowance, the usage ledger (reserve, reconcile, release, uncertain hold), the kill switch, the monthly rollover and the cache-first refresh policy are defined once in [provider-budget.md](provider-budget.md); this document shows where they sit in the flow. Platform facts marked "verified 2026-10-09" were checked by the Overseer; everything else is `UNVERIFIED (Un)` (registry: [architecture.md section 14](architecture.md#14-unverified-registry-and-recommended-checks)).

## 1. Principles and overview

1. **D1 is the source of truth; queues are wake-up signals.** Every durable fact (job stage, provider reference, lease, deadline) lives in D1. A lost, duplicated or expired message must be recoverable from D1 alone (Free-plan queue retention is a fixed 24 h, verified 2026-10-09).
2. **No sleeping.** Neither a request handler nor a queue consumer waits for Bright Data. Waiting is a delayed re-delivery (`message.retry({ delaySeconds })`). The prototype's `time.sleep(5.0)` poll loop with a 300 s timeout is replaced entirely.
3. **Messages carry ids only** (max message size 128 KB, verified 2026-10-09).
4. **Idempotent consumers** (queues deliver at least once): every step is a compare-and-set or an upsert on a natural key (section 12).
5. **A scrape is not repeated for a job once the provider accepted it.** The provider reference is stored (and retried in-process, and logged) before any further step; a crash resumes from the stored reference (section 13). Where acceptance is unknown (timeout, network error, 5xx, crash between the provider call and storing the ref) the outcome is `trigger_outcome_unknown` and there is NO automatic re-trigger, because a duplicate trigger would burn scarce delivered records; only an HTTP 429 (rejected before acceptance) may retry, unless the provider documents an idempotency token (U6). The price of this rule is a lost search in a rare window, never a double spend.
6. **Bounded everything**: retries, polls, resends, deadlines, and the monthly provider-record ledger (no reservation, no scrape).
7. **Budget by delivered records, not by triggers.** Every trigger first reserves records in the ledger (provider-budget.md); reconciliation replaces the estimate with the delivered count; uncertain outcomes are held, not released. There is no daily cap.

```
 Browser                API (fetch)             D1                SEARCH_QUEUE        Search consumer              Provider (Bright Data)
   |  POST /api/searches     |                    |                    |                    |                            |
   |------------------------>| validate+normalize |                    |                    |                            |
   |                         |--- H2 cache/active|                    |                    |                            |
   |                         |<-------------------|                    |                    |                            |
   |   200 cached  <---------| (fresh)            |                    |                    |                            |
   |                         |--- H1 caps, H3 create search+job ------>|                    |                            |
   |   202 {searchId,poll} <-|--------- send(search.advance) ---------->|                    |                            |
   |  GET /api/searches/{id} |                    |                    |-------- deliver --->| H6 claim; trigger stage     |
   |------------------------>|--- H5 -----------> |                    |                    |----- H7, POST trigger ----->|
   |   200 {status:fetching} |                    |<--- store provider_ref, stage=poll -----|                            |
   |                         |                    |                    |<-- retry(10 s) -----|                            |
   |   ... polls ...         |                    |                    |-------- deliver --->| poll ---------------------->|
   |                         |                    |                    |                    |<--- running / ready --------|
   |                         |                    |<--- ingest (parts), H8; finalize H9 ----|                            |
   |                         |                    |            NUTRITION_QUEUE: send batches of <= 5 products            |
   |   200 {enriching, partial rankings}          |<--- H11 to H14 per message; USDA/OFF with budgets, materialise ------|
   |   200 {complete}        |                    |                                                                      |
```

## 2. Request validation and query normalisation

Performed in the API handler before any D1 or provider work. Error codes: [data-contracts.md section 14](data-contracts.md#14-public-api-public).

| Step | Rule | Failure |
|---|---|---|
| Method/path | `POST /api/searches`, exact path; other methods `405` with `Allow` | `method_not_allowed` |
| Body | `Content-Type: application/json`; the 2 KB cap is enforced on the STREAM (a reader that counts bytes and aborts at 2,048, not by trusting `Content-Length`, which may be absent or false); strict JSON; only keys `query`, `marketplace`, `pages` (unknown keys rejected) | `invalid_request` / `payload_too_large` |
| `marketplace` | optional, must be in the supported list (`['US']`), default `US` | `unsupported_marketplace` |
| `pages` | optional integer, default **1**, at most `MAX_PAGES` (config, MVP recommendation 3, hard cap 5). **A first-time public query accepts only `pages = 1`** (`invalid_request` otherwise); `pages > 1` is allowed for curated queries and for refreshes of an already cached key. The prototype used 3 (ranking) and 5 (prefetch); multi-page is expensive because the keyword scraper re-delivers pages 1..N (provider-budget.md section 3) | `invalid_request` |
| `query` | string; normalised by `normalizeQuery` below | `invalid_query` |

`normalizeQuery(raw)` (pure function, golden-tested):

1. Reject non-strings.
2. Unicode NFKC; remove control characters, zero-width characters and bidi controls.
3. Locale-independent lower-case (`toLowerCase()`).
4. Collapse any whitespace run to one space; trim (this is the prototype's `" ".join(query.strip().lower().split())`).
5. Length after normalisation 2..100 code points; at most 12 tokens.
6. Allowed characters: Unicode letters/digits, space, and `& ' - . , + % /`. Anything else (`< > { } | \ ^ ~ [ ] ;` and so on) -> `invalid_query`. Strings containing `http`, `://` or `www.` -> `invalid_query` (prevents using the endpoint as a URL scraper).
7. `queryNormalized` = result; `queryDisplay` = the collapsed original-case string (the prototype also kept the latest display text, `queue.push("  protein bars ")` -> `"protein bars"`).

Keys: `searchKey = "<marketplace>|<queryNormalized>|<pages>"` (dedupe triple; `searches.search_key`); `queryKey = "<marketplace>|<queryNormalized>"` (`recent_queries.query_key`). The marketplace is in the key, as in the prototype's `_query_key` (SHA-256 of marketplace URL + normalised query); the SHA is not needed because the text key is bounded (<= 110 chars).

| Raw input | `queryNormalized` | Note |
|---|---|---|
| `"  Protein   BARS "` | `protein bars` | prototype-equivalent |
| `"Whey & Casein"` | `whey & casein` | `&` allowed |
| `"protein​ bars"` | `protein bars` | zero-width removed |
| `"a"` | invalid | < 2 characters |
| `"https://x.com/a"` | invalid | URL |

## 3. Cache lookup and job creation (dedupe)

```
validate -> normalize -> searchKey
  -> H2 (one batch of reads): active run, latest finished run, failure cooldown
  -> active run?                 yes -> return it (202, poll). Reserves NOTHING, creates no job.
  -> latest finished run, classify with effectiveSearchWindow (data-contracts.md rule SX) at NOW:
        fresh (<= 7 d)           -> 200 cached; THROTTLED recent_queries upsert (H4); requests_since_scrape + 1.
        stale / expired          -> decideRefresh (provider-budget.md section 8.3):
                                      serve_cached (default) -> 200 previous search, labelled, results.staleReason + SearchSummary.capacity set
                                      refresh                -> create a new search (below) with previous_search_id
        none                     -> create (below)
  -> create path, in order (all reads before any write):
        failure cooldown 'fail:<searchKey>' with window_end > now        -> 429 rate_limited, retry.nextRetryAt = window_end
        kill switch (config SCRAPING_ENABLED, runtime flag, period tripped) off -> 429 search_capacity_reached (scraping_disabled)
        period-boundary guard (+-BOUNDARY_GUARD_MIN)                       -> 429 search_capacity_reached (period_boundary)
        ledger headroom pre-check (L2, read only): used + estimate > ceiling x class share
                                                                           -> 429 search_capacity_reached (allowance_exhausted | headroom_reserved)
        H1 standalone on 'ip:<hmac(ip or IPv6 /64)>:<day>' <= DAILY_IP_SEARCH_LIMIT else 429 rate_limited
        H3 batch: search (+ previous_search_id) + job + recent_queries; the batch contains NO limit statement
              meta.changes = 0 (a concurrent identical request won): re-read the active run, return it, DO NOT enqueue.
        SEARCH_QUEUE.send(search.advance); UPDATE jobs SET enqueued_at, wake_at; return 202.
  The authoritative reservation (L3) is made later by the consumer at trigger time (section 4.2); the POST pre-check only avoids creating jobs that are certain to be refused.
```

Rules:

- **Concurrent identical searches share one job** because `uq_searches_active` allows one `queued|fetching|enriching` row per `search_key`; the second request gets the same `searchId` (data-contracts.md section 12 explains the response shape).
- **Refresh vs create**: when `decideRefresh` says `refresh`, a stale list returns `202` with a new search whose `results` are the previous search's (`servedFrom: 'previous_search'`); otherwise the previous search is served as is. An expired or missing list that is allowed to scrape returns `202` without results (an expired list is still served when the allowance is exhausted, section 8). Refresh and new-search collisions on one key are impossible by the unique partial index; the loser attaches to the winner's job.
- **Order of limits**: the per-client counter (keyed on the full IPv4 address or the IPv6 /64 prefix, since one subscriber controls a whole /64) protects availability and is checked before any shared resource is touched. The provider budget is a different mechanism: a read-only headroom pre-check at POST and the atomic ledger reservation at trigger time (section 4.2). Many distinct IPs can still burn the monthly pool (an availability DoS); the mitigations are the share limits (`public_new` stops at 70 percent of the ceiling, leaving a reserve for repeat and curated queries), query-quality rules, per-client limits, and Turnstile if abuse appears (UNVERIFIED U16); see provider-budget.md section 13. There is no fixed searches-per-day number.
- **Enqueue failure**: if `SEARCH_QUEUE.send` throws after H3, the job row stays `queued` with `enqueued_at = NULL` and `wake_at = now + 120 s`; the sweeper re-sends (section 13). The API returns `202` anyway (the work is durable) unless the D1 batch itself failed (`service_unavailable`, nothing created).
- **Superset reuse** (a cached 5-page search serving a 3-page request) is NOT implemented in v1: `pages` is part of the key. Open decision in implementation-plan.md.
- Cache hits do not touch `rate_limit_counters`, and `recent_queries` is upserted at most once per key per 10 minutes on a hit (H4), so a flood of identical hits costs reads, not writes; burst protection for GETs relies on Cloudflare-native rate limiting or WAF rules (UNVERIFIED U8) plus the 429s above. `GET /api/recent-queries` lists only queries with a completed search, so junk queries never appear.

## 4. Trigger and snapshot polling

All stages run inside the single `search.advance` message for a job. It is re-delivered with `message.retry({ delaySeconds })`; D1 holds the stage.

### 4.1 Consumer skeleton (every delivery)

1. Validate the body (type guard, `v = 1`); invalid -> `ack` + `poison_message` log (section 14).
2. H6 lease claim (lease 60 s, early deliveries within 2 s tolerance). No row -> `ack`, stop.
3. Run the handler for the returned `stage`; each handler persists its outcome in D1 BEFORE it acks/retries.
4. Outcome -> exactly one of: `message.retry({ delaySeconds })` (continue later, or a transient error), `message.ack()` (job terminal or nothing to do). The handler never lets an exception escape: it catches, classifies, and calls `message.retry({ delaySeconds: min(300, 5 * 2^(deliveryAttempt-1)) })`, because a bare `throw` would redeliver with the queue's configured default delay, which this design does not control (U9). Only a failure of the catch path itself (e.g. D1 and logging both down) may escape.

### 4.2 `trigger` stage

| Step | Action |
|---|---|
| T1 | If `jobs.snapshot_id` is set and its `fetch_snapshots.provider_ref` is set -> already triggered: set `stage = 'poll'` and go to the poll stage. NEVER trigger again. |
| T2 | If a `fetch_snapshots` row is `requested` with no ref -> outcome unknown (a previous attempt crashed or timed out between the provider call and storing the ref): fail the job `trigger_outcome_unknown`, HOLD the ledger entry as `uncertain_held` (L6, full estimate), arm the cooldown. NEVER trigger again. |
| T3 | Gate, each a separate statement or read (database-design.md H7 steps 1 to 3): (a) kill switch and trips (config `SCRAPING_ENABLED` AND runtime flag `scraping_enabled` AND `external_trip = 0` AND period not `tripped`); then the lazy shadow pass if `shadows_done = 0` (L9a + L9f) and the boundary guard; (b) L1 ensure the period row; (c) existing-entry read (idempotency); (d) L3 atomic check-and-reserve `pagesRequested x RECORDS_PER_PAGE_ESTIMATE` against `ceiling x class share`. Any refusal -> fail the job `search_capacity_reached` with the `CapacityReason` and write nothing else (no snapshot row, no provider call). L3 is never batched with the statements it guards (rule B1). |
| T4 | Only after T3 succeeded: one `db.batch` of idempotent statements: insert `fetch_snapshots(status='requested')`, `jobs.snapshot_id`, `trigger_attempts + 1`. If the reservation succeeded but this batch fails, the reservation can only over-count (rule B2) and is released by the sweeper after 10 minutes if no snapshot row appears (section 13). |
| T5 | `SearchProvider.start` (timeout 20 s; the prototype used 30 s). |
| T6a | Success (`async`): store the ref with up to 3 in-process attempts (immediate, 200 ms, 1 s): `provider_ref`, `status = 'triggered'`; search `queued -> fetching`; job `stage = 'poll'`, `status = 'waiting'`, `next_attempt_at = now + 10 s`, `wake_at = next_attempt_at + 120 s`; log `trigger_ok` with the provider ref (internal log only, a last-resort manual recovery handle); the ledger entry stays `reserved` until reconciliation; then `retry({ delaySeconds: 10 })`. If all 3 attempts fail the outcome is treated as unknown (T6e). |
| T6b | Success (`sync` provider, e.g. a future Creators API): persist records through the ingest path (section 5) directly; skip polling; reconcile at once. |
| T6c | HTTP 429 (the provider rejected the request before accepting it; it never carries a snapshot id): snapshot row -> `failed`, ledger entry **released** (L5, proven not accepted); if `trigger_attempts < maxTriggerAttempts` (2) retry the trigger stage in `max(Retry-After, 30 s)` (T3 again, a new reservation under a new snapshot id); else fail `trigger_retries_exhausted`. |
| T6d | HTTP 400/401/403/404/422 (rejected, proven not accepted): fail `trigger_rejected` (no retry), ledger entry **released** (L5). A 402-style "add funds" response means the unfunded account hit its hard stop: treated as `trigger_rejected`, the ledger period is tripped (provider-budget.md section 10) and an admin alert is logged. |
| T6e | Timeout, network error, aborted fetch, **HTTP 5xx**, ref-storage failure, or Worker killed: acceptance is unknown (a 5xx does not prove the snapshot was not created, U6) -> fail `trigger_outcome_unknown`, arm the cooldown (H1b), HOLD the full reservation as `uncertain_held` (L6). No automatic re-trigger. |

Request: `POST /datasets/v3/trigger` returns `snapshot_id` (verified 2026-10-09); the adapter sends `[{ keyword, url: <marketplace storefront>, pages_to_search }]` as the prototype did. Provider idempotency token support is UNVERIFIED (U6); if it exists the adapter passes `idempotencyKey`, which would let T6e become a safe retry (the idempotency key `search_fetch:<searchId>` would be passed), and the held entry could then be released. The per-input record cap (U25), if it exists, is passed here so that delivered <= the reservation.

### 4.3 `poll` stage

Bright Data progress statuses (verified 2026-10-09): `starting | running | ready | failed | canceled`, mapped to `FetchStatus` in data-contracts.md section 7.

| Provider status | Action |
|---|---|
| `starting`, `running` | `poll_count + 1`; next delay from the schedule below; `status = 'waiting'`, `next_attempt_at`, `wake_at = next_attempt_at + 120 s`; `retry({ delaySeconds })` |
| `ready` | Set `fetch_snapshots.status = 'ready'`, `ready_at = fetched_at = now` (only if `ready_at IS NULL`, so replays reuse the stored value), `provider_expires_at = ready_at + 30 days`; job `stage = 'ingest'`; continue in the same invocation if CPU allows (Paid) else `retry({ delaySeconds: 1 })` |
| `failed` | fail job `snapshot_failed`; snapshot row `failed`; arm the cooldown (H1b, 10 min); ledger: HOLD as `uncertain_held` unless the provider reports zero delivered records (then L5 release); failed-delivery charging on the free tier is UNVERIFIED (U23) |
| `canceled` | fail job `snapshot_canceled` (maps to public `canceled`); snapshot row `canceled`; ledger: HOLD as `uncertain_held` (same conservative rule). The prototype treated `cancelled`, `canceled`, `failed` and `error` as terminal; `cancelled` and `error` are tolerated by the adapter but not documented provider statuses. |
| any other string | counts as `running`, at most 3 consecutive times, then fail `snapshot_failed` |
| poll HTTP error / timeout | `stage_attempts + 1`, continue the schedule; 5 consecutive failures -> fail `snapshot_failed` (message "progress endpoint unreachable") |

Poll backoff (exponential, capped, jittered +/-10 percent, deterministic when the RNG is injected in tests): `delaySeconds(n) = min(60, round(10 * 1.5^(n-1)))`.

| Poll # n | 1 | 2 | 3 | 4 | 5 | 6+ |
|---|---|---|---|---|---|---|
| delay (s) | 10 | 15 | 23 | 34 | 51 | 60 |

Deadlines: `jobs.deadline_at = requested_at + 30 min` (total, includes ingest) and the poll window ends `20 min` after `triggered_at` (design values; typical snapshot duration is UNVERIFIED U7 and must be measured on staging before fixing these; the prototype used 300 s). Maximum polls inside 20 min: 5 early polls (133 s) + ~18 at 60 s = ~23, i.e. ~23 subrequests and ~23 extra queue read operations per scrape in the worst case (typical: ~6). After the poll window: fail `snapshot_deadline_exceeded` (public `upstream_timeout`); the snapshot may still become ready later at the provider (paid), so the snapshot row stays `triggered`, the ledger entry becomes `uncertain_held` (assumed consumed) and is resolved by the hourly late check (up to 24 h) or by an admin; an admin "late ingest" may ingest it until `provider_expires_at` without a new trigger (section 13). Re-triggering is never done.

`jobs.max_attempts = 60` (column default). `attempts` increments on every successful lease claim (H6). Worst-case claims for one job: trigger 2 (one 429 retry) + polls 23 + ingest parts <= 24 (see below) + 3 part retries + finalize 2 (one deferral) + 5 transient-error redeliveries = 59 <= 60. In whole-snapshot (Paid) mode: 2 + 23 + 1 + 3 + 2 + 5 = 36. The ingest part count is bounded by `effectivePartSize = max(SNAPSHOT_PART_SIZE, ceil(recordCount / 24))`, where `recordCount` is the ACTUAL record count whenever it is known (from the provider's progress/metadata response or the first download part, U5/U7) and only falls back to the estimate `70 x pagesRequested` (about 70 records per page were observed in one prototype cache scrape, UNVERIFIED U7) when it is not. The 59 <= 60 arithmetic therefore does not rest on the guess once the count is known. Example: 193 records -> parts of >= 9; 5 pages of 70 -> >= 15. If the part count would still exceed 24, or `attempts` reaches 50 with ingest unfinished, the consumer doubles the remaining part size (recorded in `fetch_snapshots.parts_total`); if even that cannot finish within `max_attempts`, the job fails `ingest_failed`, rows already persisted are kept (pages `incomplete`, rule R8), and an admin late-ingest can resume from the record offset `records_ingested` without a new trigger. A job that exhausts `max_attempts` fails `internal_error` (the claim returns no row; the sweeper fails it).

Queue configuration implication: the queue `max_retries` (max 100, verified) must exceed `max_attempts` so that D1 decides first; configure 80 (config key names UNVERIFIED U9). Early or duplicate deliveries that H6 drops do not increment `attempts` but do consume queue retries only when the code calls `retry()`; the consumer acks them. The D1 `deadline_at` and `max_attempts` stop jobs long before the queue limit, and the DLQ is a backstop only.

Alternative considered: webhook delivery via the trigger `endpoint` parameter (verified to exist; auth/notify/retry semantics UNVERIFIED U3) would remove polling but needs a public ingress route, request authentication and a fallback poll anyway. Baseline is polling; webhook is an optional later optimisation.

## 5. Download, chunking, normalisation, persistence (`ingest` and `finalize`)

Limits that drive the design (verified 2026-10-09): Free CPU 10 ms per request/cron (queue-consumer cap UNVERIFIED U1), Paid 30 s default (up to 5 min); 128 MB memory; 50 subrequests (Free) / 10,000 (Paid); 50 D1 queries (Free) / 1,000 (Paid); 100 bound parameters per query; message <= 128 KB.

| Concern | Rule |
|---|---|
| Messages | Never carry records. The only payload that moves between invocations is the D1 state (`fetch_snapshots.records_ingested`, `parts_done`) and the provider reference. |
| Download | `SearchProvider.fetchPart({ run, offset, limit })` where `offset` = `fetch_snapshots.records_ingested`. Whole-snapshot mode: `limit = null`, one part. Bright Data `GET /datasets/v3/snapshot/{id}?format=json` as in the prototype (snapshot downloadable for 30 days, verified). Partitioned download parameters and JSONL support are UNVERIFIED (U5). |
| Shapes | Top-level JSON array, or an object with a list under `data`, `results` or `records` (prototype `_download_snapshot`, preserved). Non-object entries are dropped and counted (`dropped`). Anything else -> `payload_invalid`: one re-download retry, then fail `payload_invalid`. |
| Normalise | Adapter pure function `normalizeRecord(raw, ordinal)`: identity (data-contracts.md section 3), offer (price, currency, availability, minor units), packaging cues, embedded nutrition, `PageHint`. Provider key aliases live here only. |
| Persist | H8: de-duplicate by `ProductId` in the application (first position wins), then one idempotent data `db.batch` of multi-row upserts chunked by `floor(100 / columns)` with monotonic `>` timestamp guards; `observed_at = fetch_snapshots.fetched_at` so replays are idempotent; THEN, as separate statements, the checkpoint `UPDATE fetch_snapshots SET records_ingested = records_ingested + ?n ... WHERE records_ingested = ?expected` (a CAS miss is harmless: the data statements are replay-safe). |
| Finalize | After the last part: read the post-dedupe per-page counts from `search_products` (H9, no cross-part counters), derive `PaginationEvidence`, page states and `page_coverage` (data-contracts.md section 7 rules R1 to R9), run H9 (page rows, snapshot `ingested`, search status by THE rule of data-contracts.md section 9, job `succeeded`), then fan out nutrition (section 6) and materialise the first result (section 7). Finalize is idempotent: re-running it rewrites identical rows. If the invocation already used more than 35 statements, finalize runs in its own delivery. For failed jobs the page rows are written by the R7/R8 statement (database-design.md H9). |
| Reconcile | At the final part the delivered count (`fetch_snapshots.delivered_units`, plus the provider's usage figure when exposed, U26) replaces the reservation (L4): `units_consumed = delivered`, the unused remainder is released, drift = delivered - estimated is logged and may trip the ledger. A partially downloaded snapshot reconciles the records seen and holds the rest as `uncertain_held` (L6 with `seenUnits`). |
| Zero products | `products_total = 0` -> `nutrition_stage = 'skipped'`; status `complete` only if `page_coverage = 'full'` (a single-page empty result, rule R2), otherwise `partial` (an empty multi-page snapshot has pages `incomplete`, rule R3); either way the list is cached only for the short empty window (data-contracts.md rule SX) and a re-scrape is still subject to every cap. |

CPU strategy by plan (design; all CPU figures are estimates to be measured, UNVERIFIED U13):

| Aspect | Workers Paid (recommended) | Workers Free (demo-only; fallback) |
|---|---|---|
| Download+parse | One part = whole snapshot (~3 to 8 MB for ~190 records, U7); one `JSON.parse`; CPU limit 30 s default (verified) is ample | Parts of `SNAPSHOT_PART_SIZE` records (default 5 to 10) via provider-side partitioning or a streamed JSONL line reader that parses one record at a time and stops after N; checkpoint the part index; the next delivery skips completed lines without parsing them |
| Normalise | all records in the invocation | per part; precompiled regexes; only title/brand/price/offer/packaging/page/nutrition container fields are touched; no `JSON.stringify` of whole raw records |
| Hashing | `crypto.subtle.digest('SHA-256', ...)` only for `url:`/`raw:` identities | same |
| D1 statements per invocation (database-design.md section 5.2) | ~36 for a 65-product 1-page snapshot (fits even the Free limit of 50), ~83 for a 170-product 3-page snapshot (Paid) | ~12 per 10-record part |
| Matching CPU (SequenceMatcher port, O(n^2) per candidate) | in nutrition consumers, batch of 5 | batch of 1 to 2 (`NUTRITION_BATCH_SIZE`) |
| Queue ops per cold search (1 page, default) | ~49 (architecture.md section 6) | ~218 (7 parts, nutrition batch of 1); a 3-page search is ~114 / ~557 |

Design variables (Worker `vars`, names only): `SNAPSHOT_PART_SIZE` (0 = whole), `NUTRITION_BATCH_SIZE` (default 5), `POLL_DEADLINE_MIN` (20), `JOB_DEADLINE_MIN` (30).

## 6. Nutrition fan-out

Trigger: end of `finalize`. Steps:

1. Run H10 (products of the search that need a lookup: no lookup row, or `no_match`/`failed` due, or `matched` with expired match). Products with a fresh `matched` result, or a lookup already `in_progress|retry_wait`, are skipped, so a product shared by several searches is looked up once (consequence: when search A's messages settle products that search B also contains, B receives no message for them and its `nutrition_resolved` counter does not advance; B may stay `enriching` until the sweeper's recount, up to ~10 minutes, section 13) ("skip if fresh nutrition exists", "dedupe by product").
2. Chunk the ids into messages of <= `NUTRITION_BATCH_SIZE` (5) and `NUTRITION_QUEUE.sendBatch` (limit 100 messages and 256 KB per batch, verified 2026-10-09; a 1-page search with ~65 products needs ~13; a 3-page search with ~170 products ~34).
3. `searches.nutrition_stage = 'running'`, `nutrition_deadline_at = now + 30 min`, `products_total` set in H9.

Each `nutrition.lookup` message (consumer, `max_batch_size = 1` so one invocation handles one message and the 50-subrequest budget is not shared; key names UNVERIFIED U9):

| Step | Action |
|---|---|
| N1 | Validate; dedupe ids; cap 5. |
| N2 | H11 claim; only returned ids are processed (others are done, fresh or leased). |
| N3 | H12: product title/brand/gtins, listing-embedded record, GTIN reuse. |
| N4 | Per product, in order (stop at first usable): (a) `listing_embedded` record with an identified basis -> match `listing_embedded`, `high` (or `medium` when the record lists variations); it is the seller's own label and never `verified`, so it can reach `ranked` only when every other gating input is verified; (a2) after step (b) and BEFORE any fuzzy lookup: the future `label_extraction` candidate, used as soon as it is usable (the orchestrator stops at the first usable candidate; label-vs-database conflict rules therefore apply only when a cross-check mode evaluates more than one candidate, `LABEL_CROSSCHECK_ENABLED`, default false, provider-budget.md section 15), when enabled, at most `high`, fields `unverified` unless human/barcode confirmed; (b) existing `usda_fdc`/`open_food_facts` record with the same GTIN-14 -> reuse as `barcode_exact`, `verified`; (c) check `provider_state` cooldown for USDA (1 read); reserve budget (section 9); `usda_fdc` lookup (GTIN search, then text search, then title-only retry, then food detail; prototype order preserved); (d) if USDA returned a clean no-candidate/`no_match` result, `open_food_facts` (barcode, then text) with its own budget; (e) score and tier (nutrition-normalization.md section 10, data-contracts.md section 8). |
| N5 | H13 persist outcomes (one `db.batch`). Outcome per product: `matched`, `no_match` (provider answered, nothing >= 72), `retry_wait` (transient/budget/cooldown), `failed` (attempts exhausted). **Provider errors are never converted into `no_match`** (the prototype stored them as `error` and skipped them forever; it also skipped OFF when USDA threw). |
| N6 | H14: incremental `nutrition_resolved`; authoritative recount only when it reaches `products_total`; materialise about every 20 settled products and at status changes; status by the single rule of data-contracts.md section 9 (`complete` only when `pending = 0` AND `page_coverage = 'full'`, else `partial`). Statement counter guard: stop at 45 statements per invocation, mark the rest `retry_wait`. |
| N7 | `ack` if every product is resolved; otherwise `retry({ delaySeconds: min(time until earliest next_attempt_at, 3600) })`. |

Rate limits (verified 2026-10-09): USDA FoodData Central 1,000 requests/hour per key; exceeding blocks the key for 1 hour (HTTP 429); `DEMO_KEY` (30/hour, 50/day) is never used (the prototype fell back to it silently; the TS config refuses to start USDA calls without the `FDC_API_KEY` secret). Open Food Facts: identify the app with a `User-Agent` and be polite (the prototype spaced calls 6.2 s via `_off_wait`; exact limits UNVERIFIED U12). Design values in section 9.

## 7. Ranking: when and how

**Recommendation: materialise.** The pure function `rankSearch` (data-contracts.md section 11) runs inside the consumer and the result is stored as one JSON row in `search_results` (database-design.md section 3.4). The API never ranks.

| Moment | Trigger | Result |
|---|---|---|
| Listing persisted | end of `finalize` | all products `unrankable: nutrition_pending` except those with fresh matches or listing-embedded nutrition; `servedFrom: 'this_search'` |
| About every 20 settled products, and on any status change | N6 | rankings fill in; `searches.version` bumps with every progress update, so ETags change even between materialisations |
| Nutrition deadline | sweeper sets `partial` (`nutrition_deadline_at`) | final materialisation with remaining `nutrition_pending` items |
| Late lookup completes after `partial` | nutrition consumer | re-materialise; if `pending = 0` AND `page_coverage = 'full'` upgrade `partial` -> `complete` (a coverage-partial search never upgrades) |
| Admin recompute / new `ranking_version` | admin action or lazy on read | new `(search_id, ranking_version)` row |

Reasons for materialising rather than ranking on read: reproducible results (shared products receive new prices from other searches), 1-row GET instead of the ~5N-row join (~850 rows for 170 products), no ranking CPU on the polled path (10 ms Free cap, U1), side-by-side ranking versions. Cost: ~9 extra row writes per cold search. The blob is time-independent: it stores epoch-ms observation times, and the API classifies freshness, demotes expired prices, and attaches `price_stale`/`nutrition_stale` warnings at READ time (data-contracts.md section 11.1), so a stored result never keeps claiming freshness it no longer has; search-level and item-level freshness use the same function and windows.

## 8. Partial completion states and what the frontend sees

| `SearchStatus` | Stages | Frontend behaviour |
|---|---|---|
| `queued` | listing `pending` | show "queued"; if `results.servedFrom = 'previous_search'`, show stale list with the `results_refreshing` notice (`SearchSummary.notices`, data-contracts.md section 14) |
| `fetching` | listing `running` | progress text only ("collecting listings"); no new results; keep polling per `poll.intervalMs`; while `results.servedFrom = 'previous_search'` the stale list stays with the `results_refreshing` notice |
| `enriching` | listing `done`, nutrition `running` | show the listing immediately; `ranked`/`rankedUnverified` sections grow; `unrankable` items with `nutrition_pending` show a spinner; `progress.nutritionResolved / productsTotal` drives a progress bar |
| `complete` | both `done`, `page_coverage = full` | final; stop polling; `Cache-Control: public, max-age=60` only while F = `fresh`, otherwise `no-store` (data-contracts.md GetSearchResponse headers) |
| `partial` | (a) nutrition settled but `page_coverage` is `partial` or `unattributed` (some requested page `incomplete`, `attribution_unknown` or `failed`), or (b) nutrition deadline passed with unresolved items | final-for-now; show a banner chosen by `pageCoverage` and the deadline via `SearchSummary.notices` (data-contracts.md section 14), never one generic "incomplete data" text: coverage `partial` -> `pages_incomplete` ("some result pages could not be confirmed, so the list may be missing products"); coverage `unattributed` -> `pages_unattributed` ("page numbers are unavailable; products are shown as returned, without per-page grouping", not a claim that anything is missing); deadline -> `nutrition_deadline_passed`. (The fourth code, `results_refreshing`, is never emitted for `partial`; see the `queued`/`fetching` rows.) `pages[]` and items with `nutrition_lookup_failed`/`nutrition_pending` provide detail. Case (b) can still upgrade to `complete` when late lookups finish; case (a) never upgrades |
| (any status) with allowance exhausted / scraping off / boundary guard | n/a | cached searches keep being served with `freshness` and `results.staleReason`; on create and poll the frontend shows the labelled age and the `CapacityNotice` from `SearchSummary.capacity`; for a refused uncached query the `CapacityNotice` comes from `ApiError.error.capacity`; uncached queries show the `search_capacity_reached` message with `resetsAt` and `suggestions` (provider-budget.md section 8.5) |
| `failed` | listing `failed` | `failure.code`, `retryable`, `retryAfter`; the failed search carries no results of its own and no `previous_search` blob (only `queued`/`fetching` attach one); the earlier list remains available through the cached key, labelled with its own freshness (no `results_refreshing` notice: nothing is refreshing any more) |

Item verification labels (which badge may be shown for each ranked, ranked_unverified or unrankable item): nutrition-normalization.md section 9.1, driven by `ItemVerification` (data-contracts.md section 11).

Partial page failure: pages that are `failed`/`incomplete`/`attribution_unknown` never appear as fresh or empty; `coverage` is disclosed and (per the status rule) makes the search `partial`, but the list is still served and cached while it is `fresh` (data-contracts.md sections 7 and 12), so a coverage-partial search does not trigger repeat scrapes.

## 9. Budgets, limits and duplicate-trigger guard rails

The provider-record budget (ledger, ceiling, class shares, kill switch, rollover, admin reconciliation) is specified once in [provider-budget.md](provider-budget.md). Remaining design values here (all overridable `vars`; names only; defaults are proposals):

| Control | Default | Mechanism |
|---|---|---|
| Monthly provider allowance | 5,000 delivered records; ceiling 4,500 (10 percent margin) | ledger L1 to L11, provider-budget.md |
| Class shares of the ceiling | `public_new` 70 percent (limit 3,150, pages = 1 only), `repeat` 90 percent (4,050), `curated` 100 percent (4,500); integer limits computed by the app and bound to the SQL | atomic reserve L3 |
| `SCRAPING_ENABLED` and runtime flag `scraping_enabled` | `false` / 0 until the pre-live gate | read on every trigger decision |
| `DAILY_IP_SEARCH_LIMIT` | 10 job creations per client per UTC day. **An availability/abuse control only, not a spend cap** (spend is limited solely by the monthly ledger); bypassed by distinct IPs or IPv6 /64 prefixes; a user decision (implementation-plan.md section 7). H1 counts creation ATTEMPTS that pass the gates, not jobs: in a race of identical POSTs every request that passed the cache lookup consumes one unit although only one job is created (a 2-way race = 2 units), and an attempt whose D1 batch then fails is also counted | H1 on `ip:<hmac(IPv4 address or IPv6 /64 prefix, IP_HASH_SALT)>:<yyyymmdd>` (salt missing: unsalted SHA-256 per address + `ip_hash_salt_missing` alert; no address: `ip:unknown`); cache hits do not count |
| `maxTriggerAttempts` | 2 per job (HTTP 429 only) | `jobs.trigger_attempts` |
| Failure cooldown | 10 min per `searchKey` | `fail:<searchKey>` row armed by the unconditional upsert H1b (`window_end = now + 600000`), tested at POST by `window_end > now`; returns 429 `rate_limited` |
| Pages per search | default 1, at most `MAX_PAGES` (MVP 3) | validation |
| USDA hourly budget | 800 per hour (80 percent of 1,000/h, verified 2026-10-09) | standalone H1 on `usda_fdc:<yyyymmddhh>` with increment = 3 x claimed products per message (+1 per extra call actually needed); one reservation per message |
| USDA cooldown | 65 min after a 429 | `provider_state.cooldown_until` |
| OFF budget | search 10/min, product 60/min (UNVERIFIED U12; the prototype's 6.2 s spacing is ~9.7/min) | H1 on `off_search:<minute>` / `off_product:<minute>` |
| Nutrition consumer concurrency | 2 | queue consumer setting (UNVERIFIED U9) |
| Nutrition deadline | 30 min after listing | `searches.nutrition_deadline_at` |

Guard rails against duplicate or wasted provider triggers (G1 to G10):

1. **G1** One active job per `searchKey` (unique partial index); a second identical request attaches and reserves nothing.
2. **G2** Cache-first: fresh finished results never create a job; stale lists are refreshed only by `decideRefresh`.
3. **G3** The ledger reservation (L3, standalone) precedes the `requested` snapshot row, which precedes the provider call; the provider ref is written (with in-process retries) before anything else happens.
4. **G4** A job with a stored `provider_ref` resumes polling/ingest; it never triggers again.
5. **G5** `trigger_outcome_unknown` (timeout, network error, 5xx, crash, ref-storage failure) is terminal for the job, holds the reservation as `uncertain_held`, and arms a 10-minute `searchKey` cooldown; no automatic second trigger. Only HTTP 429 may retry (max 2 trigger attempts).
6. **G6** The monthly ledger ceiling with class shares, and the per-client creation limit.
7. **G7** Failure cooldown per `searchKey`.
8. **G8** Hard job deadline (30 min) and bounded polls (~23).
9. **G9** Kill switch (config + runtime flag) and ledger auto-trip.
10. **G10** No prefetch, ever: no timer or sweeper starts a scrape. Admin-seeded queries are run one at a time by an explicit admin action through the same gate (the prototype's `--prefetch-all` over 200 queries x 5 pages is a deliberately unbuilt risk).

Counter windows are fixed and encoded in the key (UTC day for the per-client limit, hour/minute buckets for provider call budgets); the failure cooldown is the exception and carries its window in `window_end`. USDA's own window semantics (rolling vs fixed) are UNVERIFIED (U11), hence the 80 percent margin.

## 10. Failure handling per stage

| Stage / dependency | Failure | Detection | Action and state | User sees |
|---|---|---|---|---|
| API -> D1 | batch fails | exception | nothing created; `503 service_unavailable`, `Retry-After: 5` | error with `retryable: true` |
| API -> queue | `send` throws after H3 | exception | job stays `queued`, `enqueued_at NULL`; sweeper re-sends | `202`, `queued` |
| Trigger | 429 | HTTP status | ledger entry released; retry once more (T6c) then `trigger_retries_exhausted` | `queued`/`fetching` then `failed: upstream_failed` |
| Trigger | 4xx | HTTP status | `trigger_rejected`, no retry, ledger entry released; alert in logs (likely credentials, or the unfunded hard stop: trip the period) | `failed: upstream_failed` |
| Trigger | timeout, network error, 5xx, crash, ref not stored | exception, HTTP 5xx, or `requested` row without ref | `trigger_outcome_unknown`, 10-min cooldown, no re-trigger (acceptance unknown, U6), reservation held `uncertain_held` | `failed: upstream_failed`, `retry.nextRetryAt` |
| Trigger | ledger refused (L3), scraping disabled/tripped, or boundary guard | no row returned / flag read | job `failed: search_capacity_reached` with a `CapacityReason`, nothing else written | `failed: search_capacity_reached` (or, at POST, `429 search_capacity_reached`) |
| Poll | `failed` | status | `snapshot_failed`; ledger per provider-budget.md section 5.4 row 5 | `failed: upstream_failed` |
| Poll | `canceled` | status | `snapshot_canceled`; ledger row 5 | `failed: canceled` |
| Poll | deadline | `now > triggered_at + 20 min` | `snapshot_deadline_exceeded`; snapshot row stays `triggered` for admin late-ingest; ledger row 6 (hold) | `failed: upstream_timeout` |
| Download | 5xx/timeout | exception | `stage_attempts + 1`; retry 5 s, 15 s, 45 s; 3 failures -> `download_failed`; ledger row 7 (hold the full estimate; the snapshot is `ready`, so it was delivered and probably counted) | `fetching` then `failed: upstream_failed` |
| Download | bad shape | validation | one re-download, then `payload_invalid`; ledger row 9 (hold) | `failed: upstream_failed` |
| Download | 404/410 (snapshot gone after 30 days) | HTTP | `download_failed`, no retry; ledger row 7 (hold; only manual resolution is possible) | `failed: upstream_failed` |
| Ingest | D1 error | exception | caught; `message.retry` with backoff; data statements are replay-safe; persistent -> `max_attempts`/deadline, DLQ backstop; on job failure ledger row 10 (records already ingested are consumed, the rest held) | `fetching` |
| Ingest | Worker CPU/time exceeded (Free) | invocation killed | lease expires; redelivery resumes from the record offset `records_ingested`; if repeated 3x at the same part -> halve `SNAPSHOT_PART_SIZE` for this job (state in `jobs`), else `ingest_failed` | `fetching`, then maybe `failed` |
| Nutrition | USDA 429 | HTTP | `provider_state.cooldown_until = now + 65 min`; in-flight products `retry_wait` until then; message `retry({ delaySeconds: min(3600, remaining) })`; other messages defer without calling | `enriching`, `nutrition_pending` |
| Nutrition | USDA 5xx/timeout | HTTP | per-product attempts 1..3 with delays 30 s, 2 min, 10 min, then `failed` (next round in 24 h); OFF is NOT tried (no clean USDA answer) | `nutrition_lookup_failed` |
| Nutrition | OFF slow/down (timeout 10 s, 5xx) | HTTP | 2 attempts, then lookup `failed` (not `no_match`) so an outage is not negatively cached | `nutrition_lookup_failed` |
| Nutrition | budget refused | H1 | `retry_wait` to the next window; `retry({ delaySeconds })` | `nutrition_pending` |
| Nutrition | malformed provider JSON | parse error | `invalid_payload`: treated like a transient error once, then `failed` | `nutrition_lookup_failed` |
| Materialise | D1 error | exception | redelivery; idempotent | stale results shown |
| Any consumer | unexpected exception | catch-all | catch, then `message.retry({ delaySeconds: min(300, 5 * 2^(deliveryAttempt-1)) })`; at the queue `max_retries` -> DLQ | depends on stage |

## 11. Retry policy table

| Message / step | Retried errors | Not retried | Backoff | Max attempts | Final disposition |
|---|---|---|---|---|---|
| `search.advance` trigger | 429 only (provably not accepted) | 4xx; timeout, network error, 5xx, ref-storage failure (outcome unknown) | `max(Retry-After, 30 s)` | 2 trigger attempts per job | job `failed` (`trigger_retries_exhausted` / `trigger_outcome_unknown`), ack |
| `search.advance` poll | provider non-terminal status; HTTP 5xx/timeout on poll | `failed`, `canceled` | 10, 15, 23, 34, 51, then 60 s | polls until 20 min; 5 consecutive HTTP errors | success -> ingest; else job `failed`, ack |
| `search.advance` ingest | 5xx/timeout on download; D1 errors | `payload_invalid` after one retry; 404/410 | 5 s, 15 s, 45 s | 3 per stage | job `failed` (`download_failed`/`payload_invalid`/`ingest_failed`), ack |
| `search.advance` any | unexpected exception | validation failures | `5 s * 2^(n-1)` capped 5 min | `jobs.max_attempts` = 60 (D1), queue `max_retries` = 80 (UNVERIFIED key U9) | DLQ `vs-search-dlq`; DLQ consumer marks the job `failed: internal_error` if not terminal |
| `nutrition.lookup` per product | 5xx, timeouts, malformed JSON once, budget refusal, cooldown | permanent 4xx other than 429 (-> `failed` immediately), clean no-candidate (-> `no_match`) | 30 s, 2 min, 10 min; budget/cooldown: until window | 3 attempts per round | `failed` (next round at +24 h), up to 5 rounds then 28-day cadence |
| `nutrition.lookup` message | unexpected exception | validation failures | `5 s * 2^(n-1)` capped 5 min | queue `max_retries` = 20 | DLQ `vs-nutrition-dlq`; DLQ consumer resets claimed products to `retry_wait` |
| Sweeper re-send | n/a | n/a | `wake_at` pushed forward by 120 s in the same atomic statement as `resend_count + 1` (H15) | `resend_count` <= 5 | job `failed: internal_error` |

Ack/retry/DLQ rule of thumb: terminal in D1 -> `ack`; waiting on time or a rate limit -> `retry({ delaySeconds })` (max delay 24 h, verified; designed delays are <= 1 h); unexpected infrastructure exception -> caught, `retry({ delaySeconds })` with exponential backoff capped at 5 min, then DLQ at the queue limit; poison input -> `ack` + log.

## 12. Duplicate delivery, idempotency and compare-and-set

Queues deliver at least once; duplicates and out-of-order redelivery are normal. Keys and recording locations are defined in data-contracts.md section 10; patterns:

| Pattern | Used for | How |
|---|---|---|
| P1 Lease CAS | `jobs` | H6 `UPDATE ... WHERE (status in queued/waiting) OR (running AND lease_until < now) ... RETURNING`; no row = ack. Lease 60 s; a long step renews with `UPDATE jobs SET lease_until = ...` |
| P2 Guarded upsert | `products`, `nutrition_records`, `nutrition_matches`, `search_results` | `ON CONFLICT ... DO UPDATE` with monotonic guards (`latest_observed_at`, `score`/expiry for matches) so older replays cannot regress data |
| P3 Insert-or-ignore on natural key | `price_observations`, `search_products`, `product_identifiers` | PK includes `observed_at` (deterministic per snapshot) / `(search_id, position)` |
| P4 Progress CAS | ingest parts | the part's rows are written first by idempotent statements; THEN `UPDATE fetch_snapshots SET records_ingested = records_ingested + ?n, delivered_units = delivered_units + ?n, parts_done = parts_done + 1 WHERE records_ingested = ?expected` as a separate guarded statement (a CAS miss does not abort anything; the repeated data statements are no-ops) |
| P5 Outcome guard | nutrition | `UPDATE nutrition_lookups ... WHERE product_id = ? AND status = 'in_progress'` so an expired-lease consumer cannot overwrite a newer outcome |
| P6 Intent-before-effect | provider call (reservation, then snapshot row, then call) | `requested` row before, `provider_ref` after (section 4.2) |

Scenarios:

| Scenario | Outcome |
|---|---|
| Same `search.advance` delivered twice concurrently | One wins H6; the other gets no row and acks. |
| Consumer finishes D1 writes, crashes before `retry`/`ack` | Runtime redelivers; if early (job `waiting`, not due) H6 returns no row, ack; the sweeper re-sends at `wake_at` (<= ~2 min delay). If due, the stage proceeds from stored state. |
| Poll delivered after the job advanced to ingest | H6 returns the current stage; handler runs the current stage; no double download because the record offset `records_ingested` is CAS-guarded. |
| `nutrition.lookup` duplicated | H11 returns only unclaimed/due products; duplicates find rows `in_progress` (leased) or `matched` (fresh) and exit with no provider calls. |
| Sweeper re-sends while the original is merely delayed | The re-sent message claims first (due) or is dropped (early); the original arriving later is dropped early/late by H6. At most one extra read op. |
| Fan-out re-run after a finalize retry | Rows are keyed; H10 skips products already `in_progress|retry_wait|matched` (or not due); extra messages are no-ops. |

## 13. Crash recovery and the scheduled sweeper

A `scheduled` handler (cron `*/5 * * * *`, one of the 5 Free cron triggers; see architecture.md section 9) runs the sweeper. It uses only indexed range scans (H15) and bounded work (<= 20 jobs, <= 40 lookups, <= 6 queue sends per run) so it fits 10 ms CPU (Free, verified) and 50 queries.

| Condition (via `wake_at <= now` or status) | Action |
|---|---|
| Job `queued`, `enqueued_at` null or old | atomic re-send statement (H15: pushes `wake_at` +120 s and `resend_count + 1` in one `UPDATE ... RETURNING`; send only if a row came back); `resend_count` >= 5 -> fail `internal_error` |
| Job `waiting` past `wake_at` (message lost) | re-send |
| Job `running`, lease expired, stage `trigger`, no `fetch_snapshots` row | re-send (safe: no provider call happened); an orphaned `reserved` ledger entry with no snapshot row older than 10 minutes is released (L11 + L5) |
| Job `running`, lease expired, stage `trigger`, snapshot `requested` without ref | fail `trigger_outcome_unknown`; hold the entry `uncertain_held` (L6); NO re-trigger |
| Job with `snapshot.provider_ref` set (stage poll/ingest/finalize) | re-send; the consumer resumes from the stored ref: **no second scrape** |
| Job past `deadline_at` before `ready` | fail `snapshot_deadline_exceeded`; ledger row 6 (L6 hold) |
| Job past `deadline_at` after `ready` | fail `ingest_failed`; ledger rows 8/11 (L6 with `seenUnits = delivered_units`); snapshot stays `ready` for admin late-ingest until `provider_expires_at` (30 days, verified) |
| Job terminal (`failed`/`canceled`) with its ledger entry still `reserved` | **L12**: move to `uncertain_held`; the entry is never left `reserved` (provider-budget.md section 5.4 row 13); tested |
| Job `succeeded` with its ledger entry still `reserved` | **L13**: reconcile with `fetch_snapshots.delivered_units` (row 14) |
| Search `fetching`/`queued` but its job is terminal-failed | set search `failed` with the mapped `failure_code` (repair) |
| Search `enriching` and `nutrition_deadline_at < now` | set `partial` (H15 statement), materialise (H14) |
| Search `enriching`, no lookup activity for 10 min, products without rows | re-run H10 and re-send nutrition messages (covers a lost fan-out; e.g. queue send failure) |
| Hourly (ledger): open the next period row near the boundary (L1); at the boundary run L9a (shadow only scrapes that could still be delivered after it), then at or after `ends_at + BOUNDARY_GUARD_MIN` L9b (close out every other unresolved entry as `expired_unresolved`); resolve shadows (L9c) and expire them after 24 h (L9d); run the late check for `uncertain_held` snapshots of the open period (up to 24 h) and resolve from the provider figure when exposed (U26); evaluate the auto-trip rules per period | per provider-budget.md sections 10 and 11; never triggers a scrape; no ongoing capacity-recovery chore |
| Lookup `in_progress`, lease expired | set `retry_wait` (`attempts + 1`), re-send batches |
| Lookup due (`wake_at <= now`, `no_match`/`failed`/expired `matched`) | claim via H11 in batches; hourly cadence limits sends (<= 25 products/run) |

Admin recovery actions (bearer-authenticated): cancel search; late-ingest of a `ready`/`triggered` snapshot (only with stored `provider_ref` and `now < provider_expires_at`; never triggers).

## 14. Poison messages and DLQ

- Validation first: a message that fails the type guard (`v`, `type`, id shapes, `productIds` size) is `ack`ed and logged as `poison_message` with the failing field (no body dump). It is not sent to the DLQ (each DLQ send costs a queue write operation, verified).
- Each queue has a DLQ (`vs-search-dlq`, `vs-nutrition-dlq`; staging prefix `vs-staging-`; sharing one DLQ is UNVERIFIED U9). The DLQ consumer is deliberately tiny and idempotent: it logs a structured `dead_letter` event, then marks the referenced job `failed: internal_error` (if not terminal) or resets the referenced lookups to `retry_wait`. DLQ contents are never relied on: Free-plan retention is fixed at 24 h (verified), so D1 already holds the failure.
- Replays: an admin can re-send a job id; since all steps are CAS-guarded, replays are safe.
- DLQ depth is part of `GET /api/admin/stats` (UNVERIFIED how to read queue depth from a Worker; fall back to counting `dead_letter` events in logs).

## 15. Status polling contract

| Aspect | Contract |
|---|---|
| Endpoint | `GET /api/searches/{searchId}` (types: data-contracts.md section 14) |
| Intervals (`poll.intervalMs`) | `queued`/`fetching`: 3,000 ms for the first 30 s after `requestedAt`, then 5,000 ms, then 10,000 ms after 3 min; `enriching`: 3,000 ms; terminal: `poll = null` |
| Headers | non-terminal: `Cache-Control: no-store`, `Retry-After: <ceil(intervalMs/1000)>`; terminal: `Cache-Control: public, max-age=60` only when F = `fresh` (never with a CapacityNotice), else `no-store`; `ETag`; a `partial` of case (b) may later be superseded by `complete`, which the 60 s max-age bounds |
| ETag | `"<searchId>-v<version>-<limit>-<section>-<F>-<C>"`; F = `fresh|stale|expired` derived from `asOf` and the freshness windows (no extra read); C = CapacityNotice reason or `0`, read from `budget_periods` + `runtime_flags` only when F is not `fresh`. The handler first reads `searches.version`/`status`/`as_of` (H5 note), computes F (and C when needed), then compares `If-None-Match`; match -> `304`. Freshness changes and capacity notices therefore change the ETag even when `version` does not |
| Give up | `poll.giveUpAfter` = `jobs.deadline_at` (+ nutrition deadline when enriching); the server guarantees a terminal status by then (sweeper) |
| Client rules | honour `Retry-After`/`poll.intervalMs`; stop at a terminal status; never poll faster than 2 s; back off exponentially on 429/5xx |
| Cost | A poll is one Worker request and ~2 D1 row reads. A client following the intervals above polls about 60 times for a typical cold 1-page search (fetching ~3 minutes = 30 s / 3 s = 10 polls + 150 s / 5 s = 30 polls = 40; enrichment ~1 minute at 3 s = 20; total ~60, ~120 rows read) and about 80 for a 3-page search (enrichment ~2 minutes = 40). Range ~40 to ~150 depending on how long fetching (a 20-minute fetch adds ~100 polls at 10 s) and enrichment take. Against the Free request budget (100,000/day, verified 2026-10-09) this is ~0.1 percent per search; see architecture.md section 6.2 |

## 16. Free-plan queue retention and operation implications

- Retention is fixed at 24 h on Free (Paid: up to 14 d, default 4 d; verified). Any message that stays unconsumed for 24 h is dropped. Therefore: all designed message delays are <= 1 h (poll <= 60 s; USDA cooldown <= 65 min; budget windows <= 1 h), longer waits (24 h to 28 d nutrition retries, negative-result revalidation, 90-day expiry) live in D1 `wake_at` and are re-queued by the sweeper, never by long queue delays.
- Operation budget (verified: 10,000 ops/day on Free, one op per 64 KB write/read/delete, about 3 ops per delivered message, +1 per retry read, +1 DLQ write). Per-search figures and daily capacity: [architecture.md section 6](architecture.md#6-free-plan-budget-and-viability). Because polling and ingest parts use `message.retry` (1 read op each) instead of new messages (3 ops each), a cold 1-page search costs ~49 queue ops on the Paid-style config (job message 9; 13 nutrition messages x 3 + ~1 retry = 40) and ~218 on the Free-chunked config (7 ingest parts, nutrition batch of 1); a 3-page search is ~114 / ~557.
- Consumers must not rely on message order, retention, or exactly-once delivery.

## 17. State machine diagrams

### 17.1 Job (`jobs.status` x `jobs.stage`)

```
                           claim (H6)                         retry(delay) after poll / part
          +--------+  ------------------>  +---------+  --------------------------------->  +---------+
 create ->| queued |                        | running |                                       | waiting |
          +--------+  <---- sweeper -----   +----+----+  <-------- claim (due) -------------  +---------+
                           (lease expired)       |
        stages inside running/waiting:           |
        trigger --T6a--> poll --ready--> ingest(part 0..k) --last part--> finalize
                                                 |
                       +-------------------------+----------------------------+
                       v                         v                            v
                  +-----------+            +----------+                 +-----------+
                  | succeeded |            |  failed  |                 | canceled  |
                  +-----------+            +----------+                 +-----------+
                  (finalize ok)    (trigger_rejected, trigger_retries_exhausted, trigger_outcome_unknown,
                                    snapshot_failed, snapshot_deadline_exceeded, download_failed,
                                    payload_invalid, ingest_failed, search_capacity_reached, provider_disabled, internal_error)
                                                                    (snapshot_canceled, canceled_by_admin)
```

### 17.2 Search (`searches.status`) and per-stage status

```
 queued --trigger ok--> fetching --finalize--> enriching --pending=0 and page_coverage=full-----> complete
   |                       |                      |  \--pending=0 and coverage not full----------> partial (final)
   |                       |                      |  \--nutrition deadline, pending>0------------> partial --late lookups done, coverage full--> complete
   +------ job failed -----+-----> failed         (finalize with 0 products: complete if coverage=full else partial)

 listing_stage:    pending --(job running)--> running --(finalize)--> done        | failed
 nutrition_stage:  pending --(finalize)-----> running --(pending=0)--> done       | skipped (0 products)
```

### 17.3 Nutrition lookup (`nutrition_lookups.status`)

```
  (no row) --H11 claim--> in_progress --match--> matched --expires/revalidate--> in_progress (round + 1)
                              |    \--clean no candidate--> no_match --next_attempt_at--> in_progress (round + 1)
                              |    \--transient/budget/cooldown--> retry_wait --due--> in_progress
                              |    \--attempts exhausted--> failed --+24 h--> in_progress (round + 1)
                              \--lease expired (sweeper)--> retry_wait
```

### 17.4 Pagination state at finalize

State derivation per page is a pure table (data-contracts.md section 7, rules R1 to R9); the finalize stage computes it once and writes `page_fetch_state`. Failure before ingest -> all `failed`; failure after partial ingest -> all `incomplete`.

### 17.5 End-to-end timeline (design example, Paid-style config, default 1 page, N = 65)

| t | Event | Queue ops (cumulative) |
|---|---|---|
| 0 s | POST, search+job created, message sent | 1 write |
| ~1 s | consumer: gate + reserve ~80 units, trigger -> `retry(10 s)` | 1 read, total 2 |
| 11 s to ~3 min | ~6 polls via `retry` | +6 reads (8) |
| ready | ingest+finalize+reconcile (delivered ~69 replaces the 80 reserved) in the last poll invocation; 13 nutrition messages sent | +13 writes (21) |
| ready + ~1 to 3 min | 13 nutrition deliveries (+ ~1 retry) | +13 reads, +13 deletes, +1 (48) |
| end | job message acked | +1 delete |
| **Total** | | **~49** (3 pages, N = 170: ~114) |
