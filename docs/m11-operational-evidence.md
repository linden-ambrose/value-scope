# M11 operational evidence (staging, Cloudflare Workers Free; observations dated 2026-10-13 UTC)

Account identifiers, credentials, tokens and salts are intentionally omitted. Vocabulary as in `docs/m10-staging-evidence.md`:
**observed (edge)**, **local**, **unverified**, **blocked**. Nothing in M11 wrote to staging: no deploy, no publish, no
migration, no secret or binding change, no teardown. Remote activity was read-only: version/deployment listing,
`d1 info` counters and two bounded `wrangler tail` windows.

## 1. Which cron runs what

| Schedule | Handler | Work | Local statement bound | Edge status |
|---|---|---|---|---|
| `*/5 * * * *` | `runFiveMinuteSweep` | stuck-job repair, re-sends, ledger orphan/terminal sweeps (read-mostly when idle) | 13 statements when idle (observed) | observed 4 times |
| `0 * * * *` | `runHourlySweep` + `ops_snapshot` | nutrition re-queue, ledger period/boundary work, one read-only snapshot (<= 4 statements) | 16 statements when idle as logged (this count most likely already includes the read-only snapshot) | observed once (M10) |
| `0 3 * * *` | `runDailySweep` | retention prune, DRY-RUN unless `PRUNE_APPLY` is exactly `"true"` | about 11 statements (local tests, <= 45) | **never observed** |

CPU time, wall time and D1 statement count are different quantities. Wall time (about 2.5 to 3.3 s per invocation) is
much larger than CPU time (4 to 11 ms); the likely cause is serial D1 round trips, which is an inference, not a measurement. The 10 ms Free-plan limit applies to CPU.
The statement count (13 to 16) is the only number the application controls directly.

## 2. Cron CPU samples (tail `cpuTime`, all `outcome: ok`, zero exceptions)

| Event time UTC | Cron | cpuTime ms | wallTime ms | Notes |
|---|---|---|---|---|
| 15:55:54 | `*/5` | 11 | 2601 | first `*/5` event captured (tail attached about 25 s earlier; whether it was a cold start is not known) |
| 16:01:19 | `*/5` | 6 | 2577 | M10 |
| 16:01:19 | hourly | 11 | 3274 | M10, same minute as the `*/5` event |
| 16:45:55 | `*/5` | 4 | 2539 | M11 |
| 16:50:54 | `*/5` | 4 | 2541 | M11 |

Interpretation, without over-claiming: five samples are not a distribution and the tail's `cpuTime` semantics versus the
platform's enforced limit are not verified. What the data does show is that `*/5` invocations read 4 to 6 ms once warm,
with the only two 11 ms samples being the first captured `*/5` event of that tail window and one hourly run. One possible
explanation is cold-start/bundle-evaluation cost, but this is a hypothesis, not a finding. **CPU compliance under 10 ms is NOT
demonstrated** for the hourly cron (one sample at 11 ms) and is **unobserved** for the daily cron. Status: UNVERIFIED.

Decision: no code change. Nothing in the samples points at a specific redundant query or allocation, the sweeps already
run under statement budgets, and tuning without profiling data would risk the safety/provenance guards for an unproven gain.

Next observation: a bounded read-only `wrangler tail` window covering one daily event (03:00 UTC, plus up to about 90 s of
observed scheduling lag) and one hourly event, for example 02:58 to 03:06 UTC (about 8 minutes, read-only). Method:
the same tail JSON capture as M10, recording `cpuTime`, `wallTime`, `outcome`, exceptions and the `sweep_daily` fields
(`mode` must be `dry_run`). If the hourly or daily CPU exceeds 10 ms with an `exceededCpu` outcome, the safe
non-destructive options are to split hourly work across the `*/5` ticks or to trim the snapshot; both need a reviewed
change and a redeploy.

## 3. Queue retry and DLQ evidence

### 3.1 Static topology (config, verified)
`vs-search-staging` (`max_retries` 80, DLQ `vs-search-dlq-staging`), `vs-nutrition-staging` (20, DLQ
`vs-nutrition-dlq-staging`); both DLQs have a consumer with `max_retries` 3 and no further DLQ. Worker producers
`SEARCH_QUEUE`, `NUTRITION_QUEUE`. The queue list on staging showed one producer and one consumer per primary queue and
one consumer per DLQ. Max deliveries in code: 81 (search) and 21 (nutrition).

### 3.2 Local drill (new, local only)
`worker/test/workers/app/queue-retry-drill.test.ts` (23 tests) drives the real `runQueueBatch`, consumers and a local
D1 through a redelivery loop that emulates the platform, with provider, nutrition providers and `fetch` as throw-traps.

Proves, locally: every delivery of a persistently failing message ends in exactly one retry (never an ack, never an
exception out of `queue()`); backoff series 5, 10, 20, 40, 80, 160, 300 s then capped at 300; unusable
`message.attempts` values (missing, 0, negative, NaN, float, string, Infinity, null) read as 1; a huge value does not
overflow; the DLQ hand-off fails the job once through the fenced `failJob`, holds (never releases) a reserved ledger
entry, leaves an already-settled capacity job untouched, and a replay is a zero-write ack; a newer claim between the DLQ
read and write leaves the job running; with scraping disabled there are zero provider calls and zero fetches and only
`UPDATE jobs`/`UPDATE searches` writes; poison and unknown-job messages ack once; total deliveries never exceed 81 plus
the DLQ deliveries; canary secrets in env and exception text never appear in logs or alerts (retry delays are the only retry data the fake queue records); the nutrition
path retries to 21, the DLQ resets the lookup to `retry_wait` (+24 h), never `failed` or `no_match`.

Does NOT prove: that the platform actually honours `max_retries`, delayed redelivery or `message.attempts` (U9), that
the DLQ body is the original body, or Free-plan retention. Observations from the drill: a closed gate settles a job as
`search_capacity_reached` in one delivery (no loop); a D1 failure on the job claim is classified transient (the tested path), so such an outage retries all 81
deliveries and never reaches the in-consumer exhaustion branch; the DLQ handler has no retry cap beyond the platform's
own `max_retries` of 3 on the DLQ consumer.

### 3.3 Edge drill (U9): not implemented, design only
A real-edge proof needs a message that fails on purpose, and there is no way to create work while the gate is closed or to
publish from the CLI. The smallest honest mechanism would add a default-off, bearer-protected admin route that sends one
synthetic message the consumer treats as always-failing. That adds a message shape or flag to the production consumer path
(a queue-message contract change), a redeploy, and queue publishes, and it must not weaken the kill switches or provider
denial. Estimated operations for ONE failing message at `max_retries` 80 on Free: about 81 deliveries (read plus retry
write each) plus a DLQ write and read, on the order of a few hundred queue operations, against a 10,000/day account
allowance that is shared; retention is 24 h. These are arithmetic estimates, UNVERIFIED. Not run, not proposed for
immediate approval: U9 stays **open**.

## 4. Free-tier usage and security

### D1 counters (dated snapshot via `wrangler d1 info`, about 16:41 UTC; not a billing statement)

| Counter (24 h window) | Value |
|---|---|
| read queries | 174 |
| write queries | 38 |
| rows read | 744 |
| rows written | 92 |
| database size | 164 kB |

The write counters did not change between the M10 snapshot and this one: the idle sweeps only read. Published Free
ceilings quoted in project notes (rows read 5,000,000/day, rows written 100,000/day) are ceilings, not current account
usage, and the account is shared. Worker request counts, queue operations and log volume were **not read** (no
dashboard access); no charge or billing state is asserted. No billing or upgrade prompt appeared in any command.

### Cron triggers
Three registered on this Worker. The Free-plan account cap of 5 is a quoted note, UNVERIFIED; the account's other cron
usage cannot be listed by wrangler.

### Security invariants (checked)
- Staging config has vars exactly `SCRAPING_ENABLED "false"`; no `PRUNE_APPLY`; staging names only; the version's binding
  list showed only the D1, the two queues and that variable. Secrets exist by name only (`ADMIN_TOKEN`, `IP_HASH_SALT`).
- No provider key was passed to any subprocess; none is bound or bundled (the web bundle test asserts this locally).
- Nothing in this milestone logs or stores a secret value; the admin token's temporary file was shredded in M10.

### Synthetic admin token lifetime
The staging `ADMIN_TOKEN` and `IP_HASH_SALT` stay valid until rotated or the Worker is deleted. PROPOSED, NOT EXECUTED:
rotate with `printf '%s' "$(openssl rand -base64 32)" | wrangler secret put ADMIN_TOKEN -c wrangler.staging.jsonc`
(creates a new Worker version; the old value stops working immediately), then discard the value. Teardown steps are
in `docs/staging-validation.md` section C-8. Neither was done.

## 5. Open items

| Item | Class | Next step |
|---|---|---|
| Hourly and daily cron CPU under 10 ms | edge, unverified | bounded tail 02:58 to 03:06 UTC |
| Daily `sweep_daily` dry-run on the edge | edge, unobserved | same window |
| U9: platform retries, `message.attempts`, DLQ delivery | edge, unverified | edge drill needs code, deploy, publishes: separate approval |
| ETag/304 on a real search; per-client limiter and `CF-Connecting-IP` trust; readiness refusal on the edge | edge, unverified | only after an open gate or a staging-only fake provider |
| Dashboard usage and charges | unverified | owner reads the dashboard |
| Bright Data blockers U22/U23/U25/U26, funding/no-overage protection, snapshot-download charging, U20, U1/U10, provider response shapes and partial 200, real D1/queue concurrency | blocked on provider evidence | untouched by staging; the advertised 5,000 free records are NOT a verified no-overage guarantee |
