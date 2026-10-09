# Agent efficiency log

One row per meaningful delegation. Token numbers are copied from the task result/notification when exposed; `n/e` = not exposed. Do not claim savings without these numbers. Review after ~10 rows and adjust the routing defaults in `docs/agent-workflow.md` §3.

| Date | Agent | Model | Category | Duration | Tokens | Tool uses | QA findings | Correction cycles | Outcome |
|---|---|---|---|---|---|---|---|---|---|
| 2026-10-09 | developer (old) | sonnet (inherit) | design docs, 1st set | 30.3 min (1,819 s) | 346k | 38 | 9 major | 2 | PASS |
| 2026-10-09 | developer (old) | sonnet (inherit) | budget/provider docs | 4 resumes, durations per notification 7.2 min / 3.7 / 2.2 / 1.9 | 712k-808k cumulative counter | 32 / 20 / 8 / 5 per resume | 1 major, 11 minor, then 6 | 3 | PASS (qualified) |
| 2026-10-09 | qa | sonnet (inherit) | doc review rounds | 1.5-8.3 min per round | 211k-624k cumulative counter | 14-34 per round | - | - | PASS (qualified) |
| 2026-10-09 | product-developer | haiku (override) | read-only code inspection (demo) | 2.4 s of work | n/e per agent (session-wide haiku total in the demo: 8 in / 1,332 out, $0.0024; may include internal Haiku use) | 3 | n/a | 0 | done |
| 2026-10-09 | nutrition-developer | sonnet (default) | read-only analysis (demo) | 6.7 s of work | n/e | 4 | n/a | 0 | done |
