# ValueScope staging validation (M9)

Status: **nothing in sections B to E has been executed.** The only thing run so far is the local smoke (section A.1), which uses `wrangler dev --local` on this machine: no Cloudflare account, no token, no remote binding, no provider traffic. `SCRAPING_ENABLED` is `"false"`, `LIVE_TRANSPORT_WIRED` is `false`, `PRUNE_APPLY` is absent. Staging cannot clear any live-provider blocker (section F).

Companion documents: `deployment-readiness.md` (preflight/rollout), `operations-runbook.md` (containment), `m9-plan.md` (inventory).

## A. Environment and evidence matrix

Tags: **LT** locally tested (cite test or smoke check), **EU** externally unverified (needs the Cloudflare edge or a human), **BL** blocked (needs provider evidence or an owner decision).

### A.1 Local smoke (the only thing executed in M9)

Run: `node worker/scripts/local-smoke.mjs` (Node 22, no dependencies, about 30 s, hard timeout 120 s). It applies migrations 0001 and 0002 to a throw-away local D1 under the OS temp directory, starts `wrangler dev --local --test-scheduled` twice (once without, once with a synthetic admin token passed via `--var`), asserts over real HTTP against local workerd, then kills the process tree and deletes the temp directory. It refuses to run if `--remote` is in any wrangler argument, runs the child with an allowlisted environment (no `CLOUDFLARE_*`, no provider keys), and never prints the synthetic token.

| Check | Assertion |
|---|---|
| a1, a2 | `/` and `/search/abc` serve the SPA `index.html` from assets with no Worker header (SPA fallback bypasses Worker code) |
| b | `/api/health` is Worker JSON with `X-Request-Id` |
| c1-c3 | `/api/unknown` 404 JSON envelope; malformed `POST /api/searches` 400; oversize 413 |
| d1 | admin routes 404 while no token is configured |
| d2-d4 | with the synthetic token: no header 401, wrong token 403, correct token 200 on `GET /api/admin/stats`; every status carries `no-store` and `Vary: Authorization` |
| d5 | the synthetic token never appears in wrangler output |
| e1-e3 | `*/5`, hourly, daily crons return 200 and log `sweep_five_minute`, `sweep_hourly` + `ops_snapshot`, `sweep_daily` with `mode":"dry_run"` while `PRUNE_APPLY` is unset |
| f | `POST /api/admin/scraping {"enabled":true}` without `IP_HASH_SALT` is 400 `readiness_blocked` (fail closed) |

Two local findings the smoke encodes (both are properties of the current config, not bugs fixed in M9):

1. With `assets` plus `run_worker_first: ["/api/*"]`, the documented `/__scheduled` test route is answered by the SPA fallback (HTML), never by the Worker. Use `/cdn-cgi/handler/scheduled?cron=...` locally (check e0 asserts the swallow, e1-e3 use the working route). This does not affect real cron triggers, which are not HTTP.
2. On a fresh D1, `GET /api/admin/stats` is 503 `service_unavailable` until the current budget period row exists (`readBudget` returns null by design: no invented figure). The hourly sweep (or the first ledger operation) opens it. A staging smoke must run the hourly cron, or wait for it, before expecting 200 from `/api/admin/stats`.

### A.2 Assertion matrix

| Assertion | Local | Proposed staging | Production | Tag | Evidence |
|---|---|---|---|---|---|
| Config shape (3 crons, queue/DLQ pairs, one var, no secrets, no routes) | yes | n/a | n/a | LT | `test/unit/wrangler-readiness.test.ts`, `wrangler-assets-config.test.ts`, `staging-template.test.ts` |
| Staging template is isolated by name/ID, placeholder-only | yes | n/a | n/a | LT | `test/unit/staging-template.test.ts` |
| Bundle builds, bindings listed | yes | n/a | n/a | LT | `npm run build` (`wrangler deploy --dry-run`, no upload) |
| Asset routing, SPA fallback, `/api/*` Worker-first (workerd emulation) | yes | yes | yes | LT locally, EU at the edge | smoke a1-a2, c1 |
| Same routing on the real Cloudflare edge | no | observed 2026-10-13 (M10): `/` and `/search/abc` 200 HTML, `/api/*` Worker JSON, unknown `/api` 404 | proposed | EU for production | `docs/m10-staging-evidence.md` |
| Admin auth ladder 404/401/403/200, no-store, Vary | yes | observed 2026-10-13 (M10): 404 before the secret, then 401/403/200 with `no-store` and `Vary: Authorization` | yes | LT locally; observed on staging edge | smoke d1-d4, `test/workers/http/admin-auth.test.ts`, `docs/m10-staging-evidence.md` |
| Cron dispatch, dry-run prune default | yes | partly observed 2026-10-13 (M10): `*/5` fired twice and hourly once, outcome ok; the DAILY cron (and so `sweep_daily` dry-run) was NOT observed | yes | LT locally; EU for the daily cron | smoke e1-e3, `docs/m10-staging-evidence.md` |
| Enabling scraping refused without salt | yes | NOT observed on the edge: both secrets were uploaded together and `enabled:true` was deliberately never sent | yes | LT only | smoke f, `test/workers/http/secrets-readiness.test.ts` |
| Provider gate/kill switch, no provider call possible | yes | yes | yes | LT | `test/unit/providers/network-guard.test.ts`, `test/workers/stages/gate.test.ts` |
| Queue consumers, DLQ hand-off, `max_retries` on a real queue | simulated only | proposed | proposed | EU (U9) | `test/workers/queue/*`; real queue not exercised, and CANNOT be exercised in staging while the gate is closed (no job is ever created; see C-5 step 6): stays UNVERIFIED after M10 |
| `CF-Connecting-IP` present and trustworthy | no | header observed present on one edge request (M10 tail); trust and the per-client limiter UNVERIFIED (the only create call was refused by the capacity gate before the limiter) | proposed | EU | none |
| Free-plan CPU (10 ms), 50 subrequests, 50 D1 queries | no | observed, NOT proven compliant: tail `cpuTime` 11, 6 and 11 ms for three cron invocations, all `outcome: ok` with zero exceptions; 13 and 16 D1 statements; one HTTP request 2 ms | proposed | EU (U1, U10, U13) | `docs/m10-staging-evidence.md` |
| D1 batch atomicity, FK behaviour, Time Travel retention | no | proposed | proposed | EU (U2, U18) | none |
| Live-provider behaviour, billing, overage | no | no | no | BL | section F |

## B. Minimal staging topology

| Resource | Name | Notes |
|---|---|---|
| Worker | `valuescope-staging` | one Worker serves `/api/*` and static assets (`../web/dist`) |
| D1 | `valuescope-staging` | separate database; id is a placeholder until created |
| Queues | `vs-search-staging`, `vs-nutrition-staging` | producers `SEARCH_QUEUE`, `NUTRITION_QUEUE` |
| DLQs | `vs-search-dlq-staging`, `vs-nutrition-dlq-staging` | consumers with `max_retries` 3 |
| Crons | `*/5 * * * *`, `0 * * * *`, `0 3 * * *` | 3 of the 5 per-account Free triggers is the base config's figure; production would add 3 more and exceed 5 (UNVERIFIED limit, see D) |
| Vars | `SCRAPING_ENABLED` `"false"` only | no `PRUNE_APPLY` |
| Secrets | `ADMIN_TOKEN`, `IP_HASH_SALT` only | no `BRIGHT_DATA_API_KEY`, no `FDC_API_KEY` |

Isolation from production is by distinct Worker, D1 and queue names and a distinct D1 id; the template shares no name with `wrangler.jsonc` (enforced by `staging-template.test.ts`). The template `worker/wrangler.staging.example.jsonc` has a deliberately non-default filename, is never passed to wrangler by any repo script or test, and contains no routes or custom domain. The default `workers.dev` hostname is the only URL, and it exists only if the owner approves it (wrangler publishes a `workers.dev` URL by default when no routes are set: UNVERIFIED for 4.149.0, confirm in the deploy output). If the owner declines a public hostname, there is no staging edge smoke; `wrangler dev --remote` is NOT an alternative (it uses remote resources and would need the same approvals).

Staging being publicly reachable: it holds no provider key and cannot reach a provider, but it accepts public writes (search rows, rate-limit counters). Tear it down or leave it unauthenticated-admin-disabled between runs.

## C. PROPOSED, NOT EXECUTED command sequence

Every step needs the owner's explicit approval first (section E). All commands are for a human; run from `worker/` after `cd` there. `CFG` below means the owner's private copy of the template, `wrangler.staging.jsonc` (never committed).

### C-0 Local preconditions (no remote)

```
npm run typecheck
npx vitest run test/unit
node scripts/local-smoke.mjs
```

### C-1 Preflight safety assertions (stop on any mismatch)

1. Account identity: the account id shown by the login must equal the approved staging account id; record it. Abort otherwise.
2. `CFG` contents: `name` is `valuescope-staging`; every queue name ends `-staging`; D1 name `valuescope-staging`; `vars` is exactly `SCRAPING_ENABLED` `"false"`; no `routes`; no `PRUNE_APPLY`. (`staging-template.test.ts` asserts this for the template; re-check the copy with `grep`.)
3. The D1 id in `CFG` is the id printed at creation of the staging database, not the production id.
4. No provider secret exists: run `wrangler secret list -c CFG` only AFTER C-4 (it errors before the Worker exists); it must show nothing, or only `ADMIN_TOKEN`/`IP_HASH_SALT`. Also note `wrangler login` (an OAuth flow that writes local credentials) is part of row 1 below and needs the same approval; the account is not pinned by config, so confirm the account id by hand before any write.
5. Shell hygiene: this repo's launcher exports provider keys into the shell. Run every wrangler command in a shell where `BRIGHT_DATA_API_KEY`, `FOODDATA_API_KEY`, `FASTINO_API_KEY` are unset (`unset BRIGHT_DATA_API_KEY FOODDATA_API_KEY FASTINO_API_KEY`); wrangler does not upload shell variables, but a smaller environment removes the chance of an accidental `--var`/`secret put` reuse. Never run wrangler with `--env-file` pointing at the repo `.env`, and keep `worker/` free of `.env`/`.dev.vars` files.

### C-2 Create staging resources (remote write; creation)

```
wrangler whoami
wrangler d1 create valuescope-staging -c wrangler.staging.jsonc --update-config=false   # NEVER let wrangler patch a config; copy the printed id into the staging copy by hand
wrangler queues create vs-search-staging
wrangler queues create vs-nutrition-staging
wrangler queues create vs-search-dlq-staging
wrangler queues create vs-nutrition-dlq-staging
```

Copy the printed D1 id into `CFG` only. Re-run C-1 items 2 and 3.

### C-3 Restore point and migrations (remote write; order 0001 then 0002)

```
wrangler d1 time-travel info valuescope-staging -c wrangler.staging.jsonc
wrangler d1 migrations apply valuescope-staging --remote -c CFG
```

`migrations apply` applies `0001_init.sql` then `0002_job_failure_provider_disabled.sql` in file order. Record the bookmark from the first command before the second. **Rollback constraints:** D1 migrations are forward-only; there is no down migration. Recovery is a Time Travel restore to the recorded bookmark (this discards all data written since; retention on the Free plan is UNVERIFIED, confirm in the dashboard first) or a forward-fix migration. 0002 rebuilds a constraint on `jobs`, so a partially applied failure should be resolved by restore, not by hand-editing.

### C-4 Deploy with no secrets (remote write; admin stays 404)

```
npm --prefix ../web run build
wrangler deploy -c CFG --dry-run --outdir dist-staging
wrangler deploy -c CFG
```

Deploy output must list exactly: bindings `DB`, `SEARCH_QUEUE`, `NUTRITION_QUEUE`, `SCRAPING_ENABLED`; four queue consumers; three crons; the `workers.dev` URL (or none). Abort if a route, a production name, or an unexpected variable appears.

### C-5 Narrow smoke against the staging URL (`$STAGING`)

Read-only except where marked. Reuse the local assertions a1 to e3 and f as `curl` checks, in this order:

1. Public: `GET $STAGING/`, `/search/abc` (HTML shell, no `X-Request-Id`); `GET /api/health` (JSON, `X-Request-Id`); `GET /api/unknown` (JSON 404); malformed and oversize `POST /api/searches` (400, 413). Reads only (the 400/413 are rejected before any write).
2. Admin disabled: `GET /api/admin/stats` with any bearer is 404. Read-only.
3. Set `ADMIN_TOKEN` only: generate it without printing (`TOK=$(openssl rand -base64 32)`), upload with `printf '%s' "$TOK" | wrangler secret put ADMIN_TOKEN -c CFG` (or type it at wrangler's hidden prompt), pass `$TOK` to curl via a here-string header file (`curl -H @- <<<"Authorization: Bearer $TOK" ...`) so it is not in curl's argv (never echo, never `set -x`), then `unset TOK` at the end of the session; staging only, used nowhere else. Then: no header 401, wrong token 403, correct token `GET /api/admin/stats` 200 (or 503 until the hourly cron has opened the budget period; wait, do not write). Check `Cache-Control: no-store` and `Vary: Authorization`. The failed attempts write lockout counters keyed by an unsalted hash bucket (expected alert `ip_hash_salt_missing`).
4. Fail closed (WRITE-FREE if refused): `POST /api/admin/scraping {"enabled":true}` must be 400 `readiness_blocked` while `IP_HASH_SALT` is unset. **Do this before step 5.** Never send `enabled:true` after the salt exists. (M10 note: this step was NOT performed on the edge; both secrets were uploaded in one operation, so the refusal remains locally proven only.)
5. Set `IP_HASH_SALT` the same way (`SALT=$(openssl rand -base64 32); printf '%s' "$SALT" | wrangler secret put IP_HASH_SALT -c CFG; unset SALT`).
6. One search (READ-ONLY refusal expected): `POST /api/searches {"query":"protein bar"}` (`marketplace` is optional and the only accepted value is `"US"`; the earlier `"amazon.com"` was a defect: it would be 400 `unsupported_marketplace`). With `SCRAPING_ENABLED` `"false"` the create-path capacity gate refuses an uncached query BEFORE any write: expect `429 search_capacity_reached` with `error.capacity.reason` `scraping_disabled` once the budget period row exists (before the first hourly cron it is `period_boundary` with `resetsAt` null; both are 429 with no write), `Retry-After`, and NO job, NO queue message, no `searches` row (the gate runs before the per-client counter and H3). This proves the fail-closed path on the real edge. It also means **the queue consumers and DLQ cannot be exercised end to end in staging while the gate is closed** (there is no CLI to publish a message, and creating work requires an open gate); consumer retry/DLQ/`message.attempts` (U9) stay UNVERIFIED after M10 and need a separate, approved decision (for example a staging-only fake provider build), which is a code change and is NOT proposed here.
7. Kill-switch reachability (WRITE, idempotent): `POST /api/admin/scraping {"enabled":false}` returns `effective:false`.
8. Crons: wait for one `*/5` and one hourly firing; observe `sweep_five_minute`, `sweep_hourly`, `ops_snapshot` in `wrangler tail -c CFG` (a remote read stream). The daily `sweep_daily` shows `mode":"dry_run"` after 03:00 UTC. Observe CPU/duration and subrequest counts.

### C-6 Abort conditions (stop and tear down or investigate)

`git status` shows `worker/wrangler.jsonc` (or any tracked file) modified by a wrangler command; any production name or id in output; any variable or secret other than the expected; `SCRAPING_ENABLED` not `"false"`; any `sweep_daily` with `mode":"apply"`; any outbound provider request in logs; a plan upgrade or billing prompt; CPU or D1 limit errors (record, do not tune on the fly); a 5xx on public routes other than the documented 503-before-period; any unexpected queue message volume.

### C-7 Evidence capture (no secrets)

Record: status codes and selected response headers (`Cache-Control`, `Vary`, `X-Request-Id` presence), `wrangler deploy` binding table, `wrangler tail` event names and counters only, dashboard request/queue/D1 counters. Never record the token, salt, `Authorization` header, or full response bodies from admin routes. Scrub before committing any note.

### C-8 Teardown and recovery

```
wrangler delete --name valuescope-staging -c wrangler.staging.jsonc   # -c matters: without --name AND -c wrangler would target the config's Worker name
wrangler queues delete vs-search-staging -c wrangler.staging.jsonc
wrangler queues delete vs-nutrition-staging -c wrangler.staging.jsonc
wrangler queues delete vs-search-dlq-staging -c wrangler.staging.jsonc
wrangler queues delete vs-nutrition-dlq-staging -c wrangler.staging.jsonc
wrangler d1 delete valuescope-staging -c wrangler.staging.jsonc
```

Delete the Worker first (it holds the consumers), then queues, then D1. Remove `CFG` and rotate/discard the staging `ADMIN_TOKEN`/`IP_HASH_SALT`. Recovery of data is Time Travel only (before D1 deletion); redeploying the previous version covers code. Kill switches are as in `deployment-readiness.md` section 3.2.

## D. Charge surfaces and uncertainties

| Surface | What counts | Status |
|---|---|---|
| Workers requests/CPU | every request and cron invocation to staging, including public `workers.dev` traffic | Free-plan limits UNVERIFIED here; no price is stated |
| D1 | rows read/written, storage; migrations and the smoke write a small number of rows | Free-plan limits and Time Travel retention UNVERIFIED |
| Queues | send/receive/delete operations per message including retries and DLQ | Free-plan daily operation cap quoted in `deployment-readiness.md` (10,000/day) is UNVERIFIED here |
| Cron triggers | 3 for staging; account-wide cap of 5 on Free means production's 3 would not fit alongside (UNVERIFIED) | check dashboard before C-4 |
| Workers plan | any prompt to move to Paid is an abort (C-6) | owner decision (U19) |
| Bright Data | none: no key, no transport, gate closed | still verify dashboard balance unchanged |

Unknowns that staging itself may or may not resolve (observe, do not assume): whether Free allows the queue consumer concurrency and delays used (U9), whether `workers.dev` is auto-enabled, log retention (U15), and cron CPU on the real runtime.

## E. APPROVAL REQUEST

Approval is required **before the first** row below. Rows 1 to 4 create resources; every later row after row 1 depends on the earlier ones. "Charges" means the operation can create or alter billable usage or plan state; amounts are UNVERIFIED and not estimated here.

| # | Step | Operation | Target | Remote | Billing note | Rollback |
|---|---|---|---|---|---|---|
| 1 | C-1 | `wrangler login` (writes local OAuth credentials) + `wrangler whoami` | Cloudflare account | read (identity) | none | `wrangler logout` |
| 2 | C-2 | create D1 database | `valuescope-staging` | write (creates resource) | creates a billable-eligible resource; Free allowance UNVERIFIED | delete database (C-8) |
| 3 | C-2 | create 4 queues | `vs-*-staging` | write (creates resource) | creates queues; operations count against Queues allowance (UNVERIFIED) | delete queues (C-8) |
| 4 | C-3 | read restore bookmark | staging D1 | read | none | none |
| 5 | C-3 | apply migrations 0001, 0002 | staging D1 | write | rows written count toward D1 usage | forward-only: Time Travel restore or forward fix |
| 6 | C-4 | deploy Worker (build, then upload) | `valuescope-staging` | write (creates Worker, consumers, crons, possibly `workers.dev` URL) | Workers requests/CPU/queue/cron usage starts; cron trigger count rises | delete Worker (C-8) or redeploy previous version |
| 7 | C-5.3, C-5.5 | set two secrets | staging Worker | write | none expected | delete secret (re-set or delete Worker) |
| 8 | C-5.1-C-5.8 | smoke requests and one search; tail stream | staging URL / Worker | read plus the staging D1 writes listed in C-5.6, C-5.7 | request, queue and D1 operations | Time Travel restore or teardown |
| 9 | C-8 | teardown deletes | Worker, queues, D1 | write (destructive) | stops usage | none (data lost by design) |

**Creating or altering charges:** rows 2, 3, 6 (and indirectly 5, 8). The owner must also confirm: the account id, that the Free plan is in force and no payment-method change is made, and whether a public `workers.dev` hostname is acceptable. No row enables scraping, sets `PRUNE_APPLY`, uploads a provider key, or contacts a provider.

## F. What staging does NOT clear

Staging validates platform plumbing only. All of the following remain open and block G-LIVE-SCRAPE regardless of staging results:

- U22 monthly credit reset instant/timezone; U23 whether failed, empty or partial deliveries are charged; U25 per-input record cap and overage-versus-stop behaviour; U26 usage/remaining-credits endpoint.
- Funding and payment-method protection (U21, U27): no card or funded balance that could incur overage.
- Snapshot-download charges (U5/U6): if downloads are billed the ledger under-counts.
- U20 explicit empty-page signal; payload field shapes and API behaviour (U5, U6, U11, U12, U17), covered only by hand-authored fixtures.
- Partial/unready 200 (a 200 for a non-`ready` snapshot) is unverified; safety rests on the stage's poll-to-ready gate.
- U1/U10 CPU to parse whole snapshots and batched-statement counting under real load; U9 real queue semantics beyond what C-5 observes; real concurrency (CAS races are only exercised single-process locally).
- A live transport implementation does not exist; staging cannot exercise it.

**The 5,000 free Bright Data records are NOT a verified no-overage guarantee.** The ledger is a local guard and cannot enforce provider-side billing; staging does not change this.
