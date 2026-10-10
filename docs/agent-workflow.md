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

**Mechanism (explicit override verified for haiku, sonnet and opus, §9; prompt text alone changes nothing; an unsupported value is rejected):** the `Agent` tool takes a per-invocation `model` parameter (`haiku` | `sonnet` | `opus`; also `fable`). Claude Code's documented resolution order is: per-invocation parameter > agent frontmatter `model` > `CLAUDE_CODE_SUBAGENT_MODEL` > main model (only the first two steps were exercised in our demo; the rest, the `fable` value and the `_FORCE` variable are per the Claude Code docs, untested here). So each of the six agent files keeps ONE default (`sonnet`) and the Overseer overrides per call. No duplicate agents. Do not set `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` (it would disable routing).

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

QA model (separate from the developer's model; mandatory minimums by the risk of the reviewed change, judged by probability AND consequence, not diff size): low → Haiku; medium → Sonnet; high → Sonnet, Opus when ambiguity, failure history, concurrency or consequences justify it; critical → Opus. Examples: low = doc formatting, renames, small isolated config, mechanical re-check of an already-reviewed fix, deterministic tests; medium = ordinary production code, Worker handlers, API integrations, DB queries, frontend logic, related-module refactors, public API contract changes; high = free-record budget enforcement, nutrition unit normalisation, matching/dedupe, queue idempotency/retries, D1 integrity, auth, security-sensitive code, cross-component concurrency; critical = credential exposure, serious security flaws, risk of unintended paid API charges, data corruption, hard architectural failures, repeated unresolved high-severity defects. A small change is not automatically low risk. Effective QA model = strongest(GLiDE recommendation, minimum for risk) with haiku < sonnet < opus; enforced deterministically in `scripts/route_agent.py` for live, cached, fallback and manual routing (section 10). QA is always a different invocation from the implementer, given the standard brief (section 6), never "it works".

The Overseer's own model is chosen by the user (`/model`); an agent cannot switch it. Recommended: Opus for architecture/integration sessions, Sonnet for routine coordination.

## 4. Parallel development

Run 2-3 concurrent developers for an ordinary multi-component feature; more only if tasks are truly independent and the speed-up outweighs the token/integration cost.

Before launching in parallel: tasks independent; shared contracts frozen (Overseer approves `packages/contracts` first); disjoint file ownership per §2; integration points and acceptance criteria written; model chosen per task; launch in ONE message with `run_in_background: true`. Background does **not** mean filesystem isolation: all agents share the working tree. Sequence any edits to a shared file (or give one owner the edit and the others a NEEDS item). `isolation: worktree` branches from the last commit, so uncommitted work is not visible in it; use it only when the baseline is committed and the tasks need real isolation. Never run a developer and QA on the same tree simultaneously. After parallel work: `git status` to confirm each agent stayed in its paths, then integrate, then QA.

## 5. Shared contracts

Overseer approves changes to: product identity, search results, price observations, nutrition records and measurement basis, match confidence, queue messages, job states, pagination evidence, D1 data interfaces, API responses, ranked results. Specialists propose; they never create local duplicate types for a shared concept. Start from `docs/data-contracts.md`; do not redesign settled decisions.

## 6. QA loop and standard brief

Implement → Overseer integrates and checks `git status` → QA → Overseer evaluates the evidence → PASS, or the precise finding goes to the owning specialist → QA again. Three unsuccessful cycles on the same underlying issue → stop and report the root cause and options. No agent silently overrides another's finding; the Overseer decides with evidence/tests.

**Standard QA brief** (concise and tailored; never paste whole docs or long test logs):
1. Goal, risk class incl. hazards, and the router-enforced minimum model.
2. Exact changed files, the diff reference (`git diff HEAD -- <files>`, staged or working) and the affected contracts/interfaces.
3. Acceptance criteria plus the known high-risk invariants (for example "protein per serving is never a package total").
4. Tests: the exact commands already run with their actual results, or "not run"; which criteria those tests cover.
5. Prior findings and what changed since the last review (files/functions); the recorded-hash key when one exists.
6. Out of scope, with permission to widen on evidence.
One brief covers one coherent component or domain. A milestone spanning several domains gets one brief per domain (read-only reviews may run in parallel) plus a short integration review of the seams (contracts used across domains, the combined typecheck/test/build run). A component PASS is not a milestone PASS, and a milestone PASS does not cover files not listed in it.

**Depth by risk** (the minimum model is enforced separately by `route_agent.py`; a short brief never lowers it): low = changed lines, nearby dependencies and narrow tests; medium = the full diff, call sites/contracts and failure paths; high = also downstream effects, boundary cases, numeric/data-integrity/security invariants, integrated tests and a bounded adversarial pass on the changed logic, whose purpose is to catch defects that no listed criterion anticipates; critical = Opus and every trust boundary, side effect and failure mode with no scope limit. A small diff in overage protection, nutrition totals, identity/dedupe, queue idempotency, D1 integrity or secrets is never low risk. No message or token ceiling is set, because a ceiling could hide a serious defect.

| Scenario | Model floor | Expected shape of the review |
|---|---|---|
| Trivial doc fix | Haiku | file + diff + the one criterion; changed lines and a cross-reference check; no suite run |
| Medium Worker/API change | Sonnet | full diff, call sites and contracts, failure paths, the module's targeted tests and typecheck |
| High nutrition/D1/queue change | Sonnet (Opus on complexity or failure history) | one brief per domain: changed logic, invariants, adversarial probes, missing tests named; then an integration review of the seams |

**Widen the scope (and say why) when:** a test passes for the wrong reason; behaviour contradicts the brief or the docs; a caller or consumer is outside the listed files; a finding suggests sibling bugs of the same class; an invariant has no test; the diff touches a hazard the brief did not declare.

**Correction cycles and final-revision integrity:** on FAIL the Overseer sends the precise finding to its owner; the re-review covers the fix, what depends on it and same-class siblings, and a narrow re-review never closes earlier unresolved findings from the broader review. A PASS is valid only for the reviewed bytes: record it with `route_agent.py --record-outcome KEY --qa PASS --reviewed <files>` and run `--check-reviewed KEY` before approving. Any later edit to a reviewed file makes the status `stale` and needs fresh independent review; the Overseer cannot certify its own post-review edits, a late correction is never relabelled a (qualified) PASS, and a passing test suite is not QA approval. Substantive changes always get independent QA; trivial mechanical edits may be verified by the Overseer's own diff check only when they do not touch reviewed files.

## 7. Token efficiency

Read only what the task needs; reuse docs and contracts instead of re-deriving them; pass focused prompts (no project history); concise handoffs (<= 12 lines); targeted fixes, not rewrites; no repeated invocation without new information; no duplicate investigations or duplicate test runs; split work only where it enables cheaper models or real parallelism; do not over-decompose trivial tasks. The Overseer does not re-read files that a verified report already summarised, and delegates substantial implementation.

## 8. Efficiency tracking (lightweight)

Reuse existing sources, no telemetry service: `docs/agent-log.md` (one row per meaningful delegation), the router's `.cache/glide/routing_log.jsonl` + `--stats` (routing calls/cost/overrides/QA verdicts), the harness task notification (`subagent_tokens`, `tool_uses`, `duration_ms`), and the per-delegation transcript at the `output_file` path in the delegation result (never read it whole; extract with the snippet below). Keep input, cache-write, cache-read and output tokens SEPARATE: they are priced differently (cache reads are ~10x cheaper than input, cache writes 1.25-2x, output 5x). Prices are list prices from platform.claude.com/docs/en/about-claude/pricing (2026-10-09, per MTok): Haiku 5.5 (prompts <= 100k) in $0.10 / write 5m $0.125 / write 1h $0.20 / read $0.01 / out $0.50; Sonnet 5.5 $2 / $2.50 / $4 / $0.10 / $10; Opus 5.5 $4 / $5 / $8 / $0.20 / $20. The harness does not say whether a cache write was 5-minute or 1-hour, so the snippet reports a low-high range; it also ignores the Haiku surcharge for prompts over 100k tokens (not reached here: contexts were 37-48k). Dollar costs are estimates at list price, not invoices. In-session subagents do not expose cost directly; headless `claude -p --output-format json` does (`modelUsage[*].costUSD`).

```python
import json, sys
# $ per million tokens: (input, cache_write_5m, cache_write_1h, cache_read, output); list prices, platform.claude.com pricing 2026-10-09
P = {"claude-haiku-5-5": (0.10, 0.125, 0.20, 0.01, 0.50), "claude-sonnet-5-5": (2, 2.5, 4, 0.10, 10), "claude-opus-5-5": (4, 5, 8, 0.20, 20)}
f = sys.argv[1]; t = dict(inp=0, out=0, cw=0, cr=0, msgs=0, results=0, chars=0); models = set(); stamps = []
for line in open(f):
    try: r = json.loads(line)
    except ValueError: continue
    m = r.get("message") or {}
    if r.get("timestamp"): stamps.append(r["timestamp"])
    if r.get("type") == "assistant" and isinstance(m, dict) and m.get("usage"):
        u = m["usage"]; models.add(m.get("model")); t["msgs"] += 1
        t["inp"] += u.get("input_tokens") or 0; t["out"] += u.get("output_tokens") or 0
        t["cw"] += u.get("cache_creation_input_tokens") or 0; t["cr"] += u.get("cache_read_input_tokens") or 0
    if r.get("type") == "user" and isinstance(m.get("content"), list):
        for b in m["content"]:
            if isinstance(b, dict) and b.get("type") == "tool_result":
                c = b.get("content"); t["results"] += 1; t["chars"] += len(c if isinstance(c, str) else json.dumps(c))
mdl = next(iter(models)); p = P[mdl]
lo = (t["inp"]*p[0] + t["cw"]*p[1] + t["cr"]*p[3] + t["out"]*p[4]) / 1e6   # if all cache writes were 5-minute
hi = (t["inp"]*p[0] + t["cw"]*p[2] + t["cr"]*p[3] + t["out"]*p[4]) / 1e6   # if all were 1-hour
print(mdl, t, f"est_cost_usd {lo:.4f}-{hi:.4f}", "span", stamps[0] if stamps else None, stamps[-1] if stamps else None)
```
Usage: `uv run python usage.py <output_file>` (save the snippet anywhere outside the repo, e.g. the session scratchpad). Do not claim savings without a measured before/after on comparable tasks (see the benchmark in section 10).

## 9. Verification record and limitations

Setup verified 2026-10-09 on Claude Code 2.1.296 (no application code touched).

| Check | Result | Evidence |
|---|---|---|
| Frontmatter valid | yes | `claude plugin validate .claude/agents` → "Validation passed" |
| 5 specialists + qa discoverable | yes, **in a fresh session** | `claude -p` listed `data-developer, developer, frontend-developer, nutrition-developer, platform-developer, product-developer, qa` (+ built-ins) |
| Per-invocation model override | yes, verified for haiku, sonnet AND opus (see the second probe below) | demo call A passed `model: haiku` → subagent reported "Haiku 5.5"; call B passed no `model` → frontmatter default → "Sonnet 5.5" (this cannot distinguish the default from the main model also being Sonnet); the run's `modelUsage` bills both `claude-haiku-5-5` ($0.0024) and `claude-sonnet-5-5` |
| Parallel launch | launch verified (sustained concurrency not demonstrated) | both Agent calls issued in ONE assistant message with `run_in_background: true`; timestamps A 22:26:55.366-22:26:57.807 UTC, B 22:26:57.199-22:27:03.859 UTC (epoch 1791584815.37-817.81 / 817.20-823.86): overlap ≈0.6 s only, because Haiku finished in 2.4 s |
| Read-only respected | yes (concurrent-write behaviour UNTESTED: both demo agents were read-only) | `git status --short` identical before and after; pytest `108 passed, 2 xfailed` |
| QA independent | yes | separate invocation, read-only tools + unchanged `qa-bash-guard.py` hook |
| Old `developer` retired | yes | moved to `.claude/retired-agents/developer.md`; a fresh `claude -p` listing no longer contains `developer`; the harness also dropped it from this session's agent types |

Second probe (2026-10-09, headless session whose own model was Haiku, so Sonnet/Opus cannot be inherited): ONE assistant message made three `Agent` calls (`general-purpose`, `run_in_background: true`) with `model` = `haiku`, `sonnet`, `opus` and a trivial prompt. Replies: "Haiku 5.5", "Sonnet 5.5", "Opus 5.5". `modelUsage` billed `claude-haiku-5-5` $0.0068, `claude-sonnet-5-5` $0.0406, `claude-opus-5-5` $0.0811 (total $0.128 list price). So a recommended model really controls the model used when it is passed as the `Agent` tool `model` parameter; writing a model name in prompt text does nothing. Cost observation: the Sonnet ($0.04) and Opus ($0.08) subagent calls, whose prompts were one line, show a fixed per-invocation overhead (roughly 16k tokens of system prompt + CLAUDE.md, mostly cache creation; measured with the default agent before `omitClaudeMd`, see docs/agent-log.md for current subagent numbers); the Haiku figure also includes the Haiku driver session itself, so it is not a per-subagent number. Small tasks should therefore be batched into well-scoped delegations rather than split into many tiny ones.

Third probe (same headless Haiku-driven setup): (a) a `general-purpose` subagent launched with NO `model` parameter whose prompt said "Please run on the Opus model" reported "Haiku 5.5" (inherited): prompt text does not select a model. (b) An unsupported value (`model: "gpt-9-turbo"`) is rejected by the tool with `InputValidationError: expected one of "sonnet"|"opus"|"haiku"|"fable"`: unsupported overrides fail loudly, they are not silently ignored. The router can only emit haiku/sonnet/opus, so this only matters if someone bypasses it; if an override is ever rejected or substituted (for example by an organisation `availableModels` allowlist), omit `model` and fall back to the agent's Sonnet default, and say so.

Limitations / caveats:
1. **Newly created agent files are not dispatchable immediately.** Right after creation the `Agent` tool answered "Agent type not found" even though `claude -p` in a new process listed them; later in the same session the harness announced "New agent types are now available" and they became dispatchable (so a restart was not strictly required). After adding or renaming agent files, wait for that announcement, or confirm with a fresh `claude -p` listing, before delegating; restart if it never arrives.
2. **Subagents cannot report their model reliably except from their system prompt**; use `modelUsage` in headless JSON output (`claude -p --output-format json`) or `/tasks` for ground truth.
3. **Per-agent token usage** is exposed per delegation in the task-notification (`subagent_tokens`, `tool_uses`, `duration_ms`); headless `modelUsage` aggregates per model. The demo's driver session cost $0.176 list price (almost all the Sonnet driver, Haiku subagent $0.0024) - a measurement of the harness, not of savings.
4. **The Overseer's model is set by the user** (`/model`); CLAUDE.md can only recommend.
5. **Worktree isolation** branches from the last commit, so it needs a committed baseline; once the baseline is committed it is possible but UNTESTED here. Until tested, rely on disjoint file ownership.
6. **QA's guard** is read-only by policy, not a sandbox (test runners execute project code); check `git status` after QA.
7. A Haiku subagent is bounded by the same tools as its Sonnet counterpart; its safety relies on the prompt + `.claude/settings.json` deny rules, same as before.

## 10. GLiDE routing integration (implemented, mocked-tested; live use not yet approved)

Tool: `scripts/route_agent.py` (extended in place; no second router). Stdlib only. One request carries up to four Choice questions over one compact `state`; only undetermined questions are sent (`--role qa`, `--specialist`, `--model`, `--execution`, blockers fix decisions locally).

**API contract (verified against docs.fastino.ai `/inference/systemone` and `/guides/glide-routing`, 2026-10-09; no live call was made):** `POST https://api.fastino.ai/v1/systemone`, header `X-API-Key`, body only `{model:"fastino/GLiDE", state, questions}`; Choice questions use `criteria:{key:description}`; response `answers[name]={choice, confidence(margin between top two, not calibrated), probabilities}`, `usage.input_tokens/output_tokens`; price $0.15 per 1M input tokens, output free (so a ~800-token routing call is about $0.0001); 40k-token prompt limit; no multi-state batching. Errors 401/402/403/404/422 are never retried; 425/429/503 get one retry only if the wait is <= 5 s. The docs suggest a 300 s read timeout; we use 15 s and fall back instead (the tool exists to save time). UNVERIFIED: rate limits, plan quotas/free allowance, latency, determinism, and the earlier script's use of the lowercase model name and Bearer header (fixed to the documented casing and `X-API-Key`).

**Local result:** `{"model","specialist","execution","escalation","confidence":{4 provider margins or null},"source":"glide|cache|fallback|fixed","warn":[...],"key","qa_required":true}` plus, only when relevant: `execution_requested` (a requested `parallel` was downgraded), `overrides` + `risk` (an explicit `--model` conflicts with a guard; the CLI also prints one `WARNING:` line to stderr, stdout stays pure JSON, and the metrics log records the override). Independent QA is always required, with or without an override. Confidence is the provider margin only, never invented, never a success probability.

**Deterministic guards (applied after GLiDE):** allowlist validation (any invalid choice → fallback); a routed model is never Haiku for risk=high and never below the floor (>= Sonnet) for nutrition/ranking/D1/queue/provider/architecture/cross-component task types; an explicit `--model` from the user is honoured but never silently (warn `fixed_haiku_with_risk_high` / `fixed_model_below_floor:<type>`); GLiDE `upgrade_model`/`blocked` without failure evidence is normalised to `retry_same_model`/`request_clarification` (warn `escalation_normalized`); the execution safety guards apply even to fixed values; parallel → sequential unless contracts frozen and dependencies none (single_agent when one owner, QA never parallel); escalation rules from failure evidence (2 same-model failures → upgrade; env → retry; permission_denied or any blocker → blocked with no API call; upgrade at Opus → blocked; ambiguity → clarification). Fallback table by task type when GLiDE is unavailable (no key, timeout, HTTP error, rate limit, invalid response).

**Token efficiency:** one request for all undetermined decisions; structured metadata only (summary <= 300 chars, context <= 600, payload < 4.5 KB tested); route at task boundaries only; local JSON cache (`.cache/glide/routing_cache.json`, git-ignored; key = structured facts + failure signature + policy hash, no free text/timestamps; 7-day TTL, 200 entries; fallbacks never cached; failure/policy change invalidates); `--batch` dedupes identical keys and uses at most 3 concurrent calls (the API has no multi-state batching, so this saves round trips, not tokens); a cache hit makes no call; metrics JSONL `.cache/glide/routing_log.jsonl` (no task text), `--stats`, `--record-outcome`.

**Enable live routing (needs the user):** (1) approve live calls and confirm Fastino plan/billing in the Fastino console (pricing/quota page not fully verified); (2) the user exports `FASTINO_API_KEY` in the shell that launches Claude Code, or runs `! uv run --env-file .env python scripts/route_agent.py ...` themselves (agents must not read `.env`); (3) first run with `--dry-run`, then one real call on a harmless task, inspect `--stats`; (4) keep fallback behaviour as the default when the key is absent.

**Why the dashboard can show no requests (diagnosed 2026-10-10):** the router calls Fastino only if `FASTINO_API_KEY` is in the environment of the process that runs it; it never reads `.env` and has no `--offline` flag. A Claude Code session started without the variable (agent shells inherit the session environment) logs `source: fallback`, `warn: fallback:no_key`, makes no request, and that is correct behaviour. Check first, nonsecretly: `uv run python scripts/route_agent.py --status` (key set/NOT set, cache size, last 20 routing sources, count of `fallback:no_key`; prints no value, length or fingerprint; no network, no log write).
Decision policy per routing: explicit `--dry-run` = no network; valid cache hit = `source: cache` (not a failure; skipped with `--no-cache`, the opt-in fresh-decision mode for a significant new boundary or a smoke test); no key = `fallback:no_key`; key set + cache miss = one live request per distinct uncached task (a `--batch` makes one per uncached task, up to 12; at most one automatic retry, only for 425/429/503 with Retry-After <= 5 s); any other network/timeout/HTTP/invalid response = `fallback:<code>`, no retry; a failure is never cached; QA floors apply to every source. Live use still needs the user's approval and the user exporting the key before launching Claude Code (or running the router themselves via `! uv run --env-file .env python scripts/route_agent.py ...`); the Overseer should run `--status` once at session start of a routing-heavy task and tell the user when it says NOT set, instead of silently continuing on fallback.

**Benchmark proposal (measure before claiming savings):** ~12 fixed representative tasks across the taxonomy (3 UI/doc/config, 3 standard Worker/D1, 2 nutrition-correctness, 2 multi-component parallel, 2 failure-and-retry), each run twice from the same commit: arm A = Overseer-only routing (no router), arm B = GLiDE-routed (fallback table is a third arm and costs nothing). Use separate branches or worktrees (worktree isolation is untested) or reset between arms. Record per task: Overseer + subagent + QA tokens and list-price cost (headless `claude -p --output-format json` `modelUsage`, or task notifications), routing calls/cost (`--stats`), Haiku share, QA verdicts, correction cycles, escalations, wall time. Headline metric = total cost / number of QA-PASS tasks; also report Haiku share, QA fail rate and escalation rate. With n=12 treat differences below ~20% as noise. Expected break-even: a routing call costs about $0.0001 plus ~0.3k Overseer tokens, while one avoided wrong-tier delegation saves $0.04-0.08 of subagent overhead plus rework.

Resolved by the user 2026-10-09: single-Worker layout; the user commits manually (agents may not run `git commit`/`git push`).

## 11. First live smoke test (NOT yet run; needs the user's explicit approval)

API routing and actual subagent execution are verified separately; a successful Fastino response proves nothing about which model Claude Code ran.

Preferred: run steps 1-6 in a separate terminal so the key never enters the Claude Code session. (If you must use the session, `! uv run --env-file .env python scripts/route_agent.py ...` lets uv read `.env`, not an agent.)
1. Key present, value not shown: `[ -n "${FASTINO_API_KEY:-}" ] && echo "FASTINO_API_KEY: set" || echo "FASTINO_API_KEY: NOT set"`
2. Dry run, no network: `uv run python scripts/route_agent.py "Add a loading spinner to the results list" --type ui_component --components web --complexity low --risk low --contracts frozen --dependencies none --testability deterministic --dry-run`
3. Exactly one live request (after approval; `--no-cache` forces the call; at most one automatic retry, only for 425/429/503 with a short wait; no loop): same command without `--dry-run`, plus `--no-cache --verbose --pretty --timeout 15`.
4. Read the four decisions in that output (`model`, `specialist`, `execution`, `escalation`, `confidence` margins); `source` must be `glide`. `source: fallback` means the call failed: read `warn` (e.g. `fallback:http_401`, `fallback:timeout`) and stop; do not repeat the call.
5. Usage: `uv run python scripts/route_agent.py --stats` and `tail -n 1 .cache/glide/routing_log.jsonl` (tokens, latency, list-price estimate; no task text). Expect about 800 input tokens, about $0.0001.
6. Fallback check without the network: `env -u FASTINO_API_KEY uv run python scripts/route_agent.py "<same task flags>" --no-cache` must print `source: fallback`, `warn: ["fallback:no_key"]` (`--no-cache` is required: step 3 stored a cache entry and the cache is consulted before the key check, so without it you would see `source: cache`). Do not test a bad key live (that would be a second request); that path is covered by mocks.
7. Which model Claude Code actually ran (this is a billable Claude call, about $0.01 for a Haiku probe and about $0.08 for an Opus one at list price; start the command with `env -u FASTINO_API_KEY` so the Fastino key is not in the child environment): in a Claude Code session the Overseer delegates a trivial read-only task with `Agent(subagent_type="general-purpose", model=<model from step 4>, ...)` asking the subagent to report its model; confirm with `/tasks` (shows each subagent's model). Ground truth from billing data: `env -u FASTINO_API_KEY claude -p --model haiku --max-turns 6 --output-format json --allowedTools Agent -- "Make ONE Agent call: subagent_type general-purpose, model <MODEL>, prompt 'Do not use tools. Reply with your exact model name from your system prompt.' Print the reply." | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r["result"]); print(list(r["modelUsage"]))'` (the driver is Haiku, so any other model in `modelUsage` came from the override; the `--` before the prompt is required because `--allowedTools` is variadic; command tested 2026-10-09 with `<MODEL>` = haiku).
