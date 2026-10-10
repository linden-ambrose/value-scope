# Agent efficiency log

One row per meaningful delegation. Token numbers are copied from the task result/notification when exposed; `n/e` = not exposed. Do not claim savings without these numbers. Review after ~10 rows and adjust the routing defaults in `docs/agent-workflow.md` §3.

| Date | Agent | Model | Category | Duration | Tokens | Tool uses | QA findings | Correction cycles | Outcome |
|---|---|---|---|---|---|---|---|---|---|
| 2026-10-09 | developer (old) | sonnet (inherit) | design docs, 1st set | 30.3 min (1,819 s) | 346k | 38 | 9 major | 2 | PASS |
| 2026-10-09 | developer (old) | sonnet (inherit) | budget/provider docs | 4 resumes, durations per notification 7.2 min / 3.7 / 2.2 / 1.9 | 712k-808k cumulative counter | 32 / 20 / 8 / 5 per resume | 1 major, 11 minor, then 6 | 3 | PASS (qualified) |
| 2026-10-09 | qa | sonnet (inherit) | doc review rounds | 1.5-8.3 min per round | 211k-624k cumulative counter | 14-34 per round | - | - | PASS (qualified) |
| 2026-10-09 | product-developer | haiku (override) | read-only code inspection (demo) | 2.4 s of work | n/e per agent (session-wide haiku total in the demo: 8 in / 1,332 out, $0.0024; may include internal Haiku use) | 3 | n/a | 0 | done |
| 2026-10-09 | nutrition-developer | sonnet (default) | read-only analysis (demo) | 6.7 s of work | n/e | 4 | n/a | 0 | done |
| 2026-10-09 | platform-developer | sonnet (override) | extend route_agent.py + 86 mocked tests | 240 s | 61.6k | 10 | - | 0 | done (194 passed) |
| 2026-10-09 | qa | sonnet (router-recommended, fallback mode) | router/security review | 155 s | 69.8k | 28 | 1 major, 5 minor | 1 | FAIL (narrow) |
| 2026-10-09 | platform-developer | sonnet (resumed, context reuse) | 7 fixes + 24 tests | 96 s | 77.5k cum. | 8 | - | 1 | done (218 passed) |
| 2026-10-09 | qa | sonnet (resumed) | re-verification | n/e | n/e | n/e | 4 minor | - | PASS |
| 2026-10-09 | platform-developer | haiku (router fallback rec., override) | 4 narrow router fixes + regression tests | 286 s | 113k | 44 | 1 major, 4 minor (QA) | 1 | PASS |
| 2026-10-09 | platform-developer | haiku (resumed) | single-owner parallel guard, qa_required | 59 s | 124k cum. | 6 | - | (cycle 1) | PASS |
| 2026-10-09 | qa | sonnet (resumed x2) | guard/regression review | 82 s + n/e | 145k cum. | 15 + n/e | 0 blocker/major final | - | PASS |
| 2026-10-10 | frontend-developer | haiku (router fallback rec. = overseer/haiku; specialist overridden: docs have no owner, frontend consumes the contracts) | 3 contract fixes, 4 docs | 71 s | 47.6k | 28 | - | 0 | done |
| 2026-10-10 | qa | sonnet (router) | contracts + efficiency review | 81 s | 44.0k | 27 | 1 major, 5 minor (docs) | 1 | FAIL (minor) -> fixed |
| 2026-10-10 | qa | haiku (narrow mechanical re-check) | 6 doc fixes | 50 s | 27.4k | 25 | 1 medium (cache-control rows) | 1 | FAIL -> fixed; final edit verified by grep only |

## Measured usage baseline (transcript-derived, Haiku 5.5, list-price estimates; low = all cache writes 5m, high = all 1h)
| Delegation | API msgs | Tool results (n / chars) | Input | Cache write | Cache read | Output | Est. cost | Duration |
|---|---|---|---|---|---|---|---|---|
| frontend-developer, read-only doc lookup (demo) | 21 | 12 / 77,251 | 44 | 124,584 | 427,806 | 5,244 | $0.0225-0.0318 | 44 s |
| qa, verify that report's citations (demo) | 27 | 20 / 54,082 | 54 | 156,944 | 506,698 | 1,962 | $0.0257-0.0374 | 55 s |
| frontend-developer, 3 contract fixes across 4 docs (after narrow brief + bounded-output rules) | 39 | 28 / 52,669 | 78 | 103,834 | 1,205,732 | 5,494 | $0.0278-0.0356 | 71 s |
| GLiDE routing call (live, smoke test) | 1 | - | 742 | - | - | 0 | ~$0.0001 | 0.7 s |

Findings: the first API message of a subagent is only ~7.3-7.8k tokens (system prompt, tools, CLAUDE.md, agent prompt, task); the context then grows to 37-48k tokens as tool results accumulate and is re-read on every message, so cost scales with (tool-result volume x number of messages), and cache-write tokens are the largest cost component. The three rows are different tasks, so they do NOT show a before/after saving; the contract row did more work (edits across four documents) at a similar cost and ~32% fewer tool-result characters than the first row, which is consistent with, but does not prove, the effect of the narrow brief. Hypothetical (same token counts priced at Sonnet 5.5 list prices, not a measured run): row 1 would cost about $0.41-0.59, i.e. roughly 18x the Haiku figure.

## Instruction-loading baseline and change (2026-10-10; Haiku 5.5; first-turn token counts from headless runs, repeatable)
What loads: only `CLAUDE.md` is auto-loaded project instruction (no user-level CLAUDE.md, rules, project skills or @imports exist). Agent bodies load when invoked; `docs/*` loads only when opened. The six agent descriptions sit in the Overseer's Agent listing. Subagents loaded `CLAUDE.md` until `omitClaudeMd: true` was added (marker text present before, absent after).
| Measurement (first turn, same prompt and model) | Before | After |
|---|---|---|
| Bare session, no project files (system prompt, tools, user skills) | 20,060 | unchanged |
| `CLAUDE.md` contribution (Overseer first turn) | 4,386 tokens (11,719 B, ~2.7 B/token) | 10,433 B (~3.9k est.) |
| Overseer first turn, repo | 25,390 | 24,747 (-643; CLAUDE.md trim + shorter agent descriptions) |
| frontend-developer first message | 8,815 | 4,913 (-3,902, -44%) |
| qa first message | 9,271 | 4,823 (-4,448, -48%) |
| agent definition sizes (bytes, 5 specialists + qa) | 16,376 | 20,172 (they now carry the safety/scope rules themselves; net per subagent invocation still lower) |
Hypothetical (not measured end to end): a subagent that sends N messages re-reads about 3.9-4.4k fewer context tokens on each; the cost effect depends on the model's cache-read price (Haiku $0.01/MTok, Sonnet $0.10, Opus $0.20 per MTok). No total-cost-per-task saving is claimed; a comparable before/after task has not been run. Expected additional returns from trimming further are small (remaining static context per subagent is ~4.9k tokens, of which the unavoidable system prompt and tools are most).

