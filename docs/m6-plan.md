# M6 working plan (Overseer; baseline HEAD c58b21a, M0-M5 committed, tree clean at start)

Authoritative sources: implementation-plan.md section 4 "M6", data-contracts.md section 14 (routes, ETag, errors), queue-lifecycle.md (limits, admin recovery), provider-budget.md sections 10/17 (admin, F1). Live transport stays unwired; `SCRAPING_ENABLED` stays false; every provider is a fake in tests.

## Reconciliation of the brief with the approved plan
- Routes are exactly the data-contracts section 14 table. Additions needing a user note (not a public contract change): admin late-ingest is listed under admin recovery actions in queue-lifecycle.md section on recovery and was deferred to M6 by M5, but no route name exists; M6 uses `POST /api/admin/searches/{searchId}/late-ingest` (mirrors `cancel`), bearer-authenticated, library-only call into M5 `adminLateIngest`.
- `POST /api/admin/scraping { enabled }` writes ONLY the D1 runtime flag; the response reports the EFFECTIVE state (`effective: false` while config/transport are closed) and carries no way to wire transport.
- Frontend (M7) is out of scope; no `web/`.
- `provider_disabled` is mapped by the public mapper to a capacity-style failure (`search_capacity_reached` / `scraping_disabled`) only when the stored listing code allows it; otherwise `internal_error` with an honest operational message. Decision recorded below.

## Acceptance checklist
A1 each route's success and error table (section 14) incl. 404 for malformed ids, 405 + Allow, 413 at 2,048 bytes on the stream, strict body validation (unknown keys), X-Request-Id on every response, JSON content type, no secrets/provider names.
A2 POST /api/searches: dedupe of concurrent identical POSTs (one job), fresh cache hit = zero provider and queue calls (only one recent_queries write per 10 min), stale serves previous + new search, `decideRefresh` decline = 200 + staleReason, uncached + exhausted ledger = 429 search_capacity_reached with capacity + suggestions and cached results still served, public_new class share/pages rules, per-client limit (10 creations/day, IPv4 / IPv6 /64) with Retry-After, failure cooldown.
A3 GET /api/searches/{id}: SearchSummary agreement between create and poll, `results` only via readMaterialisedResult -> toPublicResult, previous_search serving, notices, poll hint, limit/section/cursor validation.
A4 ETag `"<searchId>-v<version>-<limit>-<section>-<F>-<C>"`: F and C computed BEFORE If-None-Match; one-row read on the 304 path while fresh; `asOf` null => F `none`, C `0`; Cache-Control matrix; no stale 304.
A5 GET /api/products/{id} (getProductDetail projection), GET /api/recent-queries (completed only, <= 20), GET /api/health (no D1).
A6 Admin: bearer constant-time (hash both sides), 404 when secret unset, 401/403, failed-attempt counter, no-store, strict bodies, idempotent budget ops, cancel, stats, curated seed, scraping flag (effective state), late-ingest via the gated M5 library with fakes only; failJob(..., null) reachable only from admin handlers.
A7 F1 at the API boundary: closed gate => no provider call from any handler; provider_disabled shown honestly; held ledger entry untouched by reads.
A8 Leakage: allowlist mappers + malicious-extra-field tests; network guard (global fetch throws) intact.

## Dependency graph and ownership (no shared files)
T0 Overseer: this plan, `worker/src/http/contracts.ts` (frozen), docs additions.
T1 data-developer: `worker/src/db/read.ts` (+ `worker/test/workers/db/read.test.ts`): ReadRepo + admin writes that have no repo yet (curated seed, cancel orchestration helper only if missing).
T2 product-developer: `worker/src/http/map.ts`, `worker/src/http/capacity-view.ts` (+ unit tests under `worker/test/unit/http/`).
T3 platform-developer (after T1/T2 interfaces compile; can start router/headers/body/errors wiring in parallel against contracts.ts): `worker/src/http/{router,headers,etag,handlers-public,handlers-admin,index}.ts`, `worker/src/index.ts`, tests under `worker/test/workers/http/`.
T4 QA: component QA per task (T1 Sonnet, T2 Opus because capacity/ETag/class, T3 Opus admin/spend), then one seam QA (Opus).

## Decisions recorded (Overseer)
- D-provider_disabled: a search whose job code is `provider_disabled` is shown as `failure.code = search_capacity_reached`, `capacityReason = scraping_disabled`, `retryable = true`, `retryAfter = null`. The stored listing code stays `internal_error`. The message must not assert the CURRENT switch state ("was paused while live searches were switched off; start a new search to try again"), because the stored failure outlives a later re-enable.
- D-unknown-capacity: a missing/unreadable budget period or usage is UNKNOWN, not exhausted: the read-time class fails closed to `period_boundary` with `resetsAt = null` (never an invented reset, never "allowance used up"). `allowance_exhausted` only when usage is a valid number at/over the ceiling.
- D-persisted-reason: a failed capacity search is mapped from the PERSISTED `searches.capacity_reason` (SearchView.capacityReason, M6 additive read), with `retryAfter` derived by deriveCapacityResetsAt(reason, completedAt, now).
- D-late-ingest route: `POST /api/admin/searches/{searchId}/late-ingest` (documented addition; admin only).
- Known residual (M6/M7): a previous_search serve uses this search's page rows for the empty-page freshness window (PreviousResult has no page facts); page-coverage notices for a served previous list come from this search's coverage.
