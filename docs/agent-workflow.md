# ValueScope development agent system

These agents BUILD, TEST and MAINTAIN the code. They are not part of the production Worker pipeline. Native Claude Code subagents only (`.claude/agents/`); no external orchestration framework.

## 1. Roles and hierarchy

```
User
 └─ Overseer  (main Claude Code session; sole coordinator)
      ├─ platform-developer   ┐
      ├─ data-developer       │ implementers - direct subagents of the Overseer,
      ├─ product-developer    │ never manage each other, cannot approve their own work
      ├─ nutrition-developer  │
      ├─ frontend-developer   ┘
      └─ qa                     independent verifier, read-only (Bash guard hook); reports ONLY to the Overseer
```

- Subagents have no `Agent` tool (their `tools` lists omit it), so they cannot spawn further agents.
- The old general `developer` agent is **retired** (kept for reference in `.claude/retired-agents/developer.md`, outside the discovery path). Never delegate to it.
- Use only the specialists a task needs. Do not invoke all of them.

## 2. File ownership

Paths follow the approved single-Worker layout in `docs/implementation-plan.md` §2 (decided by the user 2026-10-09: no multi-package migration). Agents own *logical module boundaries* inside that one Worker; separate agents do not imply separate packages or deployment units. Top level: `worker/src/` (backend modules), `web/` (frontend), `docs/`, `scripts/` (Python prototypes and development utilities). The only shared package is `packages/contracts` from the approved design.

| Owner | Owns |
|---|---|
| **Overseer** | `packages/contracts/**` (shared + public types, enum arrays), `worker/src/internal/**` (internal types: provider interfaces, queue messages, rows, jobs; specialists propose, Overseer approves), `docs/**`, `CLAUDE.md`, `.claude/**`, root configs (`package.json`, `tsconfig.base.json`), `.gitignore`, `worker/package.json`, `worker/tsconfig*`, cross-owner `worker/test/integration/**` and `worker/test/contract/**`, integration |
| **platform-developer** | `worker/wrangler.jsonc`, `worker/src/index.ts`, `api/`, `search/`, `nutrition/`, `ranking/` (handlers/orchestration only), `maintenance/`, `config/`, `log/` and their tests |
| **data-developer** | `worker/migrations/**`, `worker/src/db/**`, `domain/freshness*`, budget ledger statements and their tests |
| **product-developer** | `worker/src/providers/search/**`, `domain/{identity,gtin,query,pagination,price}*` (GTIN normalisation lives with identity; `price*` extracts prices and uses nutrition's `number*` parser, a declared dependency) and tests/fixtures |
| **nutrition-developer** | `worker/src/providers/nutrition/**`, `domain/{nutrition,matching,ranking,units,packaging,number}*` and tests/fixtures |
| **frontend-developer** | `web/**` |
| **scripts/** | Python prototypes (`scripts/*.py`, `tests/`, `src/value_scope/`): no specialist owns them; changes need an explicit Overseer task. Development utilities (e.g. `scripts/route_agent.py`, the Fastino GLiDE advisor prototype): Overseer-owned, not part of any deployable |
| **qa** | nothing (read-only); may only run tests/lint/type-check via the guarded Bash |

Rules: an owner's unit tests live in `worker/test/unit/<module>/`, fixtures in `worker/test/fixtures/<platform|data|product|nutrition>/` (the data agent's db fixtures use `fixtures/data/`); integration and contract tests that span owners belong to the Overseer, who may assign the writing of them to one specialist for a task. `web/` build output into the worker assets directory is produced by the frontend build and is not hand-edited. Orchestration vs domain: `worker/src/{search,nutrition,ranking}/` is glue (queue handler, calls domain/providers/db, persists status) owned by platform; the maths, parsing, matching and provider adapters it calls live in `domain/` and `providers/` with their specialists. Example: the ranking handler (platform) calls `domain/ranking` (nutrition). A specialist who needs a change in someone else's area or in a shared contract stops and lists a **NEEDS** item; the Overseer decides, sequences or reassigns. Python prototypes (`scripts/`, `tests/`, `src/`) are not owned by any specialist: changes need an explicit task.

## 3. Dynamic model selection

**Mechanism (explicit override verified for haiku, §9; sonnet observed only as the frontmatter default; opus uses the same parameter but is untested):** the `Agent` tool takes a per-invocation `model` parameter (`haiku` | `sonnet` | `opus`; also `fable`). Claude Code's documented resolution order is: per-invocation parameter > agent frontmatter `model` > `CLAUDE_CODE_SUBAGENT_MODEL` > main model (only the first two steps were exercised in our demo; the rest, the `fable` value and the `_FORCE` variable are per the Claude Code docs, untested here). So each of the six agent files keeps ONE default (`sonnet`) and the Overseer overrides per call. No duplicate agents. Do not set `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` (it would disable routing).

**Goal:** minimise total cost and time to *verified correct* work, including expected retries and QA cycles. Cheapest model likely to succeed; never "always Sonnet", never "Opus because it looks hard".

Quick check before a meaningful delegation (skip for trivial actions): how hard is the reasoning; is the behaviour fully specified; how many files/modules; are interfaces fixed; can deterministic tests decide success; cost of being wrong; ambiguous or external data; would a stronger model remove retries; can it be split into Haiku-sized pieces; does parallelism help.

| Tier | Use for | Examples |
|---|---|---|
| **haiku** (prefer when reliable) | bounded, repetitive, mechanically verifiable, or fully specified work, including straightforward well-specified code implementation | repo/function lookup, summarising a few files, doc/config edits, renames, type annotations, boilerplate from an existing pattern, simple tests for specified behaviour, trivial UI components, small isolated refactors, unit tests that port an existing golden table |
| **sonnet** (default for real engineering) | multi-step implementation, debugging, integration | Worker handlers, queue consumers, D1 query modules, provider adapters, nutrition parsers, retry/error handling, substantial UI, designing tests |
| **opus** (reserve) | high-risk reasoning where a mistake is expensive or retries are likely | ambiguous nutrition normalisation, concurrency/idempotency bugs, ledger/atomicity design, security-sensitive decisions, contract changes, repeated Sonnet failures, resolving conflicting recommendations |

Guardrail: work touching `domain/{nutrition,matching,ranking,units,packaging,number,price}*`, money/unit parsing, or ledger/budget SQL defaults to Sonnet or higher; Haiku output there is allowed only for narrow, fully specified pieces (e.g. porting an existing golden table) and then needs QA on Sonnet. Haiku is never the sole reviewer of its own tier of work.

Honesty rule: never claim a model was applied without evidence. A requested model can be substituted (for example by an organisation `availableModels` allowlist); confirm via `/tasks` or the subagent's reported model when it matters, and say so if it cannot be confirmed.

Record for substantial delegations (one line in the answer or `docs/agent-log.md`): `Task / Agent / Model / Reason`.

Escalation: a specialist ending with `ESCALATE: <reason>` or a failed Haiku task → first classify the cause (missing context, ambiguous criteria, environment, capability). Capability → one step up (haiku→sonnet→opus). Do not retry the same prompt on the same model. Serious correctness/security risk → escalate immediately. QA FAIL → fix goes to the owning specialist on a model sized to the *defect*, not the original task.

QA model: default `sonnet`. Haiku for mechanically verifiable low-risk changes (rename, doc format, deterministic test run, small boilerplate). Opus for security-sensitive or subtle correctness reviews. QA is always a *different invocation* from the implementer, with criteria and file list only, not "it works".

The Overseer's own model is chosen by the user (`/model`); an agent cannot switch it. Recommended: Opus for architecture/integration sessions, Sonnet for routine coordination.

## 4. Parallel development

Run 2-3 concurrent developers for an ordinary multi-component feature; more only if tasks are truly independent and the speed-up outweighs the token/integration cost.

Before launching in parallel: tasks independent; shared contracts frozen (Overseer approves `packages/contracts` first); disjoint file ownership per §2; integration points and acceptance criteria written; model chosen per task; launch in ONE message with `run_in_background: true`. Background does **not** mean filesystem isolation: all agents share the working tree. Sequence any edits to a shared file (or give one owner the edit and the others a NEEDS item). `isolation: worktree` branches from the last commit, so uncommitted work is not visible in it; use it only when the baseline is committed and the tasks need real isolation. Never run a developer and QA on the same tree simultaneously. After parallel work: `git status` to confirm each agent stayed in its paths, then integrate, then QA.

## 5. Shared contracts

Overseer approves changes to: product identity, search results, price observations, nutrition records and measurement basis, match confidence, queue messages, job states, pagination evidence, D1 data interfaces, API responses, ranked results. Specialists propose; they never create local duplicate types for a shared concept. Start from `docs/data-contracts.md`; do not redesign settled decisions.

## 6. QA loop

Implement → Overseer integrates and checks `git status` → QA (criteria + changed files) → Overseer evaluates evidence → PASS, or assign fixes → QA again. Three unsuccessful cycles on the same issue → stop and report the blocker. No agent silently overrides another's finding; the Overseer decides with evidence/tests. Substantive changes always get QA; trivial mechanical edits may be verified by the Overseer's own diff check.

## 7. Token efficiency

Read only what the task needs; reuse docs and contracts instead of re-deriving them; pass focused prompts (no project history); concise reports (<= 25 lines); targeted fixes, not rewrites; no repeated invocation without new information; no duplicate investigations or duplicate test runs; split work only where it enables cheaper models or real parallelism; do not over-decompose trivial tasks. The Overseer does not re-read files that a verified report already summarised, and delegates substantial implementation.

## 8. Efficiency tracking (lightweight)

`docs/agent-log.md`: one row per meaningful delegation: date, agent, model, task category, duration, tokens (as exposed by the task result: `subagent_tokens`, `tool_uses`, `duration_ms`), QA findings (count), correction cycles, outcome. No telemetry service. Cost savings are not claimed without measured usage; after ~10 meaningful tasks, review the table and adjust the routing defaults.

## 9. Verification record and limitations

Setup verified 2026-10-09 on Claude Code 2.1.296 (no application code touched).

| Check | Result | Evidence |
|---|---|---|
| Frontmatter valid | yes | `claude plugin validate .claude/agents` → "Validation passed" |
| 5 specialists + qa discoverable | yes, **in a fresh session** | `claude -p` listed `data-developer, developer, frontend-developer, nutrition-developer, platform-developer, product-developer, qa` (+ built-ins) |
| Per-invocation model override | yes for haiku (explicit); sonnet only observed as the default; opus untested | demo call A passed `model: haiku` → subagent reported "Haiku 5.5"; call B passed no `model` → frontmatter default → "Sonnet 5.5" (this cannot distinguish the default from the main model also being Sonnet); the run's `modelUsage` bills both `claude-haiku-5-5` ($0.0024) and `claude-sonnet-5-5` |
| Parallel launch | launch verified (sustained concurrency not demonstrated) | both Agent calls issued in ONE assistant message with `run_in_background: true`; timestamps A 22:26:55.366-22:26:57.807 UTC, B 22:26:57.199-22:27:03.859 UTC (epoch 1791584815.37-817.81 / 817.20-823.86): overlap ≈0.6 s only, because Haiku finished in 2.4 s |
| Read-only respected | yes (concurrent-write behaviour UNTESTED: both demo agents were read-only) | `git status --short` identical before and after; pytest `108 passed, 2 xfailed` |
| QA independent | yes | separate invocation, read-only tools + unchanged `qa-bash-guard.py` hook (see §10 for QA's verdict) |
| Old `developer` retired | yes | moved to `.claude/retired-agents/developer.md`; a fresh `claude -p` listing no longer contains `developer`; the harness also dropped it from this session's agent types |

Limitations / caveats:
1. **Newly created agent files are not dispatchable immediately.** Right after creation the `Agent` tool answered "Agent type not found" even though `claude -p` in a new process listed them; later in the same session the harness announced "New agent types are now available" and they became dispatchable (so a restart was not strictly required). After adding or renaming agent files, wait for that announcement, or confirm with a fresh `claude -p` listing, before delegating; restart if it never arrives.
2. **Subagents cannot report their model reliably except from their system prompt**; use `modelUsage` in headless JSON output (`claude -p --output-format json`) or `/tasks` for ground truth.
3. **Per-agent token usage** is exposed per delegation in the task-notification (`subagent_tokens`, `tool_uses`, `duration_ms`); headless `modelUsage` aggregates per model. The demo's driver session cost $0.176 list price (almost all the Sonnet driver, Haiku subagent $0.0024) - a measurement of the harness, not of savings.
4. **The Overseer's model is set by the user** (`/model`); CLAUDE.md can only recommend.
5. **Worktree isolation** branches from the last commit, so it needs a committed baseline; once the baseline is committed it is possible but UNTESTED here. Until tested, rely on disjoint file ownership.
6. **QA's guard** is read-only by policy, not a sandbox (test runners execute project code); check `git status` after QA.
7. A Haiku subagent is bounded by the same tools as its Sonnet counterpart; its safety relies on the prompt + `.claude/settings.json` deny rules, same as before.

## 10. Decisions and next milestone

Resolved by the user 2026-10-09: (1) keep the approved single-Worker layout; agents are logical owners, no multi-package migration. (2) Commit the agent system and design docs; agents may not run `git commit`/`git push` (deny rules kept); the user commits manually.

Next milestone (not started): integrate Fastino GLiDE into the Overseer's workflow to recommend model (haiku/sonnet/opus), specialist, execution strategy (single/parallel/sequential) and escalation strategy, prioritising low token use by routing simple tasks to Haiku. `scripts/route_agent.py` is an existing, uncommitted prototype of the first three; it has no escalation question, sends task text to a third-party API and loads `FASTINO_API_KEY` from a `.env` (so it must be run by the user or under explicit approval, never by an agent reading `.env`).
