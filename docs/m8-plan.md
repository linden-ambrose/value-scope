# M8 working plan (Overseer; baseline HEAD f2c90f5, M7 committed, tree clean at start). LOCAL/OFFLINE only.

Gates unchanged: SCRAPING_ENABLED "false", LIVE_TRANSPORT_WIRED false, no deploy, no provider traffic, no package, no schema/migration, no new Cloudflare resource.

## Inventory -> gap table
| Area | Exists (evidence) | Minimal delta | Owner | Test |
|---|---|---|---|---|
| Logs/alerts | ~50 structured events (queue, DLQ, trigger, ledger, admin, http, sweeps); redacting sink with secret scrubber; `sweep_five_minute`/`sweep_hourly` summaries | `ops_snapshot` (hourly) and `sweep_daily` summary: gate state, in-flight search count + oldest age, uncertain_held count, DLQ-adjacent counters; privacy-safe, capped, read-only | data (read) + platform (wire) | statement counts, no secrets, no behaviour change |
| Pruning | policy approved in database-design.md section 9; placeholder `runDailySweep(): {pruned:0}` | `db/prune.ts`: bounded, idempotent, children-first, DRY-RUN by default; apply only when `PRUNE_APPLY === "true"` (exact string, default off); protections for active searches, previous-list serving, recovery refs, open ledger holds | data | races, partial progress, repeat runs, LIMITs, mutation checks |
| Drills | F1/late-ingest/DLQ/sweeper/admin tests exist (M5/M6) | add only missing local drills (prune safety, daily dry-run, ops snapshot never calls a provider) | platform | counting fake provider = 0 calls |
| Deploy readiness | wrangler assets/crons/queues/DLQ configured; assets config test | readiness config test (cron count <= 5, no secret vars, queue/DLQ pairs, SCRAPING_ENABLED false) + docs: preflight, rollout/rollback, smoke plan, runbook, staging/edge proof matrix | platform + docs | config assertions |
| M6/M7 lows | listed in agent-log | triage table only (no operationally significant open item found that is low-risk to fix) | Overseer | n/a |

## Retention scope decision
Implemented now (daily, section 9): search-family prune (fetch_snapshots 30 d, searches non-latest 30 d / failed 14 d, latest finished kept 365 d), `rate_limit_counters` (window_end < now - 2 d), `recent_queries` newest-200 cap with curated/completed exceptions. NOT implemented (policy only, needs approval because they cascade over product/nutrition provenance and the audit ledger): monthly `products`, `nutrition_*`, `budget_ledger`/`budget_periods` 24-month pass, `price_observations` (already opportunistic in ingest).
