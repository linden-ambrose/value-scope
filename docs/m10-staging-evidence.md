# M10 staging evidence (Cloudflare Free account, staging only)

Date of observations: 2026-10-13 (UTC). Environment: the owner's Cloudflare Workers **Free** plan, staging resources only,
hostname `valuescope-staging.<account-subdomain>.workers.dev` (the account's existing workers.dev subdomain). No custom domain,
no production resources. Account identifiers, credentials, admin token and salt are intentionally omitted.

Status vocabulary: **observed (edge)** = seen against the real staging Worker; **local** = proven only by local tests or
`wrangler dev --local`; **unverified** = not observed; **blocked** = needs provider or billing evidence.

## 1. Resources (names only)

| Kind | Name | State at closeout |
|---|---|---|
| Worker | `valuescope-staging` | deployed; handlers fetch, queue, scheduled; bindings `DB`, `SEARCH_QUEUE`, `NUTRITION_QUEUE`, var `SCRAPING_ENABLED = "false"` |
| D1 | `valuescope-staging` | migrations `0001_init.sql` and `0002_job_failure_provider_disabled.sql` applied |
| Queues | `vs-search-staging`, `vs-nutrition-staging` | each with one producer (the Worker) and one consumer |
| Dead-letter queues | `vs-search-dlq-staging`, `vs-nutrition-dlq-staging` | each with one consumer, no producer |
| Crons | `*/5 * * * *`, `0 * * * *`, `0 3 * * *` | registered; the first two observed firing, the daily NOT observed |
| Secrets | `ADMIN_TOKEN`, `IP_HASH_SALT` | names listed; both synthetic, generated for staging only, values never recorded |

No provider key (Bright Data, USDA, Fastino or other) was uploaded or passed to any wrangler subprocess.

## 2. What was done (phases)

| Phase | Operation | Outcome |
|---|---|---|
| A | `wrangler login`, `whoami` | identity confirmed (one account); a first login with the wrong account was logged out and revoked, then redone |
| B | create 1 D1 database and 4 queues | created with the approved syntax; resource listings checked before each write |
| C | read a restore bookmark, apply 0001 then 0002 with `--remote` and the staging config | both applied; schema verified read-only (18 application tables plus `d1_migrations`; `jobs` has the `provider_disabled` CHECK; runtime flags `scraping_enabled=0`, `external_trip=0`) |
| D | one deploy of the staging Worker with assets and three crons (run by the owner because the tool permission layer denied `wrangler deploy` to the assistant) | version `04e86132-...`; bindings verified with `wrangler versions view` |
| E | two synthetic secrets via stdin | uploaded; creates a new Worker version; gates unchanged |
| F | bounded smoke over HTTPS plus two bounded `wrangler tail` windows | see section 3 |

The restore bookmark taken before the migrations was `00000001-00000000-00005103-33c799c2ed540cda7007d72e95ac46f9`.
It is a time-limited recovery reference (Free Time Travel window, UNVERIFIED here), not a durable backup. Rollback of
migrations is forward-only; recovery would be a Time Travel restore or a forward fix, neither of which was needed.

## 3. Observed results

### Edge smoke (HTTP, observed on the edge)

| Check | Result |
|---|---|
| `GET /` | 200 `text/html`, `cache-control: public, max-age=0, must-revalidate` (served by assets) |
| `GET /search/abc` | 200 HTML (SPA fallback) |
| `GET /api/health` | 200 JSON, `x-request-id`, `cache-control: no-store`, `x-content-type-options: nosniff` |
| `GET /api/unknown` | 404 JSON error envelope (Worker-first precedence for `/api/*`) |
| `POST /api/searches` with an invalid body | 400 `invalid_request` |
| `POST /api/searches` with a 3 KB body | 413 `payload_too_large` |
| `GET /api/admin/stats` before any secret | 404, `no-store`, `Vary: Authorization` |
| same, no `Authorization` / wrong bearer / correct bearer | 401 / 403 / 503 first (period row not yet open) then 200 after the hourly cron opened the budget period; all `no-store` + `Vary: Authorization` |
| `POST /api/admin/scraping {"enabled":false}` | 200, `enabled:false`, `changed:false`, `effective:false`, `blockedBy` lists the closed gates |
| `POST /api/searches` valid body, gate closed | 429 `search_capacity_reached`, `Retry-After: 60`, `reason` `scraping_disabled` once the period row existed; no job created |
| `GET /api/recent-queries` | 200 `{"queries":[]}`, `no-store` |
| `GET /api/searches/<unknown id>` | 404, `no-store` |

### Cron observations (`wrangler tail`, bounded; exact figures from the tail JSON)

| Event time (UTC, tail `eventTimestamp`) | Cron | outcome | cpuTime (ms) | wallTime (ms) | exceptions | D1 statements (log) |
|---|---|---|---|---|---|---|
| 15:55:54 | `*/5 * * * *` | ok | 11 | 2601 | 0 | 13 |
| 16:01:19 | `*/5 * * * *` | ok | 6 | 2577 | 0 | 13 |
| 16:01:19 | `0 * * * *` | ok | 11 | 3274 | 0 | 16 (`sweep_hourly`) plus `ops_snapshot` |

- The `ops_snapshot` event showed `periodOpen: true`, no non-terminal searches, nothing reserved or held, and the
  scraping and trip flags `false`.
- One HTTP request seen in the same window: `GET /api/health`, cpuTime 2 ms.
- A first 7-minute tail window (15:48:11 to 15:55:11) captured **zero events**, so it provided no CPU data.
- **Cron CPU is not proven compliant.** The Free plan documents 10 ms CPU per invocation. Two of the three
  measured invocations reported 11 ms with `outcome: ok` and no exception. This may mean the tail's `cpuTime`
  includes accounting the limit does not, or that the limit is not enforced per cron at this size; nothing here proves
  either. Three samples are not a distribution. Treat it as a risk to watch, not a pass or a fail.
- The daily cron (03:00 UTC) and its `sweep_daily` dry-run event were **not observed**.
- The cron firing times in the tail were later than the minute boundary by tens of seconds; the cause is not verified.

### D1 counters (one dated snapshot, not a billing assurance)

Read through `wrangler d1 info` shortly after the smoke (about 16:05 UTC on 2026-10-13): 68 read queries, 38 write
queries, 584 rows read, 92 rows written, 164 kB database size, 19 tables. These are 24-hour counters at that moment.
They are an observation only: they are not current, are not a charge calculation, and say nothing about shared
account usage.

## 4. Evidence matrix

| Assertion | Local | Edge (staging) | Notes |
|---|---|---|---|
| Asset serving, SPA fallback, `/api/*` Worker-first | yes (workerd smoke 17/17) | observed | production not tested |
| Error envelopes 404/400/413, security and cache headers on API | yes | observed | |
| Admin 404 / 401 / 403 / 200, no-store, Vary | yes | observed | uses a synthetic staging token |
| Enabling scraping refused without `IP_HASH_SALT` | yes | **unverified** | both secrets were uploaded together; `enabled:true` was never sent |
| Create-path capacity gate closed (429, no write) | yes | 429 observed; "no write" inferred from the design and local tests, not independently checked against D1 | |
| ETag / 304 on a real search | yes | **unverified** | no search can exist while the gate is closed |
| `CF-Connecting-IP` trust, per-client limiter | partial | header **observed present** on one edge request (the `/api/health` event in the tail); trust and the per-client limiter are **unverified** | the only create call was refused before the limiter |
| Queue consumers, retries, DLQ hand-off, `message.attempts` (U9) | simulated | **unverified** | no message can be created with the gate closed; nothing was published |
| `*/5` and hourly crons run to completion | yes | observed (3 invocations) | CPU concern above |
| Daily cron and `sweep_daily` dry-run | yes | **unverified** | |
| Free-plan CPU compliance | n/a | **unverified** | see section 3 |
| Dashboard usage and charges | n/a | **unverified** | not read; no price or allowance is asserted |
| Provider behaviour, billing, no-overage | no | blocked | section 6 |

## 5. Safety state at closeout

- `SCRAPING_ENABLED` is `"false"` in the staging config and the deployed version; `LIVE_TRANSPORT_WIRED` is false in code.
- `PRUNE_APPLY` is absent from the staging config, and the bindings listing of the deployed version `04e86132-...` showed only `SCRAPING_ENABLED` as a variable (the later secret-upload version was not re-listed; secrets are names only). The daily cron can therefore only dry-run.
- `worker/wrangler.staging.jsonc` is gitignored and points only at the staging D1 and staging queue names; production
  `worker/wrangler.jsonc`, migrations and source were not modified by any wrangler command.
- The runtime flag `scraping_enabled` is 0. The deployed Worker cannot reach a provider: no live transport exists.
- The synthetic admin token was kept only in a temporary file that was shredded; it is still valid on staging and must
  be rotated or discarded at teardown.

## 6. Charge surfaces and launch blockers

Charge surfaces (all allowances UNVERIFIED here; no billing or upgrade prompt was observed in the commands run, but the
dashboard usage and charges were not read, so no billing state is asserted): Workers requests and CPU, D1 rows read and written, Queues operations (including retries and DLQ writes),
cron triggers (the Free-plan cap of 5 per account is quoted from the owner's platform notes, UNVERIFIED here; three are used here), and any plan upgrade prompt (none appeared).

Unresolved **live-launch blockers** (staging clears none of them): U22 reset timezone; U23 empty/failure billing; U25 reliable
caps; U26 reliable usage tracking; funding/payment-method protection; snapshot-download charges; provider field and
response shapes; partial or unready HTTP 200 behaviour; U20 empty-page evidence; U1/U10 limits under real load; U9 queue
retry semantics; real D1/queue concurrency. The advertised 5,000 free Bright Data delivered records are **not** a
verified no-overage guarantee.

## 7. Retain versus teardown

| Option | Effect | Cost and risk |
|---|---|---|
| Retain staging | keeps the Worker, crons and D1 running | cron invocations every 5 minutes and hourly consume request, CPU and D1 allowances continuously; the cron CPU observation is a watch item; the synthetic token stays valid |
| Teardown | delete Worker, then queues, then D1, using the commands in `docs/staging-validation.md` section C-8 | destroys staging data; needs a separate approval; discard the staging secrets and run `wrangler logout` |

Retaining is the current state at the owner's instruction. If cron failures or unexpected usage appear, the safe
non-destructive action is to disable by removing the schedule through a reviewed redeploy, not to delete resources.

## 8. M11 acceptance criteria (proposal, not started)

M11 must not enable scraping. Candidate scope: (1) re-observe at least 24 hours of cron events including the daily
`sweep_daily` dry-run and the CPU distribution; (2) decide with evidence whether the sweeps need fewer statements or
the hourly work needs splitting; (3) obtain real queue behaviour (U9) only through an approved staging-only fake-provider
build or equivalent, since the closed gate creates no work; (4) verify conditional ETags on a real search the same way;
(5) verify the readiness refusal on the edge with a fresh staging Worker whose salt is set second; (6) read the dashboard
usage and record it with a time stamp; (7) keep every live-provider blocker in section 6 open until evidence and an
explicit user authorization exist.
