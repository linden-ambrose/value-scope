# M11 plan: operational hardening and staging evidence (baseline HEAD e2e1cd3; M10 committed, tree clean)

Scope: cron CPU evidence, local queue retry/DLQ drill, Free-tier and security assessment, documentation. Gates unchanged:
`SCRAPING_ENABLED` "false", `LIVE_TRANSPORT_WIRED` false, `PRUNE_APPLY` unset, no provider key anywhere, no production touch.
No remote write, deploy, publish, secret change or teardown is part of M11; none was performed.

| Task | Decision | Evidence |
|---|---|---|
| 1 cron CPU | No code change: measured steady-state CPU for `*/5` is 4 to 6 ms; the only 11 ms samples were the first captured `*/5` event of one tail window and one hourly run. Nothing in the data identifies a specific redundant query or allocation, so tuning would be speculation. | `docs/m11-operational-evidence.md` section 2 |
| 2 queue retry/DLQ | Added a local redelivery-loop drill (`worker/test/workers/app/queue-retry-drill.test.ts`). It proves the application side; platform retry/`message.attempts`/DLQ semantics (U9) stay edge-unverified. An edge drill needs production-path code (a drill message type or flag) and a deploy plus queue publishes, so it is deferred and requires its own approval (design in the evidence doc). | local drill; section 3 |
| 3 free tier / security | Read-only D1 counters recorded; no dashboard charge evidence exists; token lifetime and rotation documented, nothing rotated. | section 4 |
| 4 docs | `docs/m11-operational-evidence.md` (this milestone's evidence) and this plan. | |

## Pending approvals (none needed to close M11)
1. Edge U9 drill (needs code + deploy + queue publishes): see evidence doc section 3.3. Not requested.
2. Observation of the first daily cron (03:00 UTC): a bounded tail window 02:58 to 03:06 UTC; read-only.
3. Dashboard usage read by the owner.
