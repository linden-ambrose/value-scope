# ValueScope deployment readiness (M8)

Status: **nothing here has been executed.** No deploy, remote migration, secret creation, network call or live provider call has happened. Every step below is for a human to run, with explicit approval where marked. `LIVE_TRANSPORT_WIRED` is `false`, `SCRAPING_ENABLED` is `"false"`, so even a correct deploy cannot generate Bright Data traffic.

**A dry-run build does not prove edge behaviour.** `npm run build` (`wrangler deploy --dry-run`) only proves the bundle and config parse and that bindings are listed. It does not exercise static asset routing, headers, queues, cron, D1 limits or CPU on Cloudflare.

**Staging validation (M9):** the proposed staging topology, evidence matrix, approval request table and the local smoke (`node worker/scripts/local-smoke.mjs`) are in `staging-validation.md`. It uses the `-staging` suffix naming of `worker/wrangler.staging.example.jsonc` (for example `vs-search-staging`), which supersedes the `vs-staging-` prefix mentioned in section 2.1 and 3.1.

## 1. Source of truth

`worker/wrangler.jsonc` is the config. `worker/test/unit/wrangler-readiness.test.ts` asserts it and asserts that this document names every cron and queue found there, so the two cannot silently drift.

## 2. Preflight checklist (human)

### 2.1 Resources to create (Cloudflare account; needs approval, do not run from an agent)

- [ ] D1 database (replace the local placeholder id `00000000-0000-0000-0000-000000000000` in a reviewed config change; the repo must never contain a real id in a test fixture).
- [ ] Queues (Free plan): `vs-search`, `vs-nutrition`, `vs-search-dlq`, `vs-nutrition-dlq`. Staging uses the `vs-staging-` prefix and a separate D1 database.
- [ ] One Worker named `valuescope` serving `/api/*` and the static assets (`../web/dist`) together.

### 2.2 Bindings and consumers (from `wrangler.jsonc`)

| Item | Value |
|---|---|
| D1 binding | `DB` (`migrations_dir`: `migrations`) |
| Producer `SEARCH_QUEUE` | queue `vs-search` |
| Producer `NUTRITION_QUEUE` | queue `vs-nutrition` |
| Consumer `vs-search` | `max_batch_size` 1, `max_retries` 80, DLQ `vs-search-dlq` |
| Consumer `vs-nutrition` | `max_batch_size` 1, `max_retries` 20, DLQ `vs-nutrition-dlq` |
| Consumer `vs-search-dlq` | `max_batch_size` 1, `max_retries` 3, no further DLQ |
| Consumer `vs-nutrition-dlq` | `max_batch_size` 1, `max_retries` 3, no further DLQ |
| Assets | directory `../web/dist`, `run_worker_first: ["/api/*"]`, `not_found_handling: single-page-application` |

### 2.3 Crons (Free plan allows 5 cron triggers per account; this Worker uses 3, leaving 2)

| Cron | Task | Cadence |
|---|---|---|
| `*/5 * * * *` | sweeper (recovery, re-send, deadlines, orphan ledger entries) | every 5 minutes |
| `0 * * * *` | hourly (nutrition re-queue, ledger boundary, `ops_snapshot`) | hourly |
| `0 3 * * *` | daily retention prune (`sweep_daily`, dry-run unless `PRUNE_APPLY` is exactly `true`) | 03:00 UTC |

Note: architecture.md section 9 and the config now agree on the daily cron `0 3 * * *` (`CRONS.daily` in `worker/src/app/scheduled.ts` is authoritative).

### 2.4 Secrets (names only; set by the account owner with `wrangler secret put <NAME>`; never in the repo, bundle, tests or logs)

| Name | Needed for | Who sets | Required before |
|---|---|---|---|
| `ADMIN_TOKEN` | admin routes (404 while unset) | account owner | any admin use |
| `IP_HASH_SALT` | per-client counters and admin lockout hash | account owner | enabling scraping (refused until set); recommended before public traffic |
| `FDC_API_KEY` | USDA nutrition lookups (absent or `DEMO_KEY` disables the adapter) | account owner | nutrition enrichment on live USDA |
| `BRIGHT_DATA_API_KEY` | Bright Data trigger/poll/download | account owner, **only after G-LIVE-SCRAPE** | live scraping; leave unset until then (a key in env can never allow a call while the transport is unwired) |

The Open Food Facts user agent is a constant in code (`OFF_USER_AGENT`, currently `ValueScope/0.1 (contact pending)`), not a secret; set a real contact before any live OFF traffic (user decision).

### 2.5 Vars

| Name | Value | Where |
|---|---|---|
| `SCRAPING_ENABLED` | `"false"` | `wrangler.jsonc` `vars` (the only var; the readiness test enforces this) |
| `PRUNE_APPLY` | unset (dry run) | not in `wrangler.jsonc`. Setting it to exactly `true` requires approval (section 6) and either a dashboard-set variable or a reviewed config change, which the readiness test will force you to update deliberately. A dashboard-set variable can be dropped by a later `wrangler deploy` unless `keep_vars` is used; that falls back to dry run (the safe direction), so re-check the value after every deploy. Setting it never affects scraping: `SCRAPING_ENABLED` stays `"false"` and live transport stays unwired. |

### 2.6 Migrations (remote: needs approval; run in this order, never skip)

1. `0001_init.sql`
2. `0002_job_failure_provider_disabled.sql`

Before applying: record a **D1 Time Travel restore point** (`wrangler d1 time-travel info <db>` prints the current bookmark/timestamp; write it down). Time Travel retention on the Free plan is UNVERIFIED here; confirm in the dashboard. Migration 0002 changes a constraint on `jobs`; a down-migration does not exist (see rollback).

### 2.7 Local verification (no network)

```
cd worker
npm run typecheck
npx vitest run test/unit
npx vitest run test/workers
npm run build
cd ../web && npm run build   # produces web/dist consumed by [assets]
```

## 3. Rollout and rollback

### 3.1 Rollout order (each step human-run, each gated by approval)

1. Create D1 + queues + DLQs (staging first, `vs-staging-` prefix).
2. Record Time Travel restore point; apply 0001 then 0002 to staging.
3. Set staging secrets `ADMIN_TOKEN`, `IP_HASH_SALT` only. Do **not** set `BRIGHT_DATA_API_KEY`.
4. `web` build, then deploy staging. Run the smoke plan (section 4).
5. Repeat for production only after the staging evidence (section 5, column "requires staging-edge proof") is collected.
6. Leave `SCRAPING_ENABLED` `"false"` and `PRUNE_APPLY` unset after every step.

### 3.2 Rollback

- **Code**: redeploy the previous Worker version (`wrangler rollback` or redeploy the previous commit). Queue messages are idempotent and CAS-guarded, so mixed versions are safe for this schema.
- **Schema**: there are no down migrations. 0002 is additive in intent but is a table rebuild/constraint change; roll back with a Time Travel restore to the recorded point (this also discards data written since: acceptable pre-launch, a decision once there is real data).
- **Kill switches (fastest first)**: (1) `POST /api/admin/scraping {"enabled":false}`; (2) `POST /api/admin/budget/trip {"scope":"external","reason":"..."}`; (3) leave/unset `PRUNE_APPLY` (back to dry run on the next 03:00 UTC tick); (4) config `SCRAPING_ENABLED` `"false"` via redeploy.
- Prune is irreversible once applied; there is no undo outside Time Travel. This is why it ships as dry-run.

## 4. Minimal-cost smoke-test plan

### 4.1 Phase A: fakes only (free, offline, repeatable)

Run the local suites (section 2.7). They use fake providers, a network guard that fails any outbound request, and counting fakes that assert zero provider calls (`test/workers/app/daily-ops.test.ts`, `test/workers/app/scheduled.test.ts`).

### 4.2 Phase B: staging deploy with scraping off (no provider traffic possible)

Checks (human, `curl` against the staging hostname):

- `GET /api/health` returns 200 JSON with `X-Content-Type-Options: nosniff` and a `Cache-Control` header.
- `GET /` and a deep SPA path return the app shell; `GET /api/does-not-exist` returns the JSON 404 (not the SPA shell).
- `GET /api/admin/stats` without a token returns 401/404; with the token returns counters.
- `POST /api/searches` for a query: expect a capacity refusal (`search_capacity_reached`) or a cache-miss with no trigger, never a provider call.
- Verification labels: product pages/results show the matched-basis/verification wording and never present a low-confidence match as verified (local proof: `test/unit/ranking`, `test/unit/matching`; edge presentation is a manual check).
- Admin kill switch: `POST /api/admin/scraping {"enabled":false}` returns `effective:false`.
- Let the three crons fire once; observe `sweep_five_minute`, `ops_snapshot`, and (after 03:00 UTC) `sweep_daily` with `mode:"dry_run"`.

Verification of no unexpected billable activity:

- Cloudflare dashboard: Workers requests, Queues operations (Free: 10,000/day), D1 rows read/written all within Free limits; no Paid plan or billing change.
- Bright Data Billing Overview: usage and balance unchanged from the recorded pre-deploy values (the Worker holds no Bright Data key and no transport, so any change means consumption elsewhere, per the U29 note).
- Secret readiness: `wrangler secret list` shows only the expected names; no `BRIGHT_DATA_API_KEY` during Phase B.
- Budget alerts: confirm a human-visible sink exists for `ledger_tripped`, `delivered_exceeds_estimate`, `dead_letter`, `ledger_entries_held` (until a tool is chosen, this is a manual `wrangler tail` checklist).

### 4.3 Phase C: live scrape. NOT PART OF THIS PLAN

A live Bright Data step is **explicitly approval-gated (G-LIVE-SCRAPE)** and is not described as executable here. It additionally needs a code change (wiring a live transport, which does not exist), an approved record cap, and every row of provider-budget.md section 12.1 resolved. Do not run, script or schedule it from this document.

## 5. Four-way matrix

### 5.1 Locally proven (offline, tests in this repo)

| Area | Evidence |
|---|---|
| Config shape: 3 crons <= 5, queue/DLQ pairing, no secret-like vars, migrations 0001+0002 | `worker/test/unit/wrangler-readiness.test.ts`, `worker/test/unit/wrangler-assets-config.test.ts`, `worker/test/unit/migration-0002.test.ts`, `worker/test/unit/migration-checks.test.ts` |
| Provider gate and kill switch (exact `"true"`, live transport required, no live FetchLike) | `worker/test/unit/providers/config.test.ts`, `worker/test/workers/stages/gate.test.ts`, `worker/test/workers/app/compose.test.ts`, `worker/test/unit/providers/network-guard.test.ts` |
| Ledger, drift, boundary, reconcile, opId idempotency | `worker/test/workers/db/ledger.test.ts`, `worker/test/workers/db/ledger-boundary.test.ts`, `worker/test/unit/budget/budget.test.ts`, `worker/test/unit/budget/drift.test.ts`, `worker/test/workers/http/admin-opid.test.ts`, `worker/test/workers/http/admin-budget.test.ts` |
| Admin auth, lockout, secrets readiness, admin cancel/late-ingest | `worker/test/workers/http/admin-auth.test.ts`, `worker/test/workers/http/secrets-readiness.test.ts`, `worker/test/workers/http/admin-search.test.ts`, `worker/test/workers/db/admin.test.ts` |
| Queue consumers, crash recovery, F1 provider-disabled hold, DLQ handler | `worker/test/workers/queue/search-consumer.test.ts`, `worker/test/workers/queue/search-consumer-crash.test.ts`, `worker/test/workers/queue/search-consumer-f1.test.ts`, `worker/test/workers/queue/search-consumer-late-ingest.test.ts`, `worker/test/workers/app/dlq.test.ts`, `worker/test/workers/queue/nutrition-consumer.test.ts` |
| Sweeper, scheduled dispatch, ops snapshot, daily dry-run prune | `worker/test/workers/scheduled/sweeper.test.ts`, `worker/test/workers/app/scheduled.test.ts`, `worker/test/workers/app/daily-ops.test.ts`, `worker/test/workers/db/ops.test.ts`, `worker/test/workers/db/prune.test.ts` |
| Public API, ETag, leakage, routing | `worker/test/workers/http/post-searches.test.ts`, `worker/test/workers/http/get-search.test.ts`, `worker/test/workers/http/etag-retry.test.ts`, `worker/test/workers/http/routing.test.ts`, `worker/test/unit/api/leakage.test.ts` |
| Local D1 and queue behaviour (workerd/Miniflare) | `worker/test/workers/d1-behaviour.test.ts`, `worker/test/workers/db/schema.test.ts` |

Caveat: these run in local workerd/Miniflare, not on Cloudflare's edge.

### 5.2 Requires staging-edge proof (cannot be proven offline)

- Static assets: `run_worker_first: ["/api/*"]` actually routes `/api/*` to the Worker and everything else to assets; SPA fallback behaves for deep links; `/api/*` misses are not swallowed by the SPA fallback.
- `CF-Connecting-IP` is present and trustworthy for the client key (rate limits, admin lockout).
- Queue `max_retries`/`message.attempts` behaviour and the dead-letter hand-off on the real queue (U9); DLQ consumers actually invoked; whether two queues can share a DLQ (U9, not relied on).
- Cron CPU within the Free cap (10 ms; U1/U13) for sweeper, hourly and daily handlers; scheduled handler is invoked with the exact cron strings above.
- D1 limits on Free: 50 queries per invocation counting batched statements (U10), rows read/written per day, batch atomicity (U18), foreign-key behaviour on remote D1 (U2).
- Cache and response headers as delivered by the edge (`Cache-Control`, ETag/304 through Cloudflare, `Vary`, security headers on asset responses incl. any CSP, U9 asset header support).
- Real concurrency of D1 and queue consumers (CAS races observed only single-process locally).
- Workers log availability/retention (U15).

### 5.3 Blocked on provider-billing evidence (the user must obtain it; no code can resolve it)

- U22 reset timezone/instant of the monthly credit reset (code assumes 1st 00:00 UTC and guards +-30 min).
- U23 whether failed, empty or partial deliveries are charged (hard live-use gate; also the drift limitation in provider-budget.md section 10).
- U25 whether the trigger has a per-input record cap and whether it stops delivery or bills overage.
- U26 whether an authoritative usage/remaining-credits endpoint exists (otherwise manual reconcile only).
- Funding/payment-method protection: no card or funded balance that could incur overage (U21, U27; the hard stop at exhaustion is verified for unfunded accounts only).
- Snapshot-download charges (U5/U6): if downloads are billed the ledger under-counts.
- Field shapes and API behaviour (U5, U6, U11, U12, U17): tolerant adapters and hand-authored fixtures only.
- Partial/unready 200: a 200 for a snapshot that is not `ready` (instead of the documented 202) is unverified; safety rests on the stage's poll-to-ready gate.
- U20 the explicit empty-page signal (`empty_pages` is a placeholder).
- U1/U10 CPU to parse whole snapshots and batched-statement counting on the real plan.
- **The 5,000 free records are NOT a verified no-overage guarantee.** The ledger is a local guard; it cannot enforce provider-side billing.

### 5.4 User decisions and approvals

- Approve and perform: create Cloudflare resources; apply migrations remotely; deploy (staging, then production); set each secret.
- Approve `PRUNE_APPLY = "true"` (irreversible deletes) after reviewing at least one week of dry-run `sweep_daily` reports.
- Approve the retention families that stay policy-only (database-design.md section 9, "Implemented subset"): monthly `products`, `nutrition_*` pruning, `budget_ledger`/`budget_periods` 24-month pass; they cascade over provenance and the audit ledger.
- Decide the Workers plan (Free vs Paid, U19) and observability tooling for alerts.
- Provide a real contact for `OFF_USER_AGENT`.
- Decide on a failed-search previous-list behaviour (agent-log M6 decision B alternative).
- G-LIVE-SCRAPE: separate, explicit approval; requires all of section 5.3 resolved and a live transport implementation.

## 6. Approval list (summary)

Nothing in this document is executable without the owner's approval for: resource creation, remote migration, secrets, deploy, `PRUNE_APPLY`, plan/billing changes, and anything live. The runbook (operations-runbook.md) covers containment and reconciliation only.
