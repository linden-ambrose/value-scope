# M12 edge evidence (status: U9 drill EXECUTED on staging 2026-10-13; daily cron still UNOBSERVED)

Date: 2026-10-13 (UTC). Account identifiers, the workers.dev subdomain, token values and raw tail output are omitted.
The U9 drill ran under the owner's explicit approval (steps 0 to 7, no teardown).

## Current deployment (read-only inspection, about 17:01 UTC)
`valuescope-staging` active version `65f7fcb5-3ae3-436f-8b48-dbd978be5316` (100%); handlers fetch, queue, scheduled;
bindings `DB`, `SEARCH_QUEUE`, `NUTRITION_QUEUE`, `SCRAPING_ENABLED "false"`. No change since M10.

## Matrix
| Assertion | Local | Edge | Status |
|---|---|---|---|
| U9: `message.attempts` increments, `retry({delaySeconds})` honoured, `max_retries`, DLQ routing/consumer | application drill (M11) and standalone drill rehearsal | **observed (edge)**: attempts 1, 2, 3, 4 on the primary queue, retry gaps about 2.4 s for a 2 s delay, then exactly one DLQ delivery with the original marker | **VERIFIED for the drill configuration** (`max_retries` 3, 2 s delay, 1 message); NOT verified at 80 retries or delays up to 300 s |
| Daily cron and `sweep_daily` dry-run | tests | none | **UNOBSERVED** (next window 02:58 to 03:06 UTC) |
| Cron CPU | n/a | `*/5` 11, 6, 4, 4 ms; hourly 11 ms (M10/M11 samples, all ok) | **UNVERIFIED** compliance; see `docs/m11-operational-evidence.md` |
| ETag/304 on a real search | tests | none | NOT TESTABLE with the gate closed |
| Limiter and `CF-Connecting-IP` trust | tests | header seen once | NOT TESTABLE with the gate closed |
| Readiness refusal on the edge | local smoke | none | NOT TESTABLE (salt set; no secret change, no `enabled:true`) |
| Dashboard usage and charges | n/a | not read | **UNVERIFIED**; owner dashboard review needed |

## Local results from M12
- `worker/u9-drill` rehearsal under `wrangler dev --local`: 12/12 checks; attempts observed [1,2,3,4], one `u9_dlq`
  event, retry gaps 2022, 2014 and 2013 ms, DLQ 18 ms after the fourth attempt; token never printed.
- `worker/test/unit/u9-drill-isolation.test.ts`: 8/8 (zero imports, no `fetch(`, no provider names, no D1/vars/assets/crons
  in the template, names disjoint from the main configs).
- Local emulation is not Cloudflare behaviour; it proves the drill logic only.

## Resource usage and limits
Free-plan ceilings quoted in project notes remain the guardrails (Workers 100,000 requests/day and 10 ms CPU; cron
triggers 5 per account; D1 5,000,000 rows read and 100,000 rows written per day; Queues 10,000 operations/day, 24 h
retention, 128 KB messages): published ceilings, not current account usage, and they should be rechecked against the
Cloudflare documentation before being quoted in published documents. No new D1 or queue usage was generated in M12.

## Unresolved
Everything marked UNVERIFIED, UNOBSERVED or NOT TESTABLE above; plus all Bright Data launch blockers (U22, U23, U25,
U26, funding/no-overage, snapshot-download charging, U20, U1/U10, provider shapes and partial/unready 200, real
D1/queue concurrency), none of which edge verification clears. The 5,000 free records are not a verified no-overage guarantee.

## U9 edge drill: executed 2026-10-13 (observed on the real staging edge)

Resources created for the drill only: Worker `valuescope-u9-drill-staging` (version `f36d1aba-de79-4b67-bf84-44dcec12e8cf`,
handlers fetch and queue, one binding `DRILL_QUEUE`), queues `vs-u9-drill-staging` (consumer, `max_retries` 3, DLQ
`vs-u9-drill-dlq-staging`) and `vs-u9-drill-dlq-staging` (consumer, `max_retries` 0), secret `DRILL_TOKEN` (name only).
No D1, no cron, no route, no variable, no provider secret; the main `valuescope-staging` Worker, D1, queues, crons and
secrets were not touched.

Sequence and bounds actually executed: probe without secret 404; secret uploaded from stdin; unauthenticated probe 401;
ONE `POST /drill/start` with marker `u9-m12-001` returned `{"sent":1}` (HTTP 200); one bounded 100 s `wrangler tail`.

| Time after POST (Worker `Date.now()` clock, relative to the POST) | Queue | Event | attempts | CPU / wall (ms) |
|---|---|---|---|---|
| +0.0 s | HTTP | POST accepted (cpu 2, wall 188) | n/a | 2 / 188 |
| +4.5 s | `vs-u9-drill-staging` | `u9_delivery` | 1 | 0 / 0 |
| +6.9 s | `vs-u9-drill-staging` | `u9_delivery` | 2 | 0 / 0 |
| +9.3 s | `vs-u9-drill-staging` | `u9_delivery` | 3 | 0 / 0 |
| +11.7 s | `vs-u9-drill-staging` | `u9_delivery` | 4 | 0 / 0 |
| +16.4 s | `vs-u9-drill-dlq-staging` | `u9_dlq` (acked) | 1 (the DLQ delivery's own count) | 0 / 0 |

- Gaps between primary deliveries, from the tail `eventTimestamp` deltas: 2402, 2384 and 2414 ms for a requested delay of
  2 s (about 0.4 s platform overhead); the DLQ delivery came 4743 ms after the fourth attempt. The in-Worker `Date.now()`
  values logged as `elapsedSinceStartMs` give 2377, 2384, 2414 and 4762 ms for the same intervals; the two clocks differ by
  tens of milliseconds, both are quoted, and neither changes any conclusion.
- Exactly 5 marker events observed in the 100 s tail (4 primary plus 1 DLQ); no further delivery was observed before the tail ended, roughly 70 to 80 s after the DLQ delivery (about 72 s on the Worker clock: the tail started about 12 s before the POST). Absence of events is shown only within the captured stream.
  The abort limit of 5 was not exceeded; one message was published.
- All queue invocations `outcome: ok`, no exceptions.

Result (PASS for what was exercised): `message.attempts` increments by one per redelivery starting at 1; `retry({delaySeconds})`
is honoured (at least the requested delay); `max_retries` 3 yields exactly 4 deliveries; the message is then delivered once
to the configured DLQ with its original body and the DLQ consumer is invoked.

Not proven: behaviour at the production settings (`max_retries` 80 and 20, backoff up to 300 s; these are the configured values and published ceilings, unverified here); the Free-plan queue
operation count (not readable from the CLI; the estimate of about 12 to 15 operations stays unverified); message retention
and DLQ retention windows; consumer concurrency. The main Worker's own queue consumers were NOT exercised. Wrangler
accepted `max_retries` 3 and 0 for the drill, and the main staging Worker was deployed in M10 with 80 and 20, so those values
are accepted by the account, which is configuration acceptance, not behavioural proof.

State after the drill (teardown NOT performed): the drill Worker, both queues and the secret still exist. The token value
was held only in a shell variable that was unset and was never written to a file in the repository, so the endpoint cannot be
called by anyone who does not already have it; teardown is still recommended and needs the owner's separate approval:
`wrangler delete --name valuescope-u9-drill-staging -c u9-drill/wrangler.drill.example.jsonc`, then
`wrangler queues delete vs-u9-drill-staging`, then `wrangler queues delete vs-u9-drill-dlq-staging`.

## Teardown record (owner-authorized, 2026-10-13, after the drill; the "teardown NOT performed" statement above is superseded)

Authorized scope: only `valuescope-u9-drill-staging`, `vs-u9-drill-staging` and `vs-u9-drill-dlq-staging`. Commands run from
`worker/` (as run by the operator session; account pinning and unset provider keys are stated by the operator, not
independently verifiable here), in this order:

1. `wrangler delete --name valuescope-u9-drill-staging -c u9-drill/wrangler.drill.example.jsonc`: **refused**, Cloudflare
   API error 10064 (a Worker that is a queue consumer cannot be deleted). Nothing changed; the owner then approved detaching
   the consumers first.
2. `wrangler queues consumer remove vs-u9-drill-staging valuescope-u9-drill-staging` and
   `wrangler queues consumer remove vs-u9-drill-dlq-staging valuescope-u9-drill-staging`: both removed (a consumer listing
   before showed exactly that one consumer on each queue; none after).
3. `wrangler delete --name valuescope-u9-drill-staging -c u9-drill/wrangler.drill.example.jsonc`: deleted.
4. `wrangler queues delete vs-u9-drill-staging`, then `wrangler queues delete vs-u9-drill-dlq-staging`: both deleted.
   `--force` was not used.

Verification (read-only listings after the last step): the drill Worker returns API error 10007 (does not exist); the queue
list shows only the four main queues; the main `valuescope-staging` D1 still exists (19 tables); the main Worker is still on
version `65f7fcb5-...` with the same bindings (`DB`, `SEARCH_QUEUE`, `NUTRITION_QUEUE`, `SCRAPING_ENABLED "false"`),
handlers fetch/queue/scheduled, secrets `ADMIN_TOKEN` and `IP_HASH_SALT` by name, and `/api/health` returns 200; the drill
hostname answers 404. The drill's `DRILL_TOKEN` secret was a binding of the deleted Worker and is no longer reachable
through it; global revocation of the value is not independently established. The operator session reports that the value was not
written to any file; this is not independently verifiable here. The teardown did not modify the local
`worker/u9-drill` source and tests, which remain uncommitted in the working tree.
