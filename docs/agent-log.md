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

## M0 (Cloudflare foundation) delegations, 2026-10-10. Routing source for all: offline fallback table (no live Fastino call); overrides noted.
Costs are LIST-PRICE ESTIMATES from the agents' own transcripts (low = cache writes at the 5-minute rate, high = 1-hour rate); in-session subagents expose no invoice. Output-token counts in transcripts can undercount streamed output, so treat the cost range as cache-dominated. "Harness tokens" = the figure in the task notification (cumulative across resumes). Wall time overlaps for parallel agents.
| Agent (role) | Model actually used | Work | API msgs | Tool results (n / chars) | Cache write | Cache read | Est. cost | Harness tokens | Tool calls | Active time |
|---|---|---|---|---|---|---|---|---|---|---|
| platform-developer (scaffold, install verify, spike, test projects) | haiku-5-5 | stage 1, 1.5 (router: haiku) | 85 | 49 / 47,060 | 237,369 | 3,607,646 | $0.066-0.084 | 79k | 49 | 6.3 min |
| platform-developer (contracts) | sonnet-5-5 | stage 2a + 1 fix round (router: overseer/sonnet; specialist overridden to platform) | 41 | 23 / 81,568 | 333,704 | 1,663,928 | $1.01-1.51 | 86k | 23 | 4.5 min |
| data-developer (D1 migration + tests) | sonnet-5-5 | stage 2b + drift test + 2 fix rounds (router: sonnet) | 43 | 25 / 69,112 | 398,047 | 1,834,822 | $1.18-1.78 | 82k | 25 | 5.3 min |
| product-developer (identity/URL/GTIN/sha256) | sonnet-5-5 | stage 3b + 1 fix round (router said platform; overridden to product) | 25 | 15 / 21,843 | 161,242 | 515,640 | $0.46-0.70 | 47k | 15 | 3.0 min |
| nutrition-developer (parser/units/packaging/protein) | sonnet-5-5 | stage 3a + 2 fix rounds (router said opus; overridden to sonnet, spec-driven) | 57 | 37 / 80,100 | 464,453 | 3,980,701 | $1.70-2.40 | 134k | 39 | 10.4 min |
| qa review A (scaffold/toolchain/D1) | sonnet-5-5 | risk high; router: sonnet | 71 | 50 / 171,096 | 389,413 | 3,014,789 | $1.31-1.90 | 102k | 50 | 2.8 min |
| qa review B (contracts/nutrition/product) | opus-5-5 | risk high; router: opus (qa_consider_opus) | 154 | 98 / 241,981 | 336,488 | 13,549,358 | $4.61-5.62 | 165k | 98 | 8.9 min |
Totals (estimate): about $10.3-14.0 list price, of which QA about $5.9-7.5 (Opus review B alone about 40%). Outcomes: QA-A PASS (scaffold/toolchain/D1, 1 correction round: nutrition queue max_retries, test hardening); QA-B FAIL then PASS after 2 correction rounds (1 high defect found only by the Opus review: an ambiguous pack count silently treated as C=1; plus parser prefix/fraction defects, a URL key split, test gaps). Stage 1 install: npm 10.9.9 crashed on vitest@4.1.11; resolved with npm 11.21.0 via npx, no flags, 5 approved packages unchanged.
No comparable baseline exists for M0, so these numbers show where the cost went, not that the agent system saved anything. Observations: the 154-message Opus review dominated cost (cache reads 13.5M tokens); the high-severity defect it found justified a stronger model, but splitting the review into narrower scopes or reviewing deltas earlier would reduce message count.


## M1 (runtime validation, public contracts) delegations, 2026-10-10. Routing: offline fallback / cached (no live Fastino call).
Scope decision: the user chose Option B. M1 here = validators + public contracts only; repositories H1-H16 and ledger L1-L14 stay in plan M3 (after M2 pure domain). Model sizes below are as dispatched (Sonnet developers; Sonnet QA per risk floor high). Token figures are only the harness notification numbers of the final resume of each agent (not cumulative, not an invoice); no list-price cost estimate was computed for M1 and no comparison with M0 is claimed (different scope, different splits).
| Agent | Model | Work | Notes |
|---|---|---|---|
| product/platform developers | sonnet | query normalisation; queue + page-evidence validators; public API validators, body reader, ApiError builders, typed fixtures | API agent last-resume harness tokens 95.7k |
| qa-1 (query/URL) | sonnet | PASS, clean | 1 cycle |
| qa-2 (queue/pages validators) | sonnet | PASS after correction cycle 1 | last resume 45.0k |
| qa-3 (API validators/errors/fixtures + seam review) | sonnet | PASS after correction cycles 1 and 2 (Retry-After resetsAt requires nowMs) | last resume 46.9k |
Correction cycles: 2 at most on any component (no issue repeated three times). Accepted residual LOW items: rate_limited retryAfterSeconds is not clamped to 35 days; no test runs buildApiError output against error fixtures or request-body fixtures through validators.
Final checks: typecheck exit 0; npm test 28 files, 1076 passed, 1 skipped; build exit 0; uv run pytest 1608 passed, 2 xfailed (run before the last errors.ts edit; Python code untouched). QA records for qa-1/2/3 re-checked: fresh.

## M2 (pure domain modules) delegations, 2026-10-10. Routing: offline fallback (`fallback:no_key`; the key was deliberately removed from the router subprocess because live GLiDE use beyond the single approved smoke test was not authorised). No live Fastino call during M2.
Scope: the approved plan's M2 (docs/implementation-plan.md) is larger than the prompt's four areas: also matching (SequenceMatcher port) and ranking gating/materialisation; both done. Measured values are harness notification tokens of the LAST resume of each agent (not cumulative, not cost); no per-message transcript analysis or list-price estimate was computed for M2, so no cost comparison with M0 or M1 is claimed.
| Agent | Model | Work | Cycles | Harness tokens (last resume) |
|---|---|---|---|---|
| product-developer | sonnet | pagination.ts + tests | 0 | 41k |
| platform-developer | sonnet | freshness.ts, search-status.ts + tests (path override of the ownership matrix, by Overseer) | 0 (+2 Overseer edits) | 48k |
| data-developer | sonnet | budget.ts + tests | 2 | 87k |
| nutrition-developer | sonnet | matching.ts (+golden), ranking.ts + tests | matching 1, ranking 1 | 49k / 117k |
| qa pagination | sonnet; haiku re-check of a docstring fix | PASS | 1 | 27k / 11k |
| qa freshness | sonnet | PASS | 0 (re-covered by the ranking review) | 37k |
| qa matching | sonnet | qualified PASS then PASS after fix | 1 | 52k / 65k |
| qa budget | opus (hazard paid_api_charges => critical floor) | qualified PASS, FAIL (narrow), PASS | 2 | 66k / 91k / 111k |
| qa ranking | opus | qualified PASS then PASS after fixes (also re-reviewed freshness edits) | 1 | 99k / 110k |
| qa seam review | sonnet | PASS | 0 | 56k |
Correction cycles never exceeded 2 for one issue class (budget fail-open validation: cycles 1 and 2). Residuals are recorded in the M2 completion report.

### M2 closeout pass (same day). Routing: fallback (`fallback:no_key`; key deliberately withheld from the router; GLiDE not contacted).
Harness tokens of the last resume of each agent (not cumulative, not cost; no list-price estimate, no M0/M1 comparison claimed).
| Agent | Model | Work | Cycles | Tokens |
|---|---|---|---|---|
| product-developer | sonnet | page-hint string parity, R7/R8 comments | 0 | 26k |
| nutrition-developer | sonnet | number-parity goldens (new files); matching size-ambiguity cap + xN/dozen | 1 (reason text) | 62k / 61k |
| platform-developer | sonnet | public-leakage test (new); toPublicResult allowlist rewrite | 0 | 34k / 62k |
| data-developer | sonnet | validateBudgetConfig, publicResetsAt, 2 rounds of QA lows | 1 | 99k / 105k |
| qa budget | opus | qualified PASS, then PASS | 1 | 45k / 56k |
| qa freshness+leakage, pagination+matching, number parity, seam | sonnet | PASS (parity: qualified, values hand-verified because the QA guard blocks Python execution) | 0 | 28k / 51k / 77k / 38k |
Real defect found by the new leakage test: toPublicResult passed extra input properties through (5 places); fixed. Plan section 3.1 gap found: numeric-string page hints; fixed.

## M3 (D1 repositories H1-H16, ledger L1-L14, drift classification) delegations, 2026-10-10. Routing: NO router call (FASTINO_API_KEY present; recurring live use not authorised, key not unset): assignments by Overseer judgement, QA models by the CLAUDE.md floors (critical hazard paid_api_charges => Opus). Not router-enforced.
Harness tokens of each agent's LAST resume (not cumulative, not cost); no list-price estimate computed; no cross-milestone comparison claimed.
| Agent | Model | Work | Correction cycles | Last-resume tokens |
|---|---|---|---|---|
| data-developer | sonnet | ledger.ts L1-L14 (+drift wiring, L12b, fixes) | 3 | 204k |
| data-developer | sonnet | drift.ts classifier | 0 (+ratio rule by ledger agent) | 33k |
| data-developer | sonnet | search.ts H1-H5 | 1 | 59k |
| product-developer | sonnet | ingest.ts H8/H9/H16 (+embedded panel upsert) | 3 | 174k |
| nutrition-developer | sonnet | nutrition.ts H10-H14 | 2 | 144k |
| platform-developer | sonnet | jobs.ts H6/H7/H15 | 4 | 114k |
| qa ledger+drift | opus | FAIL, qualified PASS, PASS | 3 | 131k / 174k / 191k |
| qa jobs | opus | FAIL, FAIL, PASS, PASS, PASS | 4 | 78k / 103k / 124k / 137k / 147k |
| qa search+ingest | sonnet | PASS/conditional FAIL, PASS, PASS | 2 | 102k / 129k / 137k |
| qa nutrition | sonnet | FAIL (high), PASS, PASS | 2 | 49k / 69k / 86k |
| qa seam | sonnet | PASS with 4 findings (D1 spend-relevant) | 1 | 108k |
Real defects found by QA that tests had not: verified from listing_embedded (nutrition), multi-reason trip threw (ledger), no lease fencing / double trigger (jobs), release after provider ref (jobs), under-reservation via unbound request (jobs seam), L12b doc hole, stale materialisation overwrite. Same-issue cycles never exceeded 3.

### M3 closeout pass (same day). Routing: LIVE GLiDE batch (source `glide`, user's standing authorisation for task boundaries only) for the four closeout tasks; recommended Opus for ledger/drift, Sonnet for the rest; applied as recommended. One rate-limit interruption (API 429) cut all four agents: tree checked (one half-edited file repaired), agents resumed.
Harness tokens of each agent's LAST resume (not cumulative, not cost; no list-price estimate computed).
| Agent | Model | Work | Last-resume tokens |
|---|---|---|---|
| data-developer (new) | opus | drift rule rewrite (4-of-5 anomalous + 5-streak), dc: encoding, trip/clock/release fixes, releaseReserved, L5 accepted-snapshot guard | 125k |
| platform-developer | sonnet | jobs fencing, one outcome per trigger, honest result labels, search-status binding, releaseReserved switch | 147k |
| product-developer | sonnet | finalize guards, recordPartsTotal, empty final part, failListing, proof first-writer-wins, e2e test | 223k |
| data-developer | sonnet | limits.test.ts (FK/params/CHECK/UNIQUE/plans) + hygiene fixes | 151k |
| qa ledger/drift | opus | PASS qualified (design residuals), PASS (D4) | 234k |
| qa jobs | opus | PASS, PASS | 187k |
| qa ingest/limits | sonnet | PASS, PASS | 176k |
| qa seam | sonnet | FAIL (D1 legit_empty unreachable, D2 failListing/fence), then PASS x3 | 144k |
The seam review found what component reviews and passing tests could not: the authorised drift policy was dead code until parts_total/empty-final-part writers existed. Same-issue correction cycles never exceeded 3.

## M4 (providers, guarded stage, no live scraping) delegations, 2026-10-11. Routing: GLiDE batch returned `fallback:no_key` (the key was not present in this session's process; GLiDE not contacted); assignments by Overseer judgement against the fallback table; QA floors applied manually (critical hazard => Opus). One API rate-limit interruption cut the stage developer twice; the tree was checked and the agent resumed. Harness tokens of each agent's LAST resume (not cumulative, not cost; no list-price estimate computed; no savings claims).
| Agent | Model | Work | Correction cycles | Last-resume tokens |
|---|---|---|---|---|
| platform-developer | sonnet | providers/{http,net-guard,config}.ts, secrets scanner, network guard | 2 | 59k |
| product-developer | sonnet | search adapter (Bright Data), fake, normaliser, snapshot cache | 2 | 152k |
| nutrition-developer | sonnet | USDA/OFF/listing/fake, CallBudget | 2 | 113k |
| platform-developer (new) | opus | stages/{gate,trigger,ingest,run-store,statements}, 110 tests | 3 | 325k |
| platform-developer, nutrition-developer, product-developer (new) | sonnet | e2e real-adapter test, nutrition persistence contract test, cache fix | 1 | 81k / 78k / 14k |
| qa http/config | opus | FAIL (redirects, guard, scanner, allowlist), PASS qualified, PASS | 3 | 57k / 88k / 96k |
| qa search adapter | sonnet | FAIL (post-send permanent => release), PASS | 2 | 80k / 89k |
| qa nutrition | sonnet | FAIL (concurrent budget), PASS | 2 | 59k / 68k |
| qa stage | opus | FAIL (statement budget, fencing, gate order), FAIL (lease renewal), PASS | 3 | 149k / 204k / 204k |
| qa seam | sonnet | PASS qualified (2 test gaps), then PASS on closing changes | 2 | 94k / 98k |
Defects the reviews found that tests had not: redirect credential forwarding, non-fenced host allowlist, post-send `permanent` treated as proven rejection (release of a possibly-accepted scrape), concurrent CallBudget over-grant, 59-80 D1 statements per delivery (limit 50), unrenewed lease between parts, resume race finalising a truncated listing, per-part full downloads (cache) and a final-part cache eviction (second download), zero macros treated as missing (my own brief error, corrected).

### M4 finalization pass (2026-10-11). Routing: `fallback:no_key` (key not set in this process; GLiDE not contacted). Fixes found by re-verifying the final bytes: forgeable live gate (any plain object with scrapingEnabled/liveTransportEnabled true opened it) => validated-config WeakSet + `selectHttpClient` (deny by default); placeholder `empty_pages` proof removed (adapter always emits no proof); allowedPorts validation; honest in-flight test + F1 decision recorded. Tokens are the last-resume harness figures (not cost): platform 36k/26k, product 29k; qa opus 80k (+ final mechanical check). Same-issue cycles: 1.

## M5 (queue orchestration, composition root, F1 fail-closed recovery) delegations, 2026-10-11/12. Routing: `route_agent.py --status` reported `key: NOT set` / `fallback:no_key` (GLiDE not contacted); assignments by Overseer judgement with QA risk floors applied manually (critical -> Opus, high/medium -> Sonnet).
| Agent | Model | Work | Notes |
|---|---|---|---|
| platform-developer | opus | search consumer, F1 effective switch (config + runtime flag + external trip + period trip), late-ingest (accounting only, one gated poll for triggered snapshots), stage/gate/ingest/run-store edits | several correction cycles; one run cut off by an API rate limit and finished by the Overseer |
| nutrition-developer | sonnet | nutrition consumer + fan-out | closed live gate never claims external products |
| data-developer | sonnet | scheduled sweeper (5-min/hourly/daily no-op), repository additions | month-boundary test timeout flake fixed (explicit timeout, bounded loop, D1 isolation) |
| platform-developer | opus | composition root, router, DLQ, entrypoints (live transport unwired) | |
| qa F1/composition | opus | FAIL (qualified) -> findings D1-D9 fixed | no path to live traffic found |
| qa nutrition/sweeper/repo | sonnet | FAIL (qualified) -> findings fixed | |
Defects review found that tests had not: nutrition DLQ released leases before writing backoff; triggered-snapshot F1 holds were unrecoverable; silent statement-budget cap; last-delivery exception path ignoring the statement budget; period-trip check used only the entry's period; ROUTES lookup inherited Object.prototype keys; sweeper never enforced the nutrition deadline.
Interruptions: two API rate-limit cut-offs and one session restart; work resumed from the tree and re-verified (typecheck, full test run) before the final QA.
Final QA (cycle 2, final bytes): Opus F1/composition/search consumer/stages/late-ingest PASS (qualified: minor test-gap for late-ingest 24-part worst case, stray file removed); Sonnet nutrition/sweeper/repo/DLQ + seam PASS (low: DLQ writes internal_error for capacity-failed job if it wins the race; canceled-job repair latent). Cycle-2 fixes: sweeper capacity repair, flag re-check in late-ingest/first part after poll, regression tests for D4/D5/D7/D8. Opus tokens last resume 122k/60k, Sonnet 96k/63k.

## M5 closeout (focused; no M6)
| Task | Agent | Model | Reason |
|---|---|---|---|
| Migration 0002 `provider_disabled`, DLQ authority guard, transport-deny F1 hold, derived capacity reset, 24-part late-ingest bound | Overseer (direct, tightly scoped edits) | n/a | Small, fully specified deltas on reviewed M5 code; routing `fallback:no_key` (FASTINO/BRIGHT_DATA/FOODDATA variables MISSING in this process) |
| Independent QA of the closeout delta | qa | opus | critical (paid admission / held reservations / D1 migration); `route_agent.py --role qa --risk critical` -> opus (`qa_model_upgraded:critical`) |

Result: QA PASS (qualified; 0 blocking/major, 4 minor, 3 nit). Post-review follow-ups (tests/docs only, production bytes unchanged): contract wording for `period_boundary` reset, non-vacuous decideCapacity agreement test, consumer-path test for a denied trigger, WITHOUT ROWID/PK/FK assertions in the migration test. Open nits: a denied start still raises the `trigger_rejected` alert label; DLQ interleaving between read and failJob is covered by SQL guards, not a dedicated test.

## M6 Public API, capacity notices, ETags, admin (baseline HEAD c58b21a)
| Task | Agent | Model | Reason |
|---|---|---|---|
| T1 read repo + admin writes (db/read.ts, db/admin.ts) | data-developer | sonnet | GLiDE live (sonnet); D1 module |
| T2 capacity view + public mapper (http/capacity-view.ts, map.ts) | product-developer | sonnet, fixes opus | GLiDE suggested platform; overridden to product (brief ownership, disjoint files); 2 fix cycles one tier up after QA FAIL |
| T1b query stats + scraping-flag writer | data-developer | sonnet | NEEDS from T3a |
| T3a public HTTP layer, T3b admin layer + fixes | platform-developer | opus | GLiDE live: opus (critical: spend admission, auth) |
| QA T1 | qa | sonnet | PASS |
| QA T2 (3 cycles) | qa | opus | FAIL (D1-D7), FAIL (F1-F6), PASS (qualified) |
| QA T3a public / T3b admin | qa | opus | PASS (qualified) / FAIL (IP_HASH_SALT naming, opId idempotency) then fixed |
| Integrated seam QA, final bytes | qa | opus | PASS (qualified); 5 low findings accepted as residuals |

Residuals accepted at closeout: L1 POST gate maps negative/non-integer `used` to allowance_exhausted while the read view says unknown (fail-closed, admin-induced); L2 refreshing search that serves a previous multi-page list with a fetched_empty page uses two different freshness windows inside one body; L3 failed search ETag depends only on version (retryAfter can lapse behind a 304; response is no-store); L5 docs disagree on previous results for failed searches (code: none); cursor/low_demand/H1-attempts/refused-refresh/multi-page-304 documented in data-contracts and queue-lifecycle; raw SQL JOB_REF_SQL and ADMIN_FAIL_PEEK_SQL in src/http (move to db/ later); proposedRecordsPerPageEstimate returns null; ADMIN_TOKEN/IP_HASH_SALT not yet in the compose log scrubber (nothing logs them; canary-tested); reused opId with a different body is ignored; 1970 requestedAt sentinel for unrepresentable stored values.

## M6 minimal-token closeout (A capacity agreement, B failed-search previous results, C ETag observable state, D opId conflict, E secrets/salt readiness)
| Task | Agent | Model | Reason |
|---|---|---|---|
| A, C, D (seed), E implementation | platform-developer | opus | GLiDE live: sonnet (low margin); overridden to opus: critical spend-admission/admin-security paths, no lowering to save tokens |
| D (reconcile digest via additive ledger reason), E1 refusal, D1 race re-check, docs | Overseer (direct, small additive edits) | n/a | Fixes of QA findings on reviewed bytes |
| QA closeout delta + seam | qa | opus | PASS (qualified): E1 enabling gate was report-only, reconcile race re-check, stale doc -> fixed |
| QA narrow re-review | qa | opus | code PASS; one doc sentence stale -> fixed |
| QA doc wording recheck | qa | haiku | PASS (mechanical doc recheck, low risk) |
B decision: docs reconciled to implemented behaviour (a failed search attaches no previous_search blob; database-design.md H5 + GET semantics); the alternative (serve the previous list on failed refreshes) would need a M3 getSearch/mapper change and is left as a user decision. Residual: rule (d) autoTrip in a lost reconcile race can trip the period before the 400 (conservative, no untrip).

## M7 Frontend (baseline HEAD 8cbdaa9; packages approved by the user: preact@10.29.8, jsdom@30.1.1)
| Task | Agent | Model | Reason |
|---|---|---|---|
| T-A API client + search state machine (web/src/api, state) | frontend-developer | sonnet | GLiDE live: sonnet |
| T-B presentation helpers (web/src/lib) | frontend-developer | sonnet | GLiDE live: sonnet |
| T-C Preact UI, a11y, fixtures, bundle test | frontend-developer | sonnet | GLiDE live: sonnet, sequential after A/B |
| T-P Workers Static Assets wiring | platform-developer | sonnet | GLiDE suggested haiku; sonnet chosen: unfamiliar wrangler/vitest interplay |
| Fix cycles: A/B (F1-F9), C (UI findings 1-8) | frontend-developer | sonnet | GLiDE (qa_fail) sonnet |
| Overseer direct fix | Overseer | n/a | response guard rejecting pageCoverage (found by QA cycle 2) + fixture acceptance test |
| QA client/state/lib (2 cycles), QA UI (1 cycle), final integrated QA | qa | opus | critical (verification claims, link safety, cache/ETag, secrets); GLiDE raised via hazards |
Outcomes: A/B FAIL then FAIL (new guard regression) then fixed; UI FAIL (demo live links etc.) then fixed; final integrated review PASS (0 critical/high/medium; 4 low + 1 info accepted).
Residuals: Show more does not verify the loaded page matches the on-screen list (self-corrects on next poll); remount on each computedAt while polling drops expanded rows; 'basis not available' wording; unknown notice code title; package-lock `libc` metadata churn from the npm version; 'per dollar' wording for non-USD; polling stops on rate limit until retry; no real-browser/screen-reader or Cloudflare edge verification.

## M7 narrow cleanup (unknown notice fallback, currency-aware wording, Show more result-set identity)
| Task | Agent | Model | Reason |
|---|---|---|---|
| A/B/C UI fixes | frontend-developer | sonnet | GLiDE live suggested haiku; sonnet chosen: result-set identity is state logic |
| Overseer direct fix | Overseer | n/a | sample fixture `computedAt` made stable (was Date.now() per call: flaky test + demo Show more always dropped) |
| QA of the final delta | qa | sonnet | medium risk floor (router qa_model_upgraded:medium); PASS (qualified: QA hook could not run vite build; Overseer ran it) |
Residual lows: no test varies only sourceSearchId/searchId; an aborted in-flight load does not clear `loadingFor` (unreachable with the current state machine).

## M8 Operations, pruning, observability, deployment readiness (baseline HEAD f2c90f5; LOCAL/OFFLINE, nothing deployed)
| Task | Agent | Model | Reason |
|---|---|---|---|
| W1 prune module + ops snapshot reader (db/prune.ts, db/ops.ts) | data-developer | sonnet | GLiDE live: sonnet; destructive path -> Opus QA via hazard floor |
| W2 daily prune / hourly ops_snapshot wiring + drill tests | platform-developer | sonnet | GLiDE live: sonnet |
| W3 runbook, deployment readiness, readiness config test | platform-developer | sonnet | GLiDE said overseer/haiku; sonnet chosen: accuracy against code names and config |
| QA W1 | qa | opus | FAIL (cost: correlated per-row guards, M1; lows L1-L5) -> fixed (uncorrelated set guards, exact-cutoff tests, closed error codes) |
| QA final integrated | qa | opus | PASS (qualified): 0 correctness/safety/privacy/gate defects; 3 docs lows + L3/L4 |
| QA doc rechecks (2 cycles) | qa | haiku | FAIL (stale orphan-audit claims, missing clause) then PASS (mechanical doc recheck, low risk) |
Residuals: sweep_daily logs only the NUMBER of prune errors (family/code in PruneReport only); no test for a partially-run batch; batch atomicity unverified (U18); budget_ledger has no index on state (bounded scan, grows until the 24-month pass exists); rate_limit_counters cleanup only runs under PRUNE_APPLY; products/nutrition/ledger/price_observations passes and the orphan audit are policy-only/deferred; previous-list guard mutation reasoned not executed by final QA.

## M9 Staging validation package (baseline HEAD 0f7855f; LOCAL ONLY, no remote operation executed)
| Task | Agent | Model | Reason |
|---|---|---|---|
| Local smoke script, staging template + test, staging runbook, m9 plan | platform-developer | sonnet | GLiDE live: sonnet; agent hit a session rate limit mid-run, Overseer resumed from the tree (fixed two template-test bugs, tightened the smoke child env to an allowlist) |
| QA package | qa | opus | FAIL (d1 create could patch production config; approval ordering; gitignore; smoke cleanup) -> fixed |
| QA narrow re-review | qa | opus | PASS (qualified); lows L1-L4 fixed by Overseer |
| QA mechanical recheck of those lows | qa | haiku | PASS (mechanical, low risk) |
Residuals: queues create lines carry no -c (queue creation does not patch config; cosmetic); the dry-run exemption in staging-template.test.ts does not reject a single `&`/`|`/backtick chain; smoke SIGTERM exit code 130; wrangler update/registry checks and HOME/XDG config remain reachable by the local wrangler child (harmless with --local); real edge behaviour, queues/cron firing, CF-Connecting-IP, cache headers, D1 limits remain UNVERIFIED until an approved staging run.

## M10 closeout (docs only; staging retained, nothing remote executed in this step)
| Task | Agent | Model | Reason |
|---|---|---|---|
| Evidence capture: docs/m10-staging-evidence.md, reconcile docs/staging-validation.md | Overseer (direct) | n/a | Documentation of already-observed results from local tail output; no code change |
| Documentation mechanical QA | qa | haiku | low-risk doc claims check (no unsupported billing/CPU/edge claims) |

## M11 operational hardening (baseline HEAD e2e1cd3; local + read-only remote observation, no remote write)
| Task | Agent | Model | Reason |
|---|---|---|---|
| Local queue retry/DLQ redelivery drill (test only) | platform-developer | sonnet | GLiDE live: sonnet |
| Cron CPU samples (read-only tail), evidence docs | Overseer (direct) | n/a | no code change warranted by the data |
Residuals: hourly/daily cron CPU and daily event unobserved; U9 open (edge drill design only); dashboard usage unread.

## M12 Cloudflare edge verification (baseline HEAD 59a5aa7; local + read-only remote; no remote write)
| Task | Agent | Model | Reason |
|---|---|---|---|
| Standalone U9 drill Worker + template + local rehearsal + isolation test | platform-developer | sonnet | GLiDE live: sonnet |
| QA of drill artifacts | qa | sonnet | PASS (qualified): no server-side flood cap (documented), marker validation hardened by Overseer after review |
| Plan and evidence docs | Overseer (direct) | n/a | |
Router had raised QA to Opus when a security hazard was passed; classified honestly as medium (isolated, token-protected, one message) and kept Sonnet.
Remote execution of the drill is pending the consolidated approval in docs/m12-plan.md section 3.
M12 execution (owner-approved, 2026-10-13): drill queues created, Worker deployed manually by the owner (permission layer denied the assistant), secret uploaded via stdin, ONE message published, tail captured 4 deliveries + 1 DLQ delivery; U9 verified for the drill configuration only. Teardown pending separate approval. Routing/QA: no new code; docs mechanical recheck below.
M12 teardown (owner-approved Option A, 2026-10-13): detached the two drill consumers, deleted valuescope-u9-drill-staging, vs-u9-drill-staging and vs-u9-drill-dlq-staging; first delete attempt refused by API error 10064 (consumer), no --force; main staging Worker/D1/four queues verified present with unchanged bindings; secret names unchanged in listing (values not inspected).

## M13 generalized nutrition/price data foundation (baseline HEAD 0dfde2e; local only)
| Task | Agent | Model | Reason |
|---|---|---|---|
| Pure measures/metrics primitives + goldens (new files only) | nutrition-developer | sonnet | GLiDE live: sonnet |
| Independent QA of final bytes | qa | opus | router effective model opus (GLiDE pick over the Sonnet floor for nutrition units) |
| Audit, plan, data-foundation docs | Overseer (direct) | n/a | |
Migration 0003 (nutrition_nutrients) designed in docs/m13-data-foundation.md section 6, NOT applied; awaits approval.
M13 QA: Opus FAIL (D1 parenthetical guessing, D2 per_unit pack count) -> fixed (cycle 1); Opus re-review FAIL (M1 qualifier leak 'Calories (fat)', M2 folate/vitamin A aliases) -> fixed (cycle 2); final Opus re-review FAIL (unit word outside ASCII parentheses vs raw.unit, e.g. 'Vitamin A, IU'+ug, 'Energy-kj'+kcal): 2-cycle cap reached, NOT fixed; module remains unwired. Residuals documented in docs/m13-data-foundation.md.

### M13 authorised extra cycle: implied-unit defect (user-authorised, one cycle)
- Task / Agent / Model / Reason: unit words outside parentheses (NFKC; `Energy-kj`, `Vitamin A, IU`, `International Units`, full-width/bracket forms) vs supplied unit / Overseer direct edit (narrow, spec'd) / n.a. / user authorised exactly one more cycle.
- Fix: `measures.ts` `impliedUnits` + `NAME_UNIT_WORDS`, NFKC in `squash`, conflict check uses all implied units; IU never converted; docstring refreshed. Tests measures 145 -> 147.
- Independent QA (qa, Sonnet, key 4407a0b51de9): PASS (qualified: adversarial probes by code trace; QA could not execute them; full suite not run). Residual lows: closed unit vocabulary ("I.U.", "kilo joules") only reachable with explicit `raw.nutrient`; `Magnesium (mg)` treated as element symbol by design.

### M14 (nutrient storage, source sample, metric engine)
- Precondition: M13 committed `c9d120c`, tree clean. GLiDE live (keys 846a48bdd65c data-developer/sonnet, dd00e822a8d0 nutrition-developer/opus); QA keys a44fa1a0913e (critical floor via data_corruption hazard => opus), 1818629c2a9f (opus).
- Part B (Overseer): USDA 3 + OFF 3 read-only requests (cap 5+5), all 200; evidence `docs/m14-source-validation.md`.
- Task A / data-developer / Sonnet: migration 0003 + db module. QA (Opus): qualified PASS, F1-F5. Fix cycle 1 (Sonnet) done.
- Task B+C / nutrition-developer / Opus: mappers + engine. QA (Opus): qualified PASS, one medium (OFF comma strings 1000x) + lows. Fix cycle 1 (Sonnet) done.
- Full suite once at closeout (before narrow re-review): 123 files passed, 1 skipped; 3326 tests passed, 7 skipped; tsc clean. Two earlier failures (migration-file list in wrangler-readiness test; secret-scan on fixture long key) fixed by Overseer.
- M14 closeout QA: narrow Opus re-review of both fix deltas = qualified PASS (+ one new low D1: huge provider values made the writer reject a whole record); D1 fixed by Overseer (1e300 caps + test), re-checked by Sonnet QA = PASS (static review plus 527 tests; no dynamic fuzz, QA Bash guard blocked it). Probes by QA were code traces; no QA agent could run ad-hoc scripts.
- M14 final integration QA (Opus, key 78fe256a7167, critical floor via data_corruption hazard): qualified PASS. New round-trip test added by Overseer before review (provider fixture -> mapper -> D1 -> reader -> datums -> engine). Non-blocking: A1 test title overstates (test 2 never calls evaluate), A2 round-trip covers only USDA Foundation fixture, A3 future writer must keep basis consistent (advisory), A4 same-fetched_at refresh undetected (documented).

### M15 (nutrient-agnostic vertical slice)
- Precondition: M14 committed `0696194`, tree clean; final integration QA 78fe256a7167 qualified PASS (fresh; migration key a44fa1a0913e stale only because that file gained a test later reviewed by 78fe).
- GLiDE live: db (846a48bdd65c, data-developer/sonnet), mapping+domain (e8f39a157092, nutrition-developer/opus, low margin followed), API (a007a4b817e0, platform/sonnet), web (c609f32d4cad, frontend/sonnet).
- Overseer: additive contracts (NutrientObservation, NutritionFacts.nutrients?, public/metrics.ts, GetProductResponse.nutrients?).
- Defect found by the full suite: second nutrient batch (up to 25 statements) broke the 45-statement stage budget (nutrition-consumer test). Fixed in one cycle (data-developer, sonnet): constant 2 statements via json_each.
- Full worker suite after fix: 127 files passed, 1 skipped; 3434 tests passed, 7 skipped; tsc clean. Web: 14 files, 240 tests, build OK.
- M15 QA round 1 (Opus, key 9275603fa4a2): FAIL, one medium (D1: two outcomes sharing a nutritionId threw invalid_input -> consumer fallback burned statements/provider calls) + lows D2 (TAIL reservation stale), D3 (bad observation discarded a match), D4 (exact-100 false notice), D5 (web copy), D6 (__proto__ param), D7 (product route read error). Fix cycle 1: worker (data-developer/sonnet) D1-D4,D6,D7; web copy (frontend/haiku) D4/D5. Full worker suite after: 127 files passed, 1 skipped; 3442 passed, 7 skipped; web 242 passed, build OK.
- M15 QA round 2 (Opus, key 5e07db89e7e4): qualified PASS on the final bytes (D1-D7 fixed; residual lows N1-N3 documented in docs/m15-vertical-slice.md). Freshness: fresh. Observed by QA: worker focused 26 files/660 passed; full worker 127 files, 3442 passed, 7 skipped; web 14 files/242 passed; tsc clean (worker, web). Web build run by Overseer after final edits: OK.
- M15 closeout (key 8f175a781466 routing; data-developer/sonnet): N1 N2 N3 + readNutrientRows diagnostics fixed in one cycle. Independent QA (Opus, enforced critical floor, key f0fd0df92370): qualified PASS, fresh; five lows deferred (docs/m15-vertical-slice.md). Verified by QA: worker focused 3 files/69 passed; full worker 127 files, 3446 passed, 7 skipped; web 14 files/242; tsc clean. Web build run by Overseer: OK.

### M16 (real nutrition validation, demo)
- Precondition: M15 committed `ef3bd0b`, tree clean. Evidence: 3 USDA + 4 OFF read-only requests (cap 5+5), docs/m16-real-data-evidence.md.
- nutrition-developer/sonnet (key 5dabeb5d72d8): mappers, nutrition_pending, real-source e2e + demo fixture generator. Overseer: restored legacy OFF basis priority (agent's literal any-100g gate would have overridden proteins_serving); contract nutrition_pending. frontend-developer/sonnet: demo, copy, scoped Verified label.
- Full worker suite once at integration: 131 files passed, 1 skipped; 3479 tests passed, 7 skipped. Web: 15 files, 252 passed, build OK. tsc clean.
- Session handover (2026-10-13): resumed from the uncommitted tree; previous background agent's work survived intact. No new external requests (evidence budget USDA 3 / OFF 4 unchanged). Overseer re-ran: typecheck clean; worker 131 files, 3479 passed, 7 skipped; web 252; web build OK.
- M16 QA round 1 (Opus, key 6089660a0670, critical floor via data_corruption hazard; fallback routing, FASTINO_API_KEY not set): FAIL. D1 medium: USDA label mapper/fixture used a flattened labelNutrients shape; the real capture nests `{value:n}`, so real labels mapped to invalid rows (fail-closed, no wrong value). Lows: L1 inaccurate basis docstrings, L2 partial_nutrition notice ignored nutrition_pending, L3-L5 documented as residuals in docs/m16-real-data-evidence.md.
- Fix cycle 1 (key f43d0a6edaf2): nutrition-developer/sonnet: D1 unwrap + nested fixture + tests, L1 comments, L2 notice + test. Overseer: evidence-doc corrections + residuals. Worker full run #1 had 1 failure in M15 test nutrient-persist "truncated ... 101" (passes alone and in two later full runs; likely load timeout, root cause not established). Final: worker 131 files, 3483 passed, 7 skipped; web 252; typecheck clean.
- M16 QA round 2 (Opus, key d0f7198fe7d0): PASS on final bytes, freshness: fresh. Info (non-blocking, before M17 wiring): edge test at m16-sources.test.ts:115 could assert state invalid; a wrapper carrying its own unit field would be ignored in favour of the implied-unit table (with L3 vitamin D unit).

### M17 (bounded USDA branded-label gap-fill)
- Precondition: M16 committed `a1e6604` (by the user), tree clean. No written M17 spec existed; scope chosen by the user: "bounded gap-fill wiring" (docs/m17-plan.md: design, criteria 1-9, outcome). No contract/schema change; no new external requests (fixtures trimmed from the M16 U1 capture).
- Routing: LIVE GLiDE from M17 on (FASTINO_API_KEY now set). M16's QA was routed by fallback; verified compliant (QA floors apply to every source; critical floor = Opus, the top tier).
| Task | Agent | Model | Reason |
|---|---|---|---|
| Detail call + gap-fill + fail-closed units + tests | nutrition-developer | sonnet | GLiDE live 89a364681da4 |
| QA round 1 | qa | opus | GLiDE 783370f9dfa4, critical floor via data_corruption hazard |
| Fix cycle 1 (M1, L1-L3, test hygiene) | nutrition-developer (resumed) | sonnet | GLiDE live d751d0cc8c16 |
| QA round 2 | qa | opus | GLiDE 9c10b5dcf937, critical floor |
| Fix cycle 2 (L1-b underflow guard + test, doc fixes) | Overseer (direct, one-line) | n/a | trivial, specified by QA |
| QA round 3 | qa | opus | GLiDE 05f121baf181, critical floor (GLiDE escalation advice upgrade_model n/a: already Opus) |
- QA round 1 FAIL: M1 medium (basis set from detail let an approximate label row shadow a verified legacy search amount in the metric path), L1 (~1e300 converted amount dropped all stored rows), L2 (reserve throw failed lookup), L3 (wasted call when protein row unusable). QA round 2 FAIL: L1-b low (present amount underflowing to 0 dropped all stored rows). QA round 3 PASS on the final bytes, freshness fresh (3 cycles, within the cap).
- Final verification: worker typecheck clean; usda-detail 35 passed; worker full suite 131 files passed + 1 failed, 1 skipped; 3517 passed, 7 skipped (twice, Overseer; same result by QA). The single failure: M15 test nutrient-persist.test.ts:338 `Test timed out in 5000ms` under full-suite load (seeds 201 products; passes alone 16/16; M17 changes no db code; baseline comparison not run). Not fixed (unrelated to M17); recommend raising that test's timeout as a separate task. Web unchanged, not re-run.
- Residuals: real-world hit rate of the enrichment UNPROVEN (fixture-verified only); label vitamin D always invalid (IU/mcg unevidenced); a non-finite conversion yields no row (shown as missing, not invalid); LEGACY_FIELD_KEYS duplicates the private LEGACY_KEYS in metric-ranking.ts; legacy-vs-metric ranking-reason inconsistency (M16 L4) unchanged; OFF mg/ug unit fields still fail closed.
- M17 test-timeout closeout: nutrient-persist.test.ts "truncated ... 101" given a per-test 15_000 ms timeout (was the 5 s default; failure was `Test timed out in 5000ms`, no assertion failure; 2298 ms alone; statement-count assertion <= 4 unchanged). Focused file 16/16; one full worker run 132 files passed, 1 skipped; 3518 passed, 7 skipped. QA haiku (user-specified) PASS, review record fresh.

### M18 (bounded real-data ingestion and multi-metric proof; local only)
- Precondition: M17 committed `7b867f7` (by the user), tree clean. Preflight: FOODDATA_API_KEY SET (value never read), no separate auth probe (R1 itself returned 200). Existing evidence inadequate (2 branded USDA records, no magnesium, one without GTIN; OFF captures valueless by the ODbL decision, kept).
- Fresh requests (Overseer, sequential, no retries, key header only): USDA 3 of 5 (R1 search "pumpkin seeds", R2 search "magnesium", R3 detail 2507022), all 200; OFF 0 of 5. Fixture worker/test/fixtures/m18-usda-evidence.json deep-equals the raw captures (Overseer python check).
| Task | Agent | Model | Reason |
|---|---|---|---|
| Worker e2e proof (consumer -> real adapter -> D1 -> metrics route), snapshot, demo doc | nutrition-developer | sonnet | GLiDE live f602ff91bb62 (low specialist margin; kept: wrote the M16 e2e) |
| Web focused snapshot render test | frontend-developer | haiku | GLiDE live 5965e63da617 |
| Independent QA | qa | sonnet | GLiDE live 763bfe2f8e03, high risk (no production change; no credentials hazard: key-string scan 0) |
- No production code changed. Results: e2e 12/12; web m18 16/16, web full 16 files/268; typecheck clean; full worker suite (run by QA) 133 files passed, 1 skipped; 3530 passed, 7 skipped.
- QA PASS (qualified only by tool limits; Overseer closed the fixture deep-compare gap), review record fresh. Info: criterion 6 text names UPDATE_FIXTURES, implemented variable is VITE_UPDATE_FIXTURES (Demo section correct). Known limitations in docs/m18-plan.md (invalid reported as missing_* at code level; web shows code-keyed copy).

### M19 (reduced scope: marketplace identity and price-refusal proof; local only) — COMPLETE after QA rounds 1-3 FAIL
- Precondition: M18 committed `c2507be`, tree clean; live GLiDE. Zero Bright Data/Amazon/paid/USDA/OFF calls. Authentic joinable price evidence unavailable (.cache: 193 real search items for one query, 163 priced, no GTIN, no structured size; live calls blocked by billing gate) => synthetic prices, real-price E2E UNVERIFIED.
| Task | Agent | Model | Reason |
|---|---|---|---|
| Normaliser title packaging cues + synthetic-price e2e | product-developer | sonnet | GLiDE live 53bbc67a993c / 1bfef6f5d7e0 (merged: same owner, sequential) |
| QA round 1 | qa | opus | GLiDE 353848f1284f, critical via data_corruption |
| Fix cycle 1 (D1/D3; stopped mid-way on user instruction, resumed by Overseer: one test + docs) | product-developer + Overseer | sonnet | GLiDE a33e39ed6bcd |
| QA round 2 (final, user-specified Opus) | qa | opus | GLiDE 838bb94a34aa |
- QA round 1 FAIL: D1 high (per-piece/nutrient-gram title sizes taken as package net => wrong ranked values), D2 medium (doc overclaimed "never joined by name"; fixed in doc), D3 low (cue-cap truncation; fixed).
- QA round 2 FAIL: F1 high (nutrient-amount allowlist misses common wordings: two-word gaps, "20gm", "20-Gram", brackets, "Creatine Monohydrate 5000mg" => nutrient amount read as package net), F2 high (piece words other than count/ct/x/dozen — bars, pieces, bags, cans, bottles, variety — not detected => per-piece size read as whole offer). Confirmed OK: title nutrient claims never reach nutrition measurements; fuzzy title matches never verified; D2/D3 closed; no regressions. Full worker suite (QA, final bytes): 134 files passed, 1 skipped; 3554 passed, 7 skipped; typecheck clean.
- Per user instruction no further automatic fix cycle. M19 NOT complete; normaliser change must not be committed as is.
- User-authorised correction (Option 1, conservative allow-only title policy; Overseer direct edit of normalize.ts, tests, fixture SYN13, snapshot, plan). Focused 43 files/1230 passed; typecheck clean. QA round 3 (Opus, final): FAIL. F1/F2 and rounds 1-2 closed; full worker suite (QA) 134 files passed, 1 skipped; 3592 passed, 7 skipped. New: D1 high (fractions "1/2 lb", "1/2 Gallon" read as "2 lb"/"2 gallon": inflated unverified ranked values; extractor NOT_RANGE_END ignores "/"), D2 medium (mg/g doses of unlisted ingredients, e.g. "Melatonin 10mg", "Whey Isolate 25g", accepted as package size), D3 medium (singular-container/"(24)"/"/ 12"/"Pkg"/number-word multipacks), D4 low-medium (cup/tbsp/tsp), D5 low (makes/yields), D6 low (doc overclaims; gap-audit row describes pre-M19 state). No further cycle per user instruction; M19 NOT complete.
- User decision Option 1 (no package size from titles): worker/src/providers/search/normalize.ts restored to HEAD (no production change in M19); M19 normaliser tests rewritten as "titles never supply package quantities"; e2e price metrics assert 0 ranked with explicit reasons; snapshot regenerated; docs/m19-plan.md rewritten (central criterion NOT met; real-price E2E UNVERIFIED). Overseer: normalize 68 passed, e2e 9 passed, typecheck clean; full worker 133 passed + 1 failed (prune.test.ts 5 s timeout under load; alone 35/35, 2250 ms; untouched by M19).
- QA (Opus, key 838bb94a34aa): PASS on final bytes, review record fresh. QA full worker suite: 134 files passed, 1 skipped; 3561 passed, 7 skipped. Lows (not fixed, to keep reviewed bytes): stale header comment m19-price-e2e.test.ts:4 and test name/vacuous branch at :216; Demo row lists only SYN04 as missing_numerator.
- M19 closeout cleanup (user-authorised, Overseer direct): m19-price-e2e.test.ts header comment and verification test (price metrics assert 0 ranked; package-free rankings non-empty and verified); docs/m19-plan.md demo row (SYN04, SYN05, SYN09, SYN12 missing_numerator) and "Closeout: scope and limitations". M19 status: COMPLETE within reduced scope (refusal-only identity and price-metrics proof); nutrient-per-price ranking NOT demonstrated; real-price E2E UNVERIFIED.

### Nonblocking issue: intermittent DB test timeouts under full-suite load (separate from M19)
- worker/test/workers/db/prune.test.ts "rate_limit_counters: window_end < now - 2 d deleted (1000 per run), newer kept": `Error: Test timed out in 5000ms` in one Overseer full run (2026-10-13); alone 35/35 passed, that test 2250 ms; passed in QA's full run. Same class as the M15 nutrient-persist timeout fixed in M17 (per-test 15 s). Not caused by M19 (no src or db change). Recommended separate task: per-test timeout for this seeding-heavy test.
- Closeout QA (Opus, key 838bb94a34aa): PASS, all 10 acceptance criteria PASSED; lows: L1 log heading (fixed after review, log only), L2 e2e :159-162 conditional assertion (covered by no_nutrition_match asserts). QA full suite: one run exit 1 with unidentified test (output truncated), two runs 134 files/3561 passed; recorded under the nonblocking timeout issue.

### M20 (local Nutrition Facts image classification and extraction) — STOPPED at QA FAIL
- Precondition: M19 committed `efacc96`, tree clean. Dependencies (user-approved): Tesseract 5.3.4 via apt (installed by the user); PaddleOCR not installable (paddlepaddle 3.3.1 has no cp314 wheels; dry-run resolution only, nothing changed). No Python packages added. No network/provider calls; images local.
| Task | Agent | Model | Reason |
|---|---|---|---|
| Offline pipeline, tests, TS test-only integration | nutrition-developer | sonnet | GLiDE live (low model margin; kept) |
| Fix cycle 1 from real-image evaluation | nutrition-developer | opus | GLiDE live escalation after failure evidence |
| Independent QA | qa | opus | GLiDE live 66cc4d6f0c84, critical via data_corruption |
- Real-image evaluation (7 user images in git-ignored practice-images/, Overseer ground truth): before fix ~12 wrong trusted values on a two-panel label (merged panels, lost decimals), Supplement Facts missed; after fix: detection 3/3 panels + 4/4 non-labels, servings 3/3, trusted rows 17/66 with 0 wrong (thresholds tuned on the same images).
- QA FAIL: H1 servings ranges ("2-3 servings") read as exact 3 and multiplied; H2 side-by-side panels share one header and duplicate container amounts; H3 pre-2016 DV footnote table parsed as nutrient rows and duplicate-row conflicts stay `present`; M1 "1.200mg"/"1,20mg" separator ambiguity trusted (1000x); M2 gate wording overstates enforcement (test shows per-dollar computable from not_linked data); lows L1-L5 (~ approximate, missing total/output caps, household text, manifest path echo, doc contradictions). Tests on final bytes: labels 144 passed; full pytest 1761 passed, 2 xfailed; vitest m20 17; typecheck clean. Per user instruction no further cycle; M20 NOT complete.
- M20 fix cycle 2 (user-authorised Option 1; nutrition-developer/opus, resumed): H1-H3, M1, M2, L1-L5 and B1/B12 fixed; labels 192 passed, full pytest 1809 passed/2 xfailed, vitest m20 18, typecheck clean. Developer used only the original 7 images.
- Held-out evaluation (Overseer; 11 new user images kept unseen by the developer, no retuning): 0/3 panels likely_label (2 uncertain, 1 other), 8/8 non-labels rejected, 0/16 trusted rows, 0 wrong. Cause: whole-image Tesseract misses headings on 1500 px product photos; no panel localisation. Recorded in docs/m20-image-extraction.md.
- QA re-review (Opus, 66cc4d6f0c84): FAIL. HIGH-1 fractional/multi-number servings ("about 3 1/2" => 3, "about 2 1/2" => 2 not approximate, "1/2" => 2, "2 or 3" => 2) multiplied as exact; MEDIUM-1 identical duplicate rows or alias-equal names ("Total Sugars"/"Sugars") give duplicate per-container amounts within one segment; lows: classify.py docstring stale, header on heading line not segmented (fails closed), household text "(O.5oz". Confirmed closed: H1 ranges, H2, H3, M1, M2 (test-side), L1-L4, B1. Per user instruction no further cycle; M20 NOT complete.
- M20 final bounded correction (user-authorised; GLiDE escalation 'blocked' after repeated Opus failures overridden by explicit user authorisation): nutrition-developer/opus (resumed) A fractional/multi-number servings => null + servings_ambiguous/servings_range, no derivation; B duplicate/alias-equal rows within a segment+basis => no container amount (identical: flagged duplicate_nutrient_row; differing: unparsed); C classify docstring. Labels 228 passed, full pytest 1845 passed/2 xfailed, vitest 18, typecheck clean (Overseer re-run).
- M20 final QA (Opus, 66cc4d6f0c84): FAIL. A (servings ambiguity), B (duplicate/alias keys) and C confirmed; regressions none. New HIGH-2: an unrecognised servings line ('4servings per container', 'Serv. per container 4', '4 portions per container', 'Servings: 4 per container') falls through to the column-header rule as 'per container', so per-serving values are emitted as explicit (derived=False, unflagged) per-container amounts. Lows: 'Vitamin B-6' vs 'Vitamin B6' duplicate keys differ; servings ocr_numeric_fix flag not carried to derived amounts; trailing 'about' not approximate. Per user instruction no further cycle; M20 NOT complete.
- M20 last bounded correction (user-authorised): nutrition-developer/opus (resumed) HIGH-2 servings lines never column headers (is_servings_line before headers; column_header_conflict fail-closed), L1 B-6==B6 key, L2 servings flags propagate to derived amounts, L3 trailing 'about'. Overseer re-run: labels 262 passed, full pytest 1879 passed/2 xfailed, vitest 18, typecheck clean.
- M20 last-cycle QA (Opus, 66cc4d6f0c84): FAIL. HIGH-2 fixed for all single-line variants; L1 (B-6/B6) and L2 (flag propagation) fixed; genuine headers and duplicate rules intact. New H1: servings statement split across two OCR lines ('4 servings' / 'per container', 'Servings' / 'per container 4') still becomes an unflagged explicit per_container column. New M1: unanchored 'per' makes directions/marketing lines ('take 1 serving per day', 'Supports 1 serving of super greens') exact servings counts => derived totals when the real line is missing. Lows: '4 approx.' / '(about)' markers; servings and serving size on one OCR line. Per user instruction no further cycle; M20 NOT complete.

### M21 (panel localisation and cropping; local)
- Start: M19 committed `efacc96`; M20 uncommitted with known open parser defects (split servings line H1, directions/marketing lines M1) — not addressed in M21 per user. Dependency (user-approved): opencv-python-headless==5.0.0.93 via `uv add`.
| Task | Agent | Model | Reason |
|---|---|---|---|
| OpenCV localizer, crop pipeline, CLI, synthetic tests | nutrition-developer | sonnet | GLiDE live c5cda0c21a7f |
| Selection key: trusted rows + parsed servings before classifier score (tuned-set regression on one image) | Overseer (direct) | n/a | narrow |
| Independent QA | qa | sonnet | GLiDE live 1cee7eddb8cb (high risk, no new numeric parsing) |
- Evaluation (Overseer scorer/truth in git-ignored .cache/m21-eval; developer used only the 7 tuned images + synthetic): tuned 7 whole-image vs cropper identical (3/3 panels, 0/4 FP, servings 2/3, 9/61 trusted correct, 0 wrong); held-out 11: 0/3 -> 1/3 likely_label (panel region proposed on 3/3; 2 left `uncertain` by the unchanged M20 classifier), 0/8 FP, 0/16 -> 5/16 trusted correct, 0 wrong; ~0.7 -> ~2.0 s/image. Held-out was scored before and after the selection fix (fix motivated by the tuned set; held-out result unchanged); no tuning on held-out.
- QA PASS (qualified: synthetic probes; real-image claims not re-verified by QA), review record fresh. Lows not fixed: weak/conditional assertions in some localize tests (no EXIF/downscale/positive extra_panels test), crop.box is the axis-aligned box when a warp is applied (quad not recorded), fixture engine + --localize opencv reuses whole-image words for crops.
- Tests (final bytes): labels 278 passed; full pytest 1895 passed, 2 xfailed; vitest m20 18; worker typecheck clean.

### M22 (cropped label recognition and OCR recovery; local) — STOPPED at QA FAIL
- Start: M20/M21 committed `9875655`, clean. No dependency change. All 18 images are development/diagnostic (no blind holdout).
| Task | Agent | Model | Reason |
|---|---|---|---|
| Crop classifier, bounded OCR variants, corroboration gates, tests | nutrition-developer | opus | GLiDE live 7647396f8caf |
| Independent QA | qa | opus | GLiDE live 0c2871f535c6, critical via data_corruption |
- Overseer re-score (opencv): dev7 3/3 accepted, 0/4 FP, servings 2/3, 9/61 (+2 scorer name misses verified correct), 0 wrong, 25.6 s; diag11 1/3 -> 3/3 accepted, 0/8 FP, servings 1/3 -> 3/3, 5 -> 6/16 (+2 verified correct), 0 wrong, 30.5 s (baseline 22.7 s); OCR calls/image 2-12 (cap 12).
- QA FAIL: H-1 servings gates bypassed via segment_headers on side-by-side panels (derived amounts from a gated count); M-1 warning/allergen lines as trusted amount rows on crops (regression); M-2 gated crop loses to ungated whole image. Tests: full pytest 1936 passed/2 xfailed; vitest 18; typecheck clean. No further cycle without user authorisation.
- M22 correction cycle (user-authorised; nutrition-developer/opus resumed): H-1 gates on every segment header + derivation backstop; M-1 amount rows need registry identity or table structure, extended negatives (`negative_context_line`); M-2 overlapping-crop disputes applied to the chosen/extra panels (`ocr_variant_disagreement_crop`); L-1..L-3. Overseer re-run: labels 342 passed, vitest 18, typecheck clean; scores unchanged (dev7 3/3, 0 FP, 9+2/61, 0 wrong, 25.8 s; diag11 3/3, 0 FP, servings 3/3, 6+2/16, 0 wrong, 30.3 s). Developer: full pytest 1959 passed, 2 xfailed.
- QA re-review (Opus, 0c2871f535c6): PASS (qualified), review record fresh for code+tests. Residuals documented in docs/m22-plan.md (MEDIUM stable whole-image vs crop disagreement, pre-existing; lows: dose-limit phrasings, segment-agnostic dispute keys, test gaps). Plan doc QA-status lines updated by the Overseer after the review (docs only). M22 closed.

### M23 (complete label row extraction; local) — STOPPED at QA FAIL
- Start: M22 committed `0c820d7`, clean; no new images (all 18 development data). Completeness truth: 78 printed quantitative rows (.cache/m23-eval, git-ignored).
| Task | Agent | Model | Reason |
|---|---|---|---|
| Loss audit, two-column layout split, parser unit/name fixes, %DV-corroborated trust, tests | nutrition-developer (resumed M22 agent) | opus | GLiDE 7647396f8caf (cache) |
| Independent QA | qa | opus | GLiDE 0c2871f535c6 (live, critical via data_corruption) |
- Overseer-verified results (opencv): trusted correct 18/78 -> 32/78 (dev 10 -> 23/62 incl. 4 scorer name misses checked correct by hand; diag 8 -> 9/16), 0 wrong, 0 FP; none path dev 10 -> 16. Developer tests: labels 375, full pytest 1992 passed/2 xfailed, vitest 18, typecheck clean.
- QA FAIL: H1 any-parenthetical stripping turns "(added)/(soluble)/(net)" kinds into total nutrients (regression); M1 "€"->E trusted; M2 low-confidence %DV corroborates; M3 multi-DV/wide-window coincidences; M4/M5 column split false triggers and two-product merge. Details in docs/m23-plan.md. No further cycle without user authorisation.
- M23 correction cycle (user-authorised; nutrition-developer/opus resumed): H1 source-form only, M1 no "€"->E and name fixes need confident regime-consistent %DV, M2 confident %DV, M3 one DV regime per panel + tight tolerances, M4 unit tokens excluded + column read only if strictly better, M5 split refused for two products. Overseer re-run: labels 409 passed, vitest 18, typecheck clean; opencv dev 16/62 (14 + 2 hand-checked), diag 8/16, 0 wrong, 0 FP; none path dev 10 (+1). Developer: full pytest 2026 passed, 2 xfailed.
- QA re-review (Opus, 0c2871f535c6): PASS (qualified), review record fresh for code+tests. Lows documented in docs/m23-plan.md (contrived qualifier swallow, single-vote regime, test gaps); plan doc stale lines and cause statement fixed by the Overseer after review (docs only). M23 closed.

### M24 (better complete row extraction; local) — STOPPED at QA FAIL
- Start: M23 committed `69d001c`, clean. NEW: 11 user images (3 products) frozen as a held-out set before development (Overseer ground truth: 3 panels, 13 rows, 8 non-labels); developer used only the 18 development images.
| Task | Agent | Model | Reason |
|---|---|---|---|
| Loss inventory, variant row completion, fuzzy name repair, bracket/wrap fixes, tests | nutrition-developer (resumed) | opus | GLiDE live 7647396f8caf |
| Independent QA | qa | opus | GLiDE 0c2871f535c6 (cache), critical via data_corruption |
- Overseer-verified: dev 22(+2) -> 27/78 trusted correct, 0 wrong, 0 FP, servings 5/6, 127 OCR calls; held-out measured once: 8 -> 10/13, 0 wrong, 0/8 FP, servings 3/3. Labels 443 passed, vitest 18, typecheck clean; developer full pytest 2060 passed/2 xfailed. Phase C evidence: recognition of ~7 px print is the bottleneck (another engine not installed/tested).
- QA FAIL: H1 merge after in-place gating trusts a disputed value and erases the dispute (10x repro). Details in docs/m24-plan.md. No further cycle without user authorisation.
- M24 correction cycle (user-authorised; nutrition-developer/opus resumed): disputes computed from un-gated reads before gating/completion, completion only for undisputed keys from likely_label reads, crop disputes gate own panel and propagate, provenance flag `merged_from_variant:<transform>:psm<n>`, Chloride/Fluoride/Boron known names. Overseer re-run: labels 455, vitest 18, typecheck clean; dev 27/78, held-out 10/13, 0 wrong, 0 FP.
- QA re-review (Opus, 0c2871f535c6): PASS, review record fresh for code+tests. Lows documented in docs/m24-plan.md. M24 closed.

### M25 (lightweight OCR engine benchmark; local) — closed, NO-GO
- Start: M24 committed `686c217`, clean; no new images (29 = 18 development + 11 prior-evaluation; no untouched holdout). Thresholds fixed in docs/m25-plan.md before evaluation.
- User-approved dependencies: isolated venv .cache/m25-paddle-venv (system Python 3.12.3; paddlepaddle 3.3.1 CPU, paddleocr 3.7.0, paddlex 3.7.2; 1.2 GB) and one-time PP-OCRv5 mobile det/rec download (22 MB, .cache/m25-paddle-models); offline inference verified in a network namespace. Main project pyproject/uv.lock unchanged.
| Task | Agent | Model | Reason |
|---|---|---|---|
| PaddleOCR subprocess adapter, engine plumbing, benchmark harness, tests | nutrition-developer | sonnet | GLiDE live d65f4db151f1 |
| Independent QA | qa | opus | GLiDE live 0b81fde5a53f (critical via data_corruption) |
- Overseer clean benchmark: dev18 Tesseract 27/78 vs PaddleOCR 46/78 (D2 5->23/31, D3 5->2/22), 0 wrong, 0/12 FP, servings 5/6 vs 4/6, 53.1 s vs 639.6 s; prior-eval11 10/13 vs 12/13, 0 wrong, 0/8 FP, servings 3/3, 36.8 s vs 360.7 s; peak RSS ~0.13 vs ~3.5-3.6 GiB. NO-GO (criteria 3 and 4 fail); adapter internal to benchmark only, no CLI flag.
- QA PASS (labels 479 passed incl. real-model smoke), review record fresh for code+tests; residual lows documented. Doc runtime/memory figures corrected by the Overseer after review (docs only).

### M26 (selective PaddleOCR fallback, Tesseract-first hybrid; local) — closed, GO as opt-in
- Start: M25 committed `e853343`, clean; no new images (all 29 development/diagnostic); reused M25 PaddleOCR venv/models (no download). Frozen criteria (a)-(e) in docs/m26-plan.md before evaluation.
| Task | Agent | Model | Reason |
|---|---|---|---|
| Trigger policies, fail-closed combination, caps, benchmark policies, tests | nutrition-developer | opus | GLiDE live d65f4db151f1 (interrupted once by an API session limit; resumed) |
| Opt-in `--hybrid {off,t2}` CLI flag + unavailable warning + replaced obsolete "not exposed" test | Overseer (direct) | n/a | narrow, after GO |
| Independent QA | qa | opus | GLiDE live a7eea7ae276f (critical via data_corruption) |
- Overseer benchmark: dev p0 27/78 -> t2 33/78 (D2 5->11, D3 5->3), 0 wrong, 0/12 FP, servings 5/6, mean 3.0 -> 5.7 s, 4 Paddle reads, ~1.17 GB peak; prior-eval 10/13 unchanged (no trigger fired). GO on all frozen criteria. Labels 522 passed, vitest 18, typecheck clean; developer full pytest 2139 passed/2 xfailed.
- QA PASS (qualified), review record fresh for code+tests; doc p95/trigger wording/unavailable-signal corrected by the Overseer after review (docs only); residual lows documented.

### M27 (label-first product pipeline + eligibility gate; local) — STOPPED at QA FAIL
- Start: M26 committed `8805c28`, clean. Image set changed (Nature Made at 1500 px; Muscle Milk replaced by 4 new images whose only panel is a different variant). Product manifest/truth and eligibility rules fixed before evaluation (docs/m27-plan.md).
| Task | Agent | Model | Reason |
|---|---|---|---|
| Product CLI, ranking/crop, PaddleOCR primary extraction, eligibility gate, TS gate module (unwired), tests | nutrition-developer (resumed M26 agent) | opus | GLiDE live 78ff6daed48d |
| Independent QA | qa | opus | GLiDE live d28161889713 (critical via data_corruption) |
- Overseer re-run: 9/9 states, 0 false eligibility, 29/54 rows, 0 wrong, 198 s, 1.36 GB. Developer: labels 548, full pytest 2165 passed/2 xfailed, vitest 26, typecheck clean.
- QA FAIL: crop extension can import a neighbouring panel's serving size into a label_usable product (synthetic repro); medium flavor-check gaps; low TS seam gaps. No further cycle without user authorisation. Results + enforcement boundary added to docs/m27-plan.md by the Overseer (docs only).
- M27 correction cycle (user clarification: one panel per image; nutrition-developer/opus resumed, interrupted once by an API session limit): crop extension upward-only + strip refusals + multiple_panels_unsupported; variant check rework; TS gate hardening; image ownership flag; single-read trust measured and rejected (29 -> 29). Overseer re-run: 9/9 states, 29/54, 0 wrong; labels 575, vitest 33, typecheck clean; developer full pytest 2192 passed/2 xfailed.
- QA re-review (Opus, d28161889713): FAIL — D1 the flavor-phrase stripping on title lines creates false label_usable (synthetic repro). Stopped per user instruction (one cycle). Details in docs/m27-plan.md.
- M27 policy change (user): flavor / net-weight differences are non-blocking diagnostics, never eligibility reasons. Small policy edit made directly by the Overseer (product.py eligibility block + docstrings, test_labels_m27.py wrong-variant test rewritten as positive tests, one TS test example). Labels 581 passed; vitest m27+m20 33 passed; tsc clean. Re-run: 8 usable / 1 no_label, previous 29/54 unchanged, Muscle Milk 20/31 correct, 0 wrong. Sent to independent QA.
- M27 policy-change QA (Opus, e0a010ff2ea5): PASS; M27 closed. Cosmetic residual: stale variant_mismatch example in label-eligibility.ts:23 doc comment.
- M28 | nutrition-developer | sonnet | GLiDE 381a74737141: default 2 PaddleOCR reads + product-path glued-token split. Overseer audit + frozen rubric in docs/m28-plan.md; eval 50 -> 66/85, 0 wrong, states unchanged.
- M28 QA (Opus, db5c4e9c84bc): PASS (qualified); M28 closed. Lows: up to 4 Paddle calls/product when first label image unusable; weak byte-identity tests; read-2 error discards read 1; 2-read vs Tesseract case untested. Docs updated after review (QA section, OCR fragments removed).
- M29 T1 | nutrition-developer | sonnet | GLiDE 5e48eeee438a: Python name hints for 23 new registry ids + ingest_export.py (valuescope.label_ingest.v1 bundle). 57 m29 / 664 label tests passed.
- M29 T2 | nutrition-developer | opus | GLiDE e2d02f08682d (low model margin; opus kept for high-risk ranking path): registry ids, migration 0004 label_evidence, db/label-ingest.ts, label gate wired at read time into E1 metrics and E2 search. Worker 3711 passed, 1 failed (pre-existing secrets-scan on unchanged m20 fixture).
- M29 QA (Opus, f1b378c3d43c): FAIL. D1 medium-high: image_sha256 ownership ambiguity not enforced at ingest (within or across bundles). Lows: D2 exporter emits fabricated ocr provenance for non-usable states; D3 no full-replace mode / plan id naming; D4 misleading no_priced_products notice when price gated. Stopped for user authorisation per M29 prompt.
- M29 fix | nutrition-developer | sonnet | GLiDE fallback (http_401) 11c15a6c34d5: shared-image policy (ownership rule removed), exporter OCR provenance only when OCR ran, gated price notice text. M29 QA 2 (Opus, f1b378c3d43c): PASS; M29 closed. Lows: dead image_owners(), exporter reads/engine defaults, ungated notice text untested.
- M30 | platform-developer | opus | GLiDE 71e7d31ae51b: one local command (worker/scripts/label-pipeline.mjs + labels/label_pipeline.py): manifest -> product CLI -> exporter -> local D1 migrate/seed/real ingest -> wrangler dev --local metrics checks. Overseer real-model smoke: ok, 9 products (6 usable, 1 no_label, 2 no_safe_nutrients), 4m19s, 1.39 GB; repeat idempotent (0 written, 9 cache hits).
- M30 QA (Opus, 739434fe633e): FAIL. HIGH-1 PaddleOCR worker crash/never-ready/startup-timeout reported per product -> whole batch loses eligibility (violates C3). MEDIUM-2 partial/timeout-degraded results cached. Lows: wrangler still loads worker/.env into CLI env; npm update check (WRANGLER_HIDE_BANNER); single --ratio always exits 1; heuristic tmp cleanup, persist realpath, cache key lacks package versions. Stopped for user authorisation.
- M30 fix | platform-developer | opus (resumed; GLiDE f417fc244d35 picked sonnet, overridden: single authorised cycle, subtle infra-vs-genuine semantics): Paddle warm start + any Paddle infra signal -> exit 3 before D1; cache only complete reads; banner off, empty --env-file, single --ratio, realpath persist, cache key versions. Overseer: real run parity with pre-fix (4m40s, 1.39 GB); missing-models probe -> exit 3, sqlite byte-identical.
- M30 QA 2 (Opus, 739434fe633e): FAIL. MEDIUM-A Tesseract crop/variant read failures (pipeline.py:462-464, 509-510) swallowed -> degraded result exported and cached, can revoke eligibility (docs claim abort). Lows: wall-clock caps called deterministic; one repeatably failing product blocks the whole manifest and abort message lacks ASIN; missing hang/error-reply/crop-failure tests; 2 prune.test.ts timeouts under full-suite load (pass alone). Stopped per user instruction (no further automatic cycle).
- M30 fix 2 | platform-developer | opus (resumed): Tesseract crop/variant read failures and wall-clock caps -> incomplete-extraction abort (exit 3, ASIN named), never cached. M30 QA 3 (Opus, ce044faeb77f): PASS (qualified); M30 closed. Lows: deny-list classifier, test gaps, deterministic Tesseract failure blocks batch (liveness). Overseer fixed 2 stale doc lines after review (docs only).
- M31 | nutrition-developer opus (GLiDE 2d78635a3d4e) T-A: migration 0005 source_key, bundle v2, readLabelSourceKeys, count servings + sameBasis count identity; platform-developer opus (resumed, GLiDE e70093e2470c) T-B: ephemeral staging + cleanup, D1 source_key reuse, source_unavailable. M31 QA (Opus, 85fd02487101): PASS (qualified); M31 closed. Open mediums: source_key lacks importer identity; D1 reuse ignores _cacheable rule.
- M31 fix | platform-developer opus (resumed; GLiDE 16b2b3a83fba picked nutrition-developer sonnet with specialist margin 0.10, overridden for context): importer fingerprint in source_key, extraction_limited never exported/imported/cached/reused. M31 QA 2 (Opus, 97d9ea50a987): PASS (qualified); M31 closed. Lows: migrations not fingerprinted, stale docstring, test flag validation, deterministic limits retried every run.
- M32 | product-developer | opus | GLiDE 7110f442e771: manifest v2 (URL images), opt-in stdlib HTTPS acquisition (acquire.py: allow-list, vetted+pinned IPs, verified TLS, redirect re-validation, size/pixel/content caps), fetch_disabled/fetch_failed/limited_suppressed, limited-retry ledger, hidden replay transport. Overseer offline-replay real smoke: 10 products, 31 images 4.1 MB, outcomes = M31, 4m27s 1.38 GB; repeat all reused, no OCR, D1 unchanged; no URL/path in D1/summary.
- M32 QA (Opus, a4b77d59e289): FAIL. D1 medium: non-FetchError from malformed Content-Length (unicode digits / >4300 digits) or bad redirect Location (urljoin ValueError) escapes -> whole-batch exit 3. D2 medium: 30 s per-image wall clock not enforced during TLS handshake/status/headers/chunk lines (slow drip unbounded). Lows: no Content-Length == bytes check; first address only; ledger dir constrained only in mjs; e2e socket guard not proven in subprocesses. SSRF/egress/leakage/integration otherwise verified. Stopped for user authorisation.
- M32 fix | product-developer | opus | GLiDE c97631818e02 (user-authorised cycle): strict Content-Length, redirect_unsafe on malformed Location, per-image catch-all -> bad_response, Content-Length/bytes mismatch rejected, one absolute per-image deadline over handshake/send/every read and redirects (_Deadline socket wrapper); 29 new tests. M32 files 197 passed, M30+M31 75 passed.
- M32 QA 2 (Opus, GLiDE 9aa9578c11ff): PASS; M32 closed. Lows: chunked+matching Content-Length accepted and over-long body truncated by http.client (plan wording says rejected); Python --limited-ledger-dir unconstrained outside mjs; first vetted address only; e2e subprocess socket guard unproven; local write OSError labelled connect_failed. Limitation: real label images need product-detail acquisition (not authorised).
- M33 | Overseer: plan docs/m33-plan.md; frozen additive contracts SearchNutrientsResponse + ProductLabelView (GetProductResponse.label?). User decisions: name ValueScope, keep logo teal #1D9E75 in palette. T1 platform-developer sonnet (GLiDE 940360c4e7ca): /api/searches/{id}/nutrients + product label view. T2 frontend-developer opus (GLiDE c4ddb81ba4da picked sonnet with low model margin 0.08; overridden for high-complexity UI): public site, loopback-only fixture preview. Parallel (frozen contracts, disjoint paths).
- M33 | T1 follow-up (resumed): domain exports only (recordRows, measurementBasis, plausible) reused by label-view; M29 assertion restored; unmapped key prefix stripped. 191 worker tests, typecheck clean. T2 follow-up (resumed after rate limit): desktop filter panel above results, consumer copy sweep, product ASIN + key-measurement summary + collapsed breakdown. web: 326 tests, typecheck, build, build:preview OK. T2 ran git rm --cached once (index restored; verified empty). Overseer: .gitignore web/dist-preview/.
- M33 QA (Opus, GLiDE 616c916b39ee): PASS; M33 closed. Recorded over 46 source files (tool max 50; tests/docs/deleted files excluded from the hash list, all reviewed). Lows: nutrients route caps first 100 by product_id vs metrics order; Privacy mentions suggested recent searches (removed); empty-state wording assumes missing values; MetricSelect input lacks autocomplete=off/aria-autocomplete; preview nutrients skip plausibility.
- M34 | Overseer: plan docs/m34-plan.md; frozen additive SearchNutrientsResponse.consideredProducts/truncated. Palette keeps logo teal per M33 decision; site origin becomes one build setting (domain unconfirmed). R0 general-purpose sonnet (GLiDE 4602d0e71c63 said overseer/haiku; overridden: web research would bloat Overseer context, haiku too weak for regulatory verification): docs/m34-sources.md. T1 platform-developer sonnet (GLiDE 65122c68b03d picked nutrition-developer, low specialist margin; overridden: owns M33 files): nutrients population = metrics population. T2 frontend-developer queued after R0.
- M34 | R0 done (docs/m34-sources.md: A 56/6, B 23/4, C 24/3 verified/unverified; eCFR and ODS unreadable). T1 done (5 files, 60 tests). T2 frontend-developer opus (GLiDE 99f128680623 picked sonnet; overridden, content accuracy): lows L1-L5, 10 draft articles, trust pages, SEO/sitemap/robots/noindex, polish; web 417 tests, both builds. Overseer: docs/launch-checklist.md. B15 finding: Amazon licence forbids storing/caching product images.
- M34 QA (Opus, GLiDE 770110396256): FAIL. HIGH: Privacy (ContentPages.tsx:122) says the site never shows other visitors' searches, but CapacityPanel shows recent completed searches from recent_queries (public /api/recent-queries); the M33 L2 finding was itself wrong and the new test encodes it. Lows: 'salted hash' only with IP_HASH_SALT; missing_* copy omits trace, nutrition_pending copy wrong for label path; 5 unsourced/loose article sentences; consideredProducts from COUNT vs population from join. Stopped for user authorisation.
- M34 fix (user-authorised; decision: remove public recent-search suggestions). Overseer: contract comments (CapacityNotice.suggestions always [], RecentQueriesResponse deprecated); audit: search ids 72 random bits, exposure only via capacity suggestions + /api/recent-queries. GLiDE 7e88e25eed6b platform-developer sonnet (resumed): route removal, empty suggestions, count from product set. GLiDE c48432f62926 frontend-developer opus (resumed): UI removal, accurate Privacy, copy + 5 article fixes. Parallel, disjoint paths.
- M34 fix | both agents done (web 418 tests + builds; worker http 282/283, the failure = admin-auth structural scan: M33 label-view.ts imported providers/nutrition). Overseer trivial fix: metric-ranking re-exports rowsToDatums, label-view imports from domain; admin-auth+m33+m34 88 passed, typecheck clean. Checklist: privacy smoke + accuracy lines.
- M34 QA 2 (Opus, GLiDE 3ae85d606f19): PASS; M34 closed. Recorded over 47 source/doc files (tests excluded, tool max 50). Low: nutrient-ratios.ts:69 'usually in milligrams per serving' unsourced. Not re-run: full worker suite outside test/workers/http.
- M35 | Overseer: plan docs/m35-deployment-plan.md; decision A website-first without D1 (VALUESCOPE_MODE, fail closed when DB absent), production config wrangler.production.jsonc (no D1/queues/crons/routes, workers_dev false). T1 platform-developer sonnet (GLiDE 8715e9ae74d2). T2 frontend-developer sonnet (GLiDE 52994d00dfec picked haiku; overridden: privacy copy had M34 HIGH failure). Parallel, disjoint paths.
- M35 | T1 done (website-first.ts, wrangler.production.jsonc, 25 new tests; dry-run denied by settings deny rule, not worked around). T2 done (web 420 tests, _headers, privacy/capacity copy). Overseer: local wrangler dev rehearsal (all routes as specified, _headers applied, no synthetic strings); deployment plan A-N + owner-action table.
- M35 QA (Opus, GLiDE 92dbe31b3543): FAIL. MEDIUM: /search capacity panel renders the shared 429 envelope message 'Saved results can still be viewed' (SearchPage.tsx:151 -> CapacityPanel.tsx:27), contradicting website-first copy and plan §J. Lows: plan says 400/413/415 (no 415); audit count 12 vs 11 review items; §M misses 2 Privacy markers (ContentPages.tsx:128,131); no fetch test with explicit website_first + DB present. Wider worker run: 3 failures from committed code, 2 introduced by M33 (contracts metrics.ts 'USDA/OFF' token vs boundary test; real-profiles fixture deleted but worker guard tests remain), 1 known since M29 (m20 fixture hash). Overseer stopped QA's leftover local wrangler dev. Stopped for user authorisation.
- M35 fix (user-authorised): GLiDE 6e5494804c62 frontend-developer sonnet (resumed): suppress 429 message for scraping_disabled, rendered-page check. GLiDE 0f9c35556f7c platform-developer sonnet (resumed): contracts comment token, orphaned real-profiles tests, explicit website_first + throwing DB test, full worker run. Overseer FIX 3: plan doc 415 removed, review count 11 verified (12th grep hit = types.ts), Privacy salt + retention rows added, Terms legal rows itemised, §J UI statement corrected.
- M35 fix | frontend done (SearchPage suppresses API message for scraping_disabled; real-429 regression test; rendered page 1280/390, DOM 0 'Saved results'; web 421 tests). platform done (contracts comment neutral; real-profiles-fixture drift case removed, engine cases kept; explicit website_first + throwing DB test; source-scan fixes; full worker suite 3840 passed / 1 failed = baseline m20 secrets / 7 skipped; prune.test timeout flake once). Overseer: replaced new Date().getTime() workaround with SYSTEM_CLOCK exported from compose.ts (scan intent kept); plan §E/rehearsal updated; no leftover workerd.
- M35 QA 2 (Opus, GLiDE 923f4ad48a36): PASS; M35 closed (NOT deployed). Lows: plan §M Contact row says ~l.152 (actual 158); SYSTEM_CLOCK insertion displaced buildAppDeps JSDoc; explicit-DB Proxy test covers scheduled not queue. Full worker suite 3840 passed / 1 failed (baseline m20 secrets hash, untouched) / 7 skipped; web 421 passed.
- 2026-10-20 | Owner (not an agent) ran M35 §B dry-run and §2 'wrangler deploy --config wrangler.production.jsonc': Worker 'valuescope' exists in Cloudflare, workers_dev/preview_urls false, no routes, so not publicly reachable. §3 (attach valuescope.shop) deferred by owner until after M36.
- M36 | Overseer: plan docs/m36-plan.md; contact delivery = Cloudflare Email Service send_email binding (verified destination, free per CF docs read 2026-10-20), fail closed when absent; frozen ContactRequest/ContactAcceptedResponse/ContactStatusResponse; plan §M l.152->158. T1 platform-developer sonnet (GLiDE a97fa90fce7f). T2 frontend-developer opus (GLiDE c4ddb81ba4da picked sonnet, low model margin; overridden: article/legal wording accuracy history). Parallel, disjoint.
- M36 | T1 done (contact.ts, routes both modes, website-first 429 wording, lows; worker full 3868 passed / 1 failed baseline m20). T2 done (ContactForm fails closed, privacy contact section, Category A markers: Contact + Affiliate ranking removed, mailbox retention added -> 9 Owner / 9 Legal; 11 article flags resolved; web 448 tests, builds). Overseer: docs/m36-owner-actions.md (A/B/C + contact activation), m35 §M superseded pointer.
- M36 QA (Opus, GLiDE 5eef43a4f3b3): PASS; M36 closed (nothing activated or deployed). Lows: to:undefined reliance (CF send-bindings page read 2026-10-20 states the configured destination_address is used when to is null/undefined; quote not copied into owner-actions); email allows non-CR/LF control chars; 8 KiB byte cap vs 5000-char non-ASCII messages (honest 413); blend sentence relies on A2.3 + unsourced 'on the panel'. Missing tests: buildHttpDeps CONTACT_EMAIL wiring, CR/LF in name. Worker full 3868 passed / 1 failed baseline m20 / 7 skipped; web 448 passed.
- M37 | Overseer: plan+synthesis docs/m37-legal-editorial-review.md (B1-B9, NC/VA analysis, B4 retention + manual enforcement, B5, B6 summary, C1-C8 wording, editorial). R-legal general-purpose opus (GLiDE 580be5e79db9 said overseer; overridden: context cost, legal accuracy): docs/m37-legal-sources.md (37 entries, U1-U11, N1-N9; SB 1022 not enacted). R-editorial general-purpose sonnet (GLiDE 4602d0e71c63 overseer/haiku; overridden): docs/m37-editorial-verification.md (72 statements: 62 ok, 10 corrections; 101.105 absent from current Title 21 - Overseer verified via eCFR structure API). A-B6 data-developer sonnet (GLiDE 0b76a51904ef haiku; raised): docs/m37-b6-retention-audit.md. T-web frontend-developer sonnet (GLiDE a340cc90c7d4). Cloudflare privacy URL verified by Overseer.
- M37 | T-web done (publication.ts PUBLICATION_DATE=null, C1-C8 + B3 applied, 11 article corrections, markers 5 Owner / 10 Legal, web 468 tests). Overseer: fixed absolute 'only third party' Privacy claim (retailer image servers in future release); m37 doc state/checklist/GO-NO-GO; m36-owner-actions M37 pointer.
- M37 QA (Opus, GLiDE 0da1e2eb33f7): PASS (qualified); M37 closed, NOT legal sign-off. Open MEDIUM (fix before publication): D1 Privacy l.148 'Cloudflare is the only third party' false once contact delivery is activated (operator mailbox provider receives messages; Overseer-introduced wording); D2 same paragraph omits search text sent to server. Lows: D3 'sets no cookies' vs possible Cloudflare bot cookies; D4 SB 757/HB 462 threshold claim unsupported (L11); D5 B6 audit line numbers off by 1-4; D6 'Last updated' date beside effective-date text; D7 rights requests route only to contact form (inactive) - make activation a launch condition; D8 test name overclaims banner check. QA recollection disputes 101.105 absence; Overseer eCFR structure API check (2025-10-01) lists 101.7/101.12/101.36 and no 101.105.
- M37 fix | Overseer: Privacy categories paragraph now covers search text and mailbox provider (no 'only third party'); 'ValueScope's own code sets no cookies'. Haiku re-check (GLiDE 8cf8e75ed5e4): items 1-5 PASS, verdict FAIL on item 6 - flagged owner-approved operator identity (B1/B2, already Opus-reviewed) because the Overseer brief wrongly scoped 'git diff' vs HEAD as Privacy-only. Stopped for user decision.
- M37 owner decision: no operator name/location on the site. Overseer removed name+state from About/Privacy/Terms (brand-only wording), dropped About Owner marker (4 Owner / 10 Legal), tests now assert absence on all public pages; m34/site marker lists drop /about. web view 285 passed; dist clean.
- M37 re-check (Haiku, GLiDE 8cf8e75ed5e4, low-risk mechanical): PASS on identity removal + privacy fixes; view 285 passed; dist grep clean.
- M37 redaction (owner request): operator name replaced with 'the operator' in docs/m37-legal-sources.md and docs/m37-legal-editorial-review.md; workers.dev account subdomain in docs/m10-staging-evidence.md replaced with <account-subdomain>; m37-legal test guard now uses SHA-256 token hashes (node:crypto shim added). Repo-wide scan clean (excluding .git, node_modules, .cache, practice-images). view 285 passed. No QA run (doc/test redaction only).
- M37 redaction QA (Haiku, GLiDE abb940e41685): BLOCKED (partial). Checks 1,2,4-7 pass (no identifiers in tree/public assets/dist; tsc clean; 106 tests; markers 4/10). Check 3 hash-to-word correspondence unobserved: QA guard blocks node/printf/sha256sum. Low-medium: m37-legal-editorial-review l.98/171/177 still propose publishing the state; decision block supersedes only B1/B2. Guard limits: main textContent on 8 paths only; Unicode look-alikes, glued names. Stopped for owner.
- M37 doc correction (owner-authorised): m37-legal-editorial-review decision block now states the final publication policy (brand-only; no name, address or state; further disclosure open for counsel) and lists superseded lines ~14, 98, 171, 177, 215, 250. No code/test/marker changes; no QA per owner.
- M38 | Overseer: plan + verified Gmail facts (docs/m38-publication-readiness.md); D4 threshold overstatement fixed in m37 review+sources; D5 audit line refs fixed (scheduled.ts:7/53, prune.ts:23-25). T1 platform-developer sonnet (GLiDE efe9e82fc9da): tools/gmail-retention + docs/m38-gmail-retention.md. T2 frontend-developer sonnet (GLiDE 7ac62af597b3): privacy activated/inactive wording, D6, D8, identity guard expansion.
- M38 | T1 done (tools/gmail-retention: retention.js pure UTC calendar logic, Code.gs adapter DRY_RUN default, 20 node tests pass; docs/m38-gmail-retention.md). T2 done (privacy conditional Gmail wording, Draft last revised label, D8 banner test, guard over 19 routes + meta + dist with NFKD; web 473 passed, build ok). Overseer: m34-sources erratum, m38 readiness privacy + GO/NO-GO.
- M38 QA (Opus, GLiDE a976e9fb3370): PASS; M38 closed (nothing activated; not legal sign-off). QA could not run node (guard); Overseer ran node --test tools/gmail-retention: see closeout. Lows: L1 Code.gs top-level RET_ may hit load-order ReferenceError in Apps Script (fails safe); L2 read-phase throw unhandled (no summary) vs guide claim; L3 README bare-dir node command; L4 readiness doc contains an operator-location clue (owner judgement). Test gaps: read-phase throw, null facts, mid-read mail; weak no-auto-call test.
- M39 | Overseer: removed operator-location ties from m37/m38 docs (home state withheld; superseded public drafts -> [state withheld]; N4 generic home-state filing); statute analysis kept in register. T1 platform-developer sonnet resumed (GLiDE 5ef2959e92ca): Gmail L1-L3 + tests.
- M39 | T1 done (Code.gs lazy ret_(), read-phase try/catch -> error summary phase read + throw, abort-on-accessor-error, README glob; 26/26). Overseer: docs/m39-publication-signoff.md; validation gmail 26/26, web tsc+build+473 tests, identity scan clean.
- M39 QA (Opus, GLiDE abfe5628bff0): FAIL on anonymisation (docs only, nothing public): remaining operator-location clues in m37-legal-sources (l.100, N4, l.107/135/157), editorial-review l.92/251 and agent-log l.486; signoff l.23 overclaims. Gmail L1-L3 PASS (node tests not runnable by QA guard). Lows: repeated unreadable thread blocks runs (guide note); time-budget stop reported phase 'trash'. History (5ff5c18 and earlier) still contains the original wording. Stopped for owner authorisation.
- M39 fix (owner-authorised): removed remaining operator-location clues (m37-legal-sources l.100, L18 row, l.135, l.157, N4; editorial-review l.92/251; agent-log wording); signoff L4 row corrected; guide note on repeated read errors.
- M39 re-check (Haiku, GLiDE ea7d183ab123): FAIL - m37-legal-sources jurisdiction heading 'analysed at the owner's request' still implies the operator's state (same phrasing in the header line). Other items pass. Stopped for owner.
- M39 fix 2 (owner-authorised): m37-legal-sources header l.4 and heading l.132 reworded to 'within the M37 research scope; statute research only'.
- M39 re-check 2 (Haiku, GLiDE ea7d183ab123): PASS on anonymisation docs. M39 closed: Gmail fixes passed Opus QA abfe5628bff0 (FAIL was docs-only); anonymisation corrected under owner authorisation and re-checked.
- M40 | Overseer: eCFR hierarchy verified via structure API (101.7/101.9 subpart A, 101.36 subpart C; ecfr.gov bot-blocks scripted HTTP); docs/m40-legal-drafts.md (C1-C8 [F]/[J], C7 L1-L3 and G1-G3 incl. home-state privacy conflict); signoff M40 section (editorial approved). T-web frontend-developer haiku (GLiDE 52994d00dfec; mechanical placements specified by Overseer): article banners removed, eCFR sources, tests.
- M40 | T-web done (article banners -> 'Last revised', eCFR sources on 9 articles incl. VM both 101.9+101.36, prose hash-locked; web 498 passed, build ok).
- M40 QA (Opus, GLiDE 0e0781088a47): PASS; M40 closed (not legal sign-off/launch approval). Lows: serving-sizes could also cite 101.9 (supplement-forms 101.7, nutrient-ratios 101.9 optional); package-quantity metric+US claim is guide-only beside 101.7 cite; m40 C2 legal-hold phrase should be tagged [J] inline; C1 could mention browser localStorage.
- M41 | T-web frontend-developer haiku (GLiDE d63c35bbd85f): apply C1-C8/L1/G1 to Privacy+Terms, markers Owner 4->1 Legal 10->8, tests. Agent ESCALATEd correctly on an Overseer storage sentence ('stays empty' not provable); Overseer replaced it with 'updated only when you rank the results of a finished search'. Overseer: docs/m41-legal-closeout.md, signoff M41 pointer.
- M41 QA (Opus, GLiDE 89cb77878b24): PASS; M41 closed (not legal sign-off/launch approval). Lows: storage paragraph repeats the local-storage sentence (kept for an old test string); 'updated only when you rank' also fires on link-initiated ranking and before the request succeeds.
- M42 | Overseer direct (small text edits; no agent start): Privacy storage timing/ranked-pair wording, search switched-off bullet, clean-up-inactive line, rights 'as required by applicable law'; M42 tests; B6 audit §8 data classes + proposed future text; docs/m42-publication-closeout.md. Web 505 passed, typecheck ok, build ok.
- M42 QA (Opus, GLiDE 89cb77878b24): PASS; M42 closed (not legal sign-off/publication authorisation). Lows: no test asserts the list is written when ranking fails (true by code order); in website-first no ranking starts so the list is never written (wording still accurate); 'only the two nutrients are sent' omits direction/limit/search id (about the stored list; acceptable).
- Contact verified-recipient prep (2026-10-21) | Overseer direct: worker/wrangler.production.contact.example.jsonc (placeholder recipient, sender contact@valuescope.shop), .gitignore private copy, config tests, m36 owner-actions update (CF docs conflict: pricing/limits allow routing-domain verified sends; send-bindings says onboarded sender). wrangler types parse ok (no dry-run: denied). No independent QA run.
- Contact live-test harness (2026-10-21) | platform-developer sonnet (GLiDE 8715e9ae74d2): worker/src/contact-test.ts (token-gated /health + /api/contact over real handleContact/binding, sanitized cfErrorCode, 5-send isolate cap), wrangler.contact-test.example.jsonc, tests; Overseer docs/contact-live-test-plan.md. 49 tests passed, typecheck ok, wrangler types ok, esbuild bundle 14.8 kB (5 inputs). QA Sonnet (6d0c51372b60; security hazard dropped: worst case is mail to the owner's own verified inbox): PASS. Lows: plan lacks 'wrangler delete --name' fallback; cap/cfErrorCode visible to authorized callers only.
- Contact send diagnostic (2026-10-21) | platform-developer sonnet (GLiDE a97fa90fce7f): allowlist-only `diagnoseSendError` (errorName / E_ errorCode / fixed classification / fixed keywords) added to the 503 body of the temporary harness; Overseer moved it to worker/src/contact-test-diagnostic.ts (unit-tsconfig typecheck fix) and tightened the not_entitled regex; plan steps J-Q added. Local emulator probe: handler's `to: undefined` throws TypeError (hypothesis for the live 503). Production handler unchanged.
- Contact send diagnostic QA (Sonnet, GLiDE 1ddb4fa1202c): PASS (fresh). Low: CODE_IN_TEXT_RE could return an all-caps `E_…` address local part from message text (left as is; a fix needs a new review). Info: step K diff prints the destination to the owner's terminal only. Not deployment or send authorisation.
- Contact explicit-recipient fix (2026-10-21) | platform-developer sonnet (GLiDE 8715e9ae74d2): harness `to` from private var CONTACT_TEST_TO (validated; never from the request), outgoing message rebuilt from an allowlist (no cc/bcc/headers; emulator does not check cc), diagnostic codes only from structured `code` (documented list or "unlisted"), health adds recipientConfigured, new `contact-emulator` vitest project on the real local send_email emulation (+ typecheck wiring in worker/package.json). Production handler unchanged (still `to: undefined`; a production fix is a separate decision).
- Contact explicit-recipient QA (Sonnet, GLiDE b8f28b2da9e1): PASS (fresh). Low: recipient_not_configured also reports cfErrorCode "unknown" (classification distinguishes it). Info: emulator test has cosmetic workerd stderr noise. Not deployment or send authorisation.
- Contact retry (2026-10-21) | Overseer ran steps M-N after owner K-authorisation and owner deploy: health 404 / 200 recipientConfigured:true; one POST 202 accepted. Delivery check and cleanup pending (owner).
- Production contact explicit recipient (2026-10-21) | platform-developer sonnet (GLiDE a97fa90fce7f): `contactTransportFrom(binding, CONTACT_TO_ADDRESS)` with strict single-address validation; outgoing message exactly {to, from (fixed), replyTo, subject, text}; fail closed when binding or recipient missing/invalid; website-first and full-mode wiring; production contact example adds the placeholder var; config, handler and emulator regression tests. Overseer: activation guide, publication checklist, live-test result (delivered). Not deployed.
- Production contact QA (Sonnet, GLiDE adac00b4b98e): PASS (fresh). Lows: historical "still sends to: undefined" line in the live-test plan (superseded below it); step-4 diff prints the address to the owner's terminal only. Not deployment or publication authorisation.
- M43 deployment readiness (2026-10-22) | Overseer direct (docs only): docs/m43-deployment-readiness.md (audit, contact readiness, local wrangler dev rehearsal of both production configs, proposed post-activation Privacy wording, GO/NO-GO, owner runbook); retention marked owner-confirmed active in m38/m42/m36. No code changed.
- M43 QA (Sonnet, GLiDE c96dc94ec402): PASS (qualified); finding: rollback build would republish the stale "clean-up not running yet" sentence; temp-Worker delete should confirm the prompt. Fixed in the runbook (two builds, interim wording, domain-removal fallback); re-check (Sonnet, GLiDE ea7d183ab123): PASS (fresh). Open nits: step 2 does not spell out editing l.128 before the rollback build, and the dist greps are not repeated for the rollback build. Not deployment, publication or legal authorisation.

## M44 minimum viable public launch preparation (2026-10-25, local only)
Overseer edited the public copy directly: wording decisions, owner-approved direction.
- Removed draft banners, all `[LEGAL REVIEW]`/`[OWNER REVIEW]` markers and the inactive Amazon template.
- Privacy contact and retention text is state-independent and present tense, so one build serves launch and rollback.
- Homepage, About and Methodology are reframed as educational, with ranking "being developed". The `/search` nav links
  are removed.
- Created the private `worker/wrangler.production.contact.jsonc` from the example. The verified recipient was copied
  from the test config by script and never printed. The file is gitignored, mode 600, and its recipient equals
  `destination_address`.
- New runbook: `docs/m44-launch-runbook.md`.

| Task | Agent | Model | Reason / result |
|---|---|---|---|
| Update web tests to the new invariants | frontend-developer | sonnet (GLiDE haiku, model confidence 0.24, overridden: inverted invariants need judgement) | 36 failing tests went to 507/507; 5 test files changed |
| QA, content + tests + runbook | qa | sonnet (GLiDE key 96556090cb07, risk raised to high) | FAIL: the runbook date grep would never match (backticks). Low: search/compare meta descriptions, 404 search link, test-title typo. All fixed. |
| QA re-check of the fixes | qa | sonnet | PASS. It noted the Learn index "start a search" link, then fixed. |
| Mechanical re-check of the last fix | qa | haiku (GLiDE key 5e8423b1a83f, risk low) | PASS; both keys recorded and checked fresh |

Verification:
- web: typecheck OK, 507/507 tests, build OK;
- dist: no emails, workers.dev, localhost, example.invalid, markers, "Amazon Associate" or source maps; sitemap 18; robots
  correct;
- local `wrangler dev`: the private contact config gives `/api/contact` available:true, binding-free gives false; pages
  200, `/api/recent-queries` 404, security headers present.
- Worker code is unchanged; the full worker suite was not re-run, and its M20 baseline is unchanged.
