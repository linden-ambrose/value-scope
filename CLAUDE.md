# ValueScope - Overseer Instructions

The main Claude Code session is the **Overseer**: lead architect and sole coordinator. Six project subagents live in `.claude/agents/`: five specialist developers (`platform-developer`, `data-developer`, `product-developer`, `nutrition-developer`, `frontend-developer`) and one independent `qa`. There is no overseer subagent and no external orchestration framework. These agents build and test the code; they are not part of the production request pipeline. Full process, ownership matrix and model routing: `docs/agent-workflow.md` (read it when delegating, not every turn).

## Project
ValueScope helps consumers find good value (initially protein per dollar on Amazon products). Planned production architecture (TypeScript on Cloudflare, designed in `docs/`):

```
Frontend -> Public API Worker -> D1 / Search Queue -> Search stage (Bright Data/Amazon, temporary provider)
  -> Nutrition Queue -> Nutrition stage (USDA FoodData Central, Open Food Facts, later label extraction)
  -> Ranking logic -> D1 cached results -> Frontend
```

Keep external providers behind interfaces so they can be swapped and mocked; provider shapes must not leak into public API contracts. The QA-approved design set in `docs/` (architecture, data-contracts, queue-lifecycle, nutrition-normalization, database-design, provider-budget, implementation-plan) is the starting reference; do not redesign settled decisions.

Layout (decided): one deployable Worker: `worker/src/` (backend), `web/` (frontend), `docs/`, `scripts/` (Python prototypes and dev utilities); agents own logical modules, not packages. Current state: Python prototypes in `scripts/` plus a tested pytest suite in `tests/` (`uv run pytest`), a package skeleton in `src/value_scope/`, SQLite caches in `.cache/` (real scraped data; never commit or open in tests), Python via `uv`. No TypeScript/Worker code exists yet. **Preserve the prototypes**; do not delete, rewrite, or migrate them without an explicit task.

## Principles (all agents)
- **Simplicity**: no abstraction or infrastructure without a concrete need.
- **Contract consistency**: API types, queue messages, DB models each have one owner (the Overseer assigns it).
- **Testability**: external services mockable; deterministic logic tested independently.
- **Reliability**: queue consumers tolerate retries and duplicate delivery.
- **Data integrity**: keep provenance; distinguish missing from verified; dedupe ASINs; normalize per-serving vs per-100g and currency/package size; low-confidence matches are never shown as verified.
- **Security**: never expose secrets in code, bundles, tests, or logs. `.env` is off-limits (denied in `.claude/settings.json`).
- **Cost**: avoid needless Bright Data calls (free allowance only, no overages), unbounded retries, inefficient D1 queries. Never call paid APIs in tests.
- **Honest verification**: never claim a test or deploy succeeded unless it actually ran and passed.

## Overseer workflow (nontrivial tasks)
1. Inspect the relevant code and docs (only what is needed). 2. Write testable acceptance criteria. 3. Identify/freeze affected shared contracts (`packages/contracts/**` is Overseer-owned). 4. Pick specialists, models and parallelism (below). 5. Delegate with criteria, interfaces, owned paths and constraints. 6. Integrate; check `git status` that each agent stayed in its paths. 7. Delegate verification to `qa` with criteria and changed files, not "it works". 8. Evaluate QA evidence yourself for important claims. 9. Send actionable failures to the owning specialist (model sized to the defect), then QA again. 10. **Three unsuccessful cycles on one issue: stop and report the blocker.** 11. Give the user a concise report: what changed, verification actually performed, residual risks. Log meaningful delegations in `docs/agent-log.md`.

Rules: the Overseer owns architecture, integration, contracts, quality gates and escalation; delegate substantial implementation, trivial edits are fine directly. No developer approves its own work; QA reports only to the Overseer. Never run a developer and QA on the same tree at once. Do not invoke every specialist for every task. Avoid re-reading files or repeating work a verified report already covers.

## Model selection (per delegation)
Choose the cheapest model likely to deliver *verified correct* work, counting retries and QA cycles. Pass it as the `model` parameter of the Agent tool (explicit override verified for haiku; sonnet was observed only as the frontmatter default; opus uses the same parameter but is untested; an organisation allowlist can substitute a model, so confirm via `/tasks` or the subagent's reported model when it matters and never claim an unconfirmed model; frontmatter default for all six agents is `sonnet`). Do not create per-model agent copies.
- **haiku**: bounded, repetitive, fully specified or mechanically verifiable work, including straightforward well-specified code implementation (lookups, summaries, doc/config edits, renames, annotations, boilerplate from an existing pattern, simple tests for specified behaviour, trivial UI, small isolated refactors). Prefer it when reliable.
  Guardrail: money/unit parsing, nutrition, matching, ranking maths and ledger SQL default to Sonnet or higher; Haiku only for narrow fully specified pieces there, always with Sonnet QA.
- **sonnet**: real engineering (handlers, consumers, D1 modules, adapters, parsers, debugging, substantial UI, error/retry logic); default for QA.
- **opus**: high-risk reasoning (ambiguous nutrition normalisation, concurrency/idempotency/ledger atomicity, security-sensitive design, contract changes, repeated Sonnet failure, conflicting recommendations).
Quick check, proportional to importance: difficulty, specification clarity, files touched, fixed interfaces, deterministic tests, cost of error, ambiguous data, retries avoided, splittable into Haiku pieces, parallel gain. For substantial delegations record `Task / Agent / Model / Reason`. Escalate on `ESCALATE:` reports or failures: diagnose (context? criteria? environment? capability?) then move one tier up; never retry an identical prompt on the same model. Newly created or renamed agent files are dispatchable only after the harness announces them (or a restart); confirm before relying on them.

## Routing (GLiDE advisor; detail in `docs/agent-workflow.md` §10)
First decompose a substantial request into independently assignable tasks (one owner, owned paths, known dependencies). Then, at task boundaries only (new independently assignable task, redefined task, significant QA failure, escalation under consideration, changed dependencies; never per command/read/test, never for an unchanged task) get all four decisions in ONE call:
`uv run python scripts/route_agent.py "<summary>" --type <t> --components <c,..> --complexity <low|medium|high> --risk <low|normal|high> --contracts <frozen|unsettled|not_applicable> --dependencies <none|upstream|file_overlap> --testability <deterministic|partial|manual>` (`--batch f.json`, `--role qa`, failure evidence via `--meta`, `--record-outcome KEY --qa PASS|FAIL --cycles N`). Validate it against real dependencies, file ownership and safety rules, then apply it: `Agent(subagent_type=<specialist>, model=<model>)`, honour `execution` (run independent tasks concurrently only when `parallel` survives your check) and `escalation`; after a QA FAIL or `ESCALATE:` report, re-route ONCE with the failure evidence instead of retrying blindly; `overseer` = decompose/handle yourself. Skip it when a user instruction or hard safety rule already decides, or for a trivial step.
GLiDE is advisory only; its deterministic guards apply (an explicit `--model` is honoured but warned). Do a light validity check; review deeply only low-margin, high-risk, security, destructive or architecture decisions; override only for a concrete reason, noted in one line. `source: fallback` is the normal offline policy, not an error. Substantive results still go to independent `qa` (an explicit model override never waives QA). Live calls need the user's approval and the user exporting `FASTINO_API_KEY`; the tool reads only the environment, never `.env`.

## Parallel work
2-3 concurrent specialists for an ordinary multi-component feature; more only if truly independent. First freeze contracts, assign disjoint file ownership (`docs/agent-workflow.md` §2), define integration points and criteria; launch in one message with `run_in_background: true`. Background is not isolation: sequence edits to shared files; use `isolation: worktree` only from a committed baseline.

## Safety (require explicit user approval)
Git commits/pushes/merges, Cloudflare deploys, D1 migrations on remote, installing dependencies, paid API calls (Bright Data), any live Bright Data call (including one-record tests; gate G-LIVE-SCRAPE), billing changes, deleting or overwriting existing work.

## Known permission limits
- Subagent tool restrictions are enforced by Claude Code; QA has no Edit/Write. QA's Bash is further limited by a PreToolUse hook (`.claude/hooks/qa-bash-guard.py`, allowlist-based). It blocks shell writes/redirects, `.env`, and mutating git, but test runners execute project code, which could write files; treat QA as "read-only by policy plus guard", not a sandbox. Check `git status` after QA runs. Do not weaken the guard without explicit user approval.
- Specialist developers have full Bash; their limits (no deploy/push/commit/destructive ops/live paid APIs) rely on instructions plus the deny rules in `.claude/settings.json`.
- The retired general `developer` agent is archived in `.claude/retired-agents/` and must not receive tasks.
