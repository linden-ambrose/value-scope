# ValueScope operations runbook (M8)

## 0. Read first

- **LIVE transport is unwired** (`LIVE_TRANSPORT_WIRED = false` in `worker/src/app/compose.ts`). No live `FetchLike` exists in this build, so **scraping cannot be enabled**: `POST /api/admin/scraping {"enabled":true}` can write the flag, but `effective` stays `false` and `blockedBy` contains `live_transport_disabled`.
- **No runbook step may enable live traffic.** Every response below is a containment, reconciliation or read action. Do not set `SCRAPING_ENABLED` to `"true"`, do not add a Bright Data key "to test", and do not deploy a live transport as a fix.
- Admin calls are authenticated with `Authorization: Bearer <ADMIN_TOKEN>` (name only; never paste the value into tickets, shell history or logs). Every admin response is `Cache-Control: no-store`. Request bodies are <= 2,048 bytes and unknown keys are rejected.
- Log events are single JSON lines (`console.log`); alerts use the same sink with a `code`. Use `wrangler tail` (or the dashboard log view; retention on Free is UNVERIFIED, U15) to see them. Event names below were grepped from `worker/src`.
- Whether Workers logs persist at all on the Free plan is UNVERIFIED (U15): if they do not, the D1 state and `GET /api/admin/stats` are the only durable evidence.

Read routes: `GET /api/admin/stats`, `GET /api/admin/budget`, `GET /api/health`, `GET /api/searches/{searchId}`.

Write routes (all `POST`, JSON):

| Purpose | Route | Body |
|---|---|---|
| Cancel a search | `/api/admin/searches/{searchId}/cancel` | none, empty, or `{}` |
| Late-ingest a stored snapshot (never triggers) | `/api/admin/searches/{searchId}/late-ingest` | none, empty, or `{}` |
| Trip the ledger | `/api/admin/budget/trip` | `{"scope":"period"\|"external","reason":"<=200 chars, required>"}` |
| Untrip | `/api/admin/budget/untrip` | `{"scope":"period"\|"external","reason":"optional"}` |
| Scraping flag (kill switch) | `/api/admin/scraping` | `{"enabled":false}` |
| Seed opening balance | `/api/admin/budget/seed` | `{"opId":"<1-64 [A-Za-z0-9_-]>","periodKey":"YYYY-MM","consumedExternally":<int>,"note":"..."}` |
| Reconcile to the billing page | `/api/admin/budget/reconcile` | `{"opId":"...","periodKey":"YYYY-MM","remainingCredits":<int>}` |
| Resolve one held entry | `/api/admin/budget/resolve` | `{"entryId":"snap_...","consumed":<int>}` or `{"entryId":"snap_...","consumed":"released"}` |
| Seed a curated query | `/api/admin/queries/seed` | see `handlers-admin.ts` (`run:true` goes through the normal creation pipeline and the closed gate) |

`opId` rules: the same `opId` with the same body is a no-op (`changed:false`); the same `opId` with a different body is `400 invalid_request` with `details:[{field:"opId",problem:"reused_with_different_request"}]` and `admin_op_conflict` is logged. Use a new `opId` for every genuinely new operation (for example `recon-2026-10-12T0930Z`). Numbers must be integers <= 1,000,000.

## 1. Symptom to response table

| # | Symptom | Observable signal (exact names) | Safe response | Escalate when |
|---|---|---|---|---|
| 1 | Search stuck in `queued`/`fetching`/`enriching` | `ops_snapshot` (hourly): `queued`, `fetching`, `enriching`, `oldestNonTerminalAgeMs`, `jobsOverdue`; `GET /api/searches/{id}` status unchanged; `sweep_five_minute` with `stoppedEarly:true` or `errors>0`; alerts `sweep_step_failed`, `sweep_producer_failed`, `sweep_stopped_early` | Wait two `*/5` sweeps (the sweeper re-sends lost messages, fails jobs past `deadline_at`, repairs searches whose job is terminal, sets `partial` after the nutrition deadline). If still stuck: `POST /api/admin/searches/{id}/cancel` with `{}`. Never re-trigger a scrape. | Stuck count rising across sweeps, or `sweep_step_failed` repeating for the same `step` (D1 health) |
| 2 | Messages in the dead-letter queue | alerts/events `dead_letter`, `dead_letter_handled`, `dead_letter_error`, `dlq_job_active`, `dlq_job_stale`, `job_not_found`; also `consumer_exhausted`, `consumer_exhausted_unclaimed` | The DLQ consumer already marks the job `failed: internal_error` or resets lookups to `retry_wait`; D1 is the source of truth (DLQ retention is 24 h). Check `GET /api/searches/{id}`; cancel if it is still non-terminal. Do not replay payloads by hand. | Any `dead_letter_error`, or `dead_letter` bursts (queue/consumer defect; also needed to prove U9 `message.attempts`) |
| 3 | Search ended `failed` with a `provider_disabled` flavour / `provider_disabled_hold` | alert `provider_disabled_hold` with `jobId`, `reason`, `configReason`, `held`, `jobFailed`, `listingFailed` | Expected whenever scraping is off or the live gate is closed mid-flight (decision F1: config-off is a hard stop). The ledger entry is held (`uncertain_held`), not released. Do nothing unless `held` entries need resolving (row 5). Never flip the flag on to "finish" it. | `provider_disabled_hold` while the system has never had a live transport (would mean a gate or state bug) |
| 4 | Budget near the ceiling / ledger tripped | alerts `ledger_tripped` (reasons list), `ledger_auto_trip` (`periodKey`, `reasons`), `delivered_exceeds_estimate`; `ops_snapshot`: `reservedUnits`, `uncertainHeldUnits`, `periodTripped:"true"`, `externalTrip`; `GET /api/admin/budget` | Read `GET /api/admin/budget` first. Containment is already automatic (`search_capacity_reached`). To hold deliberately: `POST /api/admin/budget/trip {"scope":"external","reason":"manual hold"}`. To correct the figures: reconcile (row 5). Untrip only after a reconcile and a human check: `POST /api/admin/budget/untrip {"scope":"period","reason":"verified against billing page"}`. | Any trip you cannot explain from the reasons; `delivered_exceeds_estimate` (estimate model wrong, U24) |
| 5 | `uncertain_held` entries accumulate | alerts `ledger_entries_held` (`periodKey`, `held`), `reconcile_pending`, `trigger_outcome_unknown`; `ops_snapshot.uncertainHeldEntries/Units` | Preferred: reconcile to the billing page: `POST /api/admin/budget/reconcile {"opId":"<new>","periodKey":"2026-10","remainingCredits":<billing page value>}`. Single entry: `POST /api/admin/budget/resolve {"entryId":"snap_...","consumed":<n>}` or `"consumed":"released"`. Late-ingest (only if a stored provider ref exists and not expired): `POST /api/admin/searches/{id}/late-ingest`. Note: a reconcile that folds >= 4 held entries makes those rows count as drift anomalies and may re-trip until 4 newer delivered samples exist. | Held units > 5 percent of the allowance (alert threshold from architecture.md section 10); billing figure disagrees with the ledger |
| 6 | Next-period ledger row not opened (fail-closed hold) | `ops_snapshot.periodOpen: false` (JSON boolean); alerts `sweep_step_failed` with `step` in `ledger.period`, `ledger.boundary`, `ledger.sweep`, `ledger.previous`, `ledger.autotrip`; searches answered `search_capacity_reached` with `reason:"period_boundary"` around the UTC boundary | Expected for +-30 min around the 1st 00:00 UTC (U22 guard). Outside that window it is a hold: wait for the next hourly sweep (`0 * * * *`), do not force-open rows by hand. If the open period stays closed, seed the opening balance with a new `opId` once the row exists: `POST /api/admin/budget/seed`. | Still closed after two hourly sweeps (D1 error or clock issue) |
| 7 | `ADMIN_TOKEN` unset | every `/api/admin/*` answers `404 not_found` (deliberately indistinguishable); `POST /api/admin/scraping {enabled:true}` is not reachable | Set the secret by name (human only, outside this runbook). | If admin cannot be restored, the system keeps scraping off: no action is urgent because no live traffic is possible |
| 8 | `IP_HASH_SALT` unset | alert `ip_hash_salt_missing`; per-client limits fall back to unsalted hashes; enabling scraping is refused `400` with `details[].problem == "readiness_blocked:ip_hash_salt_missing"` (and `admin_token_missing` when applicable) | Set the secret by name (human only). Disabling (`{"enabled":false}`) always works. | Salt rotated mid-hour (counters reset; acceptable) |
| 9 | Admin lockout | admin responses `429 rate_limited` with `Retry-After`; counters keyed per client per UTC hour (5 failures/hour) | Stop sending requests; the lockout lapses at the next UTC hour. Do not retry in a loop (a wrong token keeps failing and the lockout holds). | Lockout from an address you do not recognise (credential-guessing); rotate `ADMIN_TOKEN` |
| 10 | Prune report anomalies | `sweep_daily`: `mode`, `statements`, `rows*`, `skippedPreviousSearchOfActive`, `skippedActiveJob`, `skippedOpenHold`, `skippedNonTerminalStatus`, `hasMore:true`, `errors>0` | In `mode:"dry_run"` (default) nothing is deleted: the counts are what an apply run would delete. `hasMore:true` is normal while a backlog drains (<= 40 searches per run). Large `skipped*` counters are protections working. Do not set `PRUNE_APPLY` without the approval in deployment-readiness.md section 5.4. | `errors>0` repeating; counts wildly beyond the retention table; `mode:"apply"` while `PRUNE_APPLY` is believed unset (report it). Known gap: `sweep_daily` logs only the NUMBER of errors, not the family or code; the next daily run retries, and a persistent `errors>0` or a `prune_error` alert is escalated |
| 11 | Daily prune failed | alert `prune_error` (`family:"prune"`, `name`); no `sweep_daily` line that day | The next 03:00 UTC run retries; the prune is idempotent and bounded. Read-only otherwise. | Two consecutive days, or `scheduled_error` for the same cron |
| 12 | Scheduled handler error / unknown cron | alerts `scheduled_error` (`cron`, `name`), `unknown_cron` (`cron`), `sweep_step_failed` (alerts); `ops_snapshot_error` is a LOG event, not an alert | Compare the dashboard cron list with the three expected expressions (deployment-readiness.md). Each cron is independent and retried on its next tick. | `unknown_cron` (config drift), or errors on every tick |
| 13 | Queue message loss (24 h retention) | `GET /api/searches/{id}` frozen; `ops_snapshot.jobsOverdue > 0`; alerts `sweep_producer_failed`, `queue_settle_failed`, `queue_handler_exception`, `queue_invalid_outcome`, `poison_message` | Nothing to restore: state lives in D1 `wake_at` columns and the five-minute sweeper re-sends (no second scrape: a job with a stored provider ref resumes from it). Free-plan queue retention is 24 h, so anything older is gone by design. | Sweeper itself failing (row 12) or the daily Free queue operation budget exhausted (10,000 ops/day) |
| 14 | HTTP-level enqueue failures | events `http_enqueue_failed`, `http_mark_enqueued_failed`, `http_unhandled` | The search row exists; the sweeper re-sends `queued` jobs within 5 minutes. | Persistent (queue binding or quota) |

## 2. What to verify before and after any admin write

1. `GET /api/admin/stats` and `GET /api/admin/budget` before and after (compare used/reserved/uncertain).
2. After scraping-related writes confirm `effective:false` and `blockedBy` still non-empty.
3. Look for the matching admin event: `admin_trip`, `admin_scraping`, `admin_budget_op`, `admin_cancel`, `admin_late_ingest`, `admin_query_seed`, `admin_op_conflict`, `admin_error`.

## 3. Kill switches (all are containments)

| Switch | How | Notes |
|---|---|---|
| Runtime flag | `POST /api/admin/scraping {"enabled":false}` | Always allowed; the only write that is allowed with secrets missing |
| External trip | `POST /api/admin/budget/trip {"scope":"external","reason":"..."}` | Survives period rollover until untripped |
| Config | `SCRAPING_ENABLED` stays `"false"` in `wrangler.jsonc` | Changing it is a deploy and needs approval |
| Prune | `PRUNE_APPLY` unset (anything other than the exact string `true` is a dry run) | Default state |

## 4. Not in scope of this runbook

Anything that needs a live provider call, a deploy, a remote migration, or a secret change: stop and escalate to the owner (see docs/deployment-readiness.md section 6 for the approval list).
