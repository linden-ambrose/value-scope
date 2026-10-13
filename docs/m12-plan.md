# M12 plan: Cloudflare edge verification (baseline HEAD 59a5aa7; M11 committed, tree clean)

Gates unchanged: `SCRAPING_ENABLED` "false", `LIVE_TRANSPORT_WIRED` false, `PRUNE_APPLY` absent, no provider key anywhere,
no production touch. No remote write was performed while preparing this plan (read-only listings only).

## 1. Risk and evidence map

| Gap | Local proof | Edge proof today | Safest way to obtain | Status |
|---|---|---|---|---|
| U9: platform `max_retries`, `message.attempts`, delayed redelivery, DLQ routing and consumer invocation | M11 redelivery drill (application side); `u9-drill` local rehearsal (workerd emulation) | none | separate throw-away drill Worker with its own queue + DLQ, one message (section 2) | needs the consolidated approval below |
| Daily cron (03:00 UTC) and CPU | statement bounds, dry-run tests | `*/5` x4, hourly x1; daily never seen | read-only bounded tail 02:58 to 03:06 UTC | UNOBSERVED (outside the window when prepared, 17:00 UTC) |
| ETag/304 on a real search | tests | none | needs an existing search; the closed gate creates none | NOT TESTABLE without opening the gate |
| Per-client limiter and `CF-Connecting-IP` trust | tests | header seen once | the limiter runs after the closed gate | NOT TESTABLE the same way |
| Readiness refusal on the edge | local smoke | none | `IP_HASH_SALT` is set; proving it needs a secret change or `enabled:true` | NOT TESTABLE (not sent, not changed) |

HTTP items are marked NOT TESTABLE rather than forced: manufacturing them would mean opening the scraping gate, changing
secrets or sending `enabled:true`, all forbidden. Existing edge HTTP evidence stays in `docs/m10-staging-evidence.md`.

## 2. U9 drill design (built and rehearsed locally; NOT deployed)

Artifacts: `worker/u9-drill/src/index.ts`, `worker/u9-drill/wrangler.drill.example.jsonc`,
`worker/u9-drill/scripts/rehearse-local.mjs`, `worker/test/unit/u9-drill-isolation.test.ts`.

- A **separate Worker** `valuescope-u9-drill-staging` with zero imports, no D1, no assets, no crons, no routes, no vars,
  no application or provider code, one queue producer binding and one optional secret `DRILL_TOKEN`.
  It shares nothing with `valuescope-staging` and cannot read its queues, database or secrets.
- Own queues: `vs-u9-drill-staging` (consumer `max_retries` 3, `dead_letter_queue` `vs-u9-drill-dlq-staging`) and
  `vs-u9-drill-dlq-staging` (consumer `max_retries` 0, acks).
- `POST /drill/start` with the drill token as a bearer credential sends exactly one message. Unset token = 404 for
  everything (fail closed). The consumer always calls `message.retry({delaySeconds: 2})` on the primary queue, logs one
  JSON line per delivery (`attempts`, `id`, `marker`, timings), acks on the DLQ, never sends, never throws.
- Local rehearsal (`wrangler dev --local`): attempts [1,2,3,4], one DLQ event, retry gaps 2022/2014/2013 ms, 12/12 checks.
  That is emulation, not Cloudflare behaviour.

Honest limits: no server-side cap exists (a stateless Worker cannot keep one without a Durable Object or KV, which would
break isolation). Anyone holding the token can send N messages, each costing 4 primary deliveries plus 1 DLQ delivery.
Mitigations: a random 256-bit token generated for this run, a single explicit marker, one request, and teardown
immediately afterwards.

## 3. CONSOLIDATED APPROVAL REQUEST (not yet granted; nothing below has been executed)

Target: the owner's Free account (pinned by `CLOUDFLARE_ACCOUNT_ID`), staging only, run from `worker/` with provider keys
unset. `wrangler deploy` is denied to the assistant by the tool permission layer, so the deploy step is a manual command.
`CFG` = `u9-drill/wrangler.drill.example.jsonc` (a template with no placeholders).

| # | Command | Remote | New resource | Bounds and notes |
|---|---|---|---|---|
| 0 | `wrangler queues list` | read | none | confirm neither drill queue name exists (abort on collision) |
| 1 | `wrangler queues create vs-u9-drill-dlq-staging` then `wrangler queues create vs-u9-drill-staging` | write | 2 queues | DLQ first; both empty, no cost until used |
| 2 | `wrangler deploy -c u9-drill/wrangler.drill.example.jsonc` (manual) | write | 1 Worker | no secret yet: every route answers 404; a `workers.dev` URL appears; answer NO to any prompt to create or change a subdomain or plan |
| 3 | `TOK=$(openssl rand -base64 32); printf '%s' "$TOK" \| wrangler secret put DRILL_TOKEN -c u9-drill/wrangler.drill.example.jsonc` | write | none | value only in the shell variable, never echoed |
| 4 | bounded `timeout 120 wrangler tail valuescope-u9-drill-staging -c CFG --format json` in the background | read | none | one window, no repeated polling |
| 5 | ONE `curl -X POST https://valuescope-u9-drill-staging.<subdomain>.workers.dev/drill/start -d '{"marker":"u9-m12-001"}'` with the bearer from `$TOK` (here-string header) | write (1 message) | none | exactly one request, explicit marker |
| 6 | read the tail output, then `unset TOK` | read | none | record attempts, timings, DLQ event |
| 7 | `wrangler deployments list --name valuescope-u9-drill-staging -c CFG` | read | none | confirm version and no extra bindings |

Maximum activity: 1 message, 4 primary deliveries (initial plus 3 retries) and 1 DLQ delivery, 5 consumer invocations
and a few HTTP requests (one drill POST plus the 404/401 probes, if any). Estimated queue operations about 12 to 15 (writes, reads, deletes, retry re-enqueues),
which is about 0.15% of the 10,000/day Free allowance that the whole account shares: arithmetic, UNVERIFIED.
Retention: Free queue messages live 24 h; the DLQ message disappears by itself. No D1 rows. No cron added (3 of the
account cap of 5, quoted and UNVERIFIED, already used by `valuescope-staging`).

Rollback / cleanup (SEPARATE approval, recommended immediately after step 6): `wrangler delete --name
valuescope-u9-drill-staging -c CFG`, then `wrangler queues delete vs-u9-drill-staging`, then
`wrangler queues delete vs-u9-drill-dlq-staging`. Until teardown, the only exposure is a token-protected endpoint that can
enqueue drill messages into a queue nothing else reads.

STOP conditions: any billing, upgrade or subdomain-creation prompt; name collision at step 0; a non-zero exit; more than
5 `u9_delivery` events for the marker; a response that is not exactly one `sent:1`; any exception in the tail; any tracked
file modified.

What it would prove if run: whether the platform increments `message.attempts` per redelivery, honours
`retry({delaySeconds})`, stops at `max_retries` and routes to the DLQ with the original body, and whether the DLQ consumer
is invoked. What it would NOT prove: behaviour at 80 retries, the main Worker's consumers, concurrency, or any provider
behaviour.

## 4. Daily cron check (read-only, no approval needed)
Window 02:58 to 03:06 UTC: `timeout 480 wrangler tail valuescope-staging -c wrangler.staging.jsonc --format json`
(provider keys unset, account pinned), parse `cpuTime`, `wallTime`, `outcome`, exceptions and the `sweep_daily` fields
(`mode` must be `dry_run`). Record exactly what appears; if the event is missing, say so.

## 5. Not part of M12
Bright Data launch blockers (U22, U23, U25, U26, funding/no-overage protection, snapshot-download charging, U20,
U1/U10, provider payload shapes, partial/unready 200, real D1/queue concurrency) are untouched by any of this; the
advertised 5,000 free records are NOT a verified no-overage guarantee.

## 6. Execution record (2026-10-13)
Approved by the owner (steps 0 to 7, no teardown) and executed: steps 0 and 1 by the assistant, step 2 (deploy) manually by
the owner because the permission layer denies `wrangler deploy` to the assistant, steps 3 to 7 by the assistant.
Result and numbers: `docs/m12-edge-evidence.md`. One message, five deliveries, no abort condition hit. Teardown not performed.
