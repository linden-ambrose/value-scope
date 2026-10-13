// nutrition.lookup consumer (queue-lifecycle.md sections 6, 7, 10-12, 14; database-design.md H11-H14).
// A pure-ish async function over injected deps: it RETURNS a ConsumerOutcome and never touches message.ack/retry, a global
// fetch, env or a timer (no sleep: waiting is expressed as `retry_wait` rows and a retry delay).
//
// Decisions worth knowing (also in the handoff):
//   - The claim (H11) is the staleness guard: a message whose products are no longer due/unowned claims nothing and is acked.
//     The `round` in the body is informational (the claim itself moves the round forward).
//   - Order per product (stop at first usable): listing_embedded (basis identified) -> GTIN reuse (barcode_exact, verified)
//     -> external providers in the injected order (usda_fdc, then open_food_facts only after a CLEAN no-match).
//   - `verified` is produced in exactly two places: GTIN reuse and an external candidate whose facts.gtin EQUALS the
//     product's own GTIN-14 (computed here, the adapter's gtinMatch flag is not trusted). Everything else is fuzzy (never
//     verified) or listing_embedded (at most high).
//   - Provider errors never become no_match. A `live_calls_disabled` error is a transient-disabled retry_wait, never failed.
//   - A budget denial that left a lookup unanswered is retry_wait, even when the adapter returned an (empty) ok result.
import type { CurrencyCode, EpochMs, Gtin14, NutritionFacts, NutritionId, ProductId } from "@valuescope/contracts";
import type { Clock, Db } from "../db/core";
import { DbError } from "../db/core";
import {
  claimNutritionLookups, finalizeNutrition, findReusableNutritionByGtins, persistLookupOutcomes, readClaimedProducts,
  recordNutritionProgress,
} from "../db/nutrition";
import type { ClaimedLookup, ClaimedProduct, LookupOutcome, MatchWrite, MaterialiseContext, PersistedOutcome, ReusableNutrition } from "../db/nutrition";
import { armFailureCooldown, getFailureCooldown, incrementRateCounter } from "../db/search";
import { evaluateFuzzyCandidate } from "../domain/matching";
import { DEFAULT_FRESHNESS_POLICY } from "../domain/freshness";
import type { CallBudget, NutritionCandidate, NutritionProvider, NutritionQuery, ProviderError } from "../internal/providers";
import type { NutritionLookupMessage } from "../internal/queue";
import { validateQueueMessage } from "../internal/validate-queue";
import { createCallBudget, createRateCounterBudget } from "../providers/nutrition/call-budget";
import type { RateCounter } from "../providers/nutrition/call-budget";
import { evaluateLiveGate } from "../stages/gate";
import { countingDb } from "../stages/statements";
import type { ConsumerOutcome, DeliveryInfo, NutritionConsumerDeps } from "../app/types";

// ------------------------------------------------------------------ constants

const SECOND = 1000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** Hard per-delivery statement ceiling (queue-lifecycle.md N6; Free plan 50 D1 queries). */
export const NUTRITION_STATEMENT_LIMIT = 45;
/** Worst-case statements still needed after a provider call: persist 18 (product check + 15 main + 2 nutrient batch), progress 1, materialise 10 (one retry), mark 1. */
const TAIL_STATEMENTS = 31;
/** Statements one provider call may add before the tail: the (single) durable reservation, 2 on a denied retry. */
const CALL_STATEMENTS = 2;
/** Statements finalize may use (materialise 5, doubled on a supersede retry) + the recent_queries mark. */
const FINALIZE_STATEMENTS = 11;

export const DEFAULT_LEASE_MS = 300_000;
export const DEFAULT_RANKING_VERSION = "ranking-v1";
export const USDA_COOLDOWN_MS = 65 * MINUTE;
const BUDGET_DEFER_MS = 30 * SECOND;
const DISABLED_DELAY_MS = 10 * MINUTE;
const TRANSIENT_DELAYS_MS = [30 * SECOND, 2 * MINUTE, 10 * MINUTE] as const;
const MAX_RETRY_SECONDS = 3600;
const MAX_CALLS_PER_PRODUCT = 3;
const MAX_CALLS_PER_MESSAGE = 15;
/** Attempts per round before a transient error becomes `failed` (queue-lifecycle.md sections 10, 11). */
const MAX_ATTEMPTS: Readonly<Record<string, number>> = { usda_fdc: 3, open_food_facts: 2 };
const DEFAULT_MAX_ATTEMPTS = 3;
const SUPERSEDED_RETRY_SECONDS = 5;

interface BudgetPolicy { readonly windowMs: number; readonly limit: number; readonly keyPrefix: string }
/** provider-budget.md / queue-lifecycle.md section 9: USDA 800/hour; OFF 10/min on the search endpoint (UNVERIFIED U12). */
const BUDGETS: Readonly<Record<string, BudgetPolicy>> = {
  usda_fdc: { windowMs: HOUR, limit: 800, keyPrefix: "usda_fdc" },
  open_food_facts: { windowMs: MINUTE, limit: 10, keyPrefix: "off_search" },
};

// ------------------------------------------------------------------ public options

/** Optional extras (all defaulted) so the frozen NutritionConsumerDeps seam stays unchanged. */
export interface NutritionConsumerOptions {
  readonly materialise?: MaterialiseContext;
  /** Per-delivery statement ceiling (default 45). */
  readonly statementLimit?: number;
  /** Called once when a search first became complete/partial (recent_queries.last_completed_at). Failures are swallowed. */
  /**
   * Live gate for EXTERNAL providers (USDA/OFF). Checked FIRST: when closed there is no rate-counter reservation, no provider
   * call and no claim of products that need one. Fails closed: when neither `liveGate` nor `config` is supplied the gate is closed.
   */
  readonly liveGate?: () => boolean | Promise<boolean>;
  /** A validated ProviderConfig (readProviderConfig); evaluated with evaluateLiveGate when `liveGate` is absent. */
  readonly config?: unknown;
  readonly markSearchCompleted?: (searchId: string, now: EpochMs) => Promise<void>;
}

export type NutritionConsumerInput = NutritionConsumerDeps & NutritionConsumerOptions;

// ------------------------------------------------------------------ helpers

const GTIN14_RE = /^[0-9]{14}$/;
const asGtin = (g: string | null): Gtin14 | null => (g !== null && GTIN14_RE.test(g) ? (g as Gtin14) : null);

const clampSeconds = (ms: number): number => Math.min(MAX_RETRY_SECONDS, Math.max(1, Math.ceil(ms / SECOND)));

function backoffSeconds(deliveryAttempt: number): number {
  const n = Number.isSafeInteger(deliveryAttempt) && deliveryAttempt >= 1 ? Math.min(deliveryAttempt, 10) : 1;
  return Math.min(300, 5 * 2 ** (n - 1));
}

function safeAlert(deps: NutritionConsumerDeps, code: string, fields: Record<string, string | number | boolean | null>): void {
  try {
    deps.alerts.alert({ code, fields });
  } catch {
    // alerts must never break a consumer
  }
}

function safeLog(deps: NutritionConsumerDeps, event: string, fields: Record<string, string | number | boolean | null>): void {
  try {
    deps.logger.log(event, fields);
  } catch {
    // logging must never break a consumer
  }
}

// ------------------------------------------------------------------ scoring

interface Picked {
  readonly candidate: NutritionCandidate;
  readonly method: "barcode_exact" | "fuzzy_title_brand";
  readonly score: number;
  readonly confidence: "verified" | "high" | "medium" | "low";
}

/** Candidate selection for ONE external provider's answer. Null = nothing usable (clean no-match from this provider). */
export function pickCandidate(
  product: ProductText, candidates: readonly NutritionCandidate[], source: string,
): Picked | null {
  const gtin = asGtin(product.gtin);
  let best: Picked | null = null;
  for (const c of candidates) {
    const f = c.facts;
    if (f.source !== source || (f.source !== "usda_fdc" && f.source !== "open_food_facts")) continue; // a provider answers for itself only
    if (gtin !== null && f.gtin === gtin) {
      // exact GTIN-14 equality with an external record: the only path to verified. First one wins.
      return { candidate: c, method: "barcode_exact", score: 100, confidence: "verified" };
    }
    const ev = evaluateFuzzyCandidate({ title: product.title, brand: product.brand }, { title: c.candidateName, brand: c.candidateBrand });
    if (ev.confidence === "none") continue;
    if (ev.confidence === "verified") continue; // unreachable for fuzzy; never trusted
    if (best === null || ev.score > best.score) {
      best = { candidate: c, method: "fuzzy_title_brand", score: ev.score, confidence: ev.confidence };
    }
  }
  return best;
}
interface ProductText { readonly title: string | null; readonly brand: string | null; readonly gtin: string | null }

// ------------------------------------------------------------------ per-message state

interface State {
  readonly deps: NutritionConsumerInput;
  readonly db: Db;
  readonly clock: Clock;
  readonly now: EpochMs;
  readonly limit: number;
  readonly count: () => number;
  readonly cooldowns: Map<string, EpochMs | null>;
  readonly budgets: Map<string, SourceBudget>;
  readonly policy: MaterialiseContext["policy"];
  externalProducts: number;
  gateOpen: boolean;
}

interface SourceBudget {
  readonly budget: CallBudget;
  denied(): { readonly any: boolean; readonly durable: boolean };
  readonly windowEnd: EpochMs;
}

function createSourceBudget(st: State, source: string, expectedCalls: number): SourceBudget {
  const pol = BUDGETS[source];
  const nowMs = st.now as number;
  const windowMs = pol?.windowMs ?? HOUR;
  const windowIdx = Math.floor(nowMs / windowMs);
  const windowEnd = ((windowIdx + 1) * windowMs) as EpochMs;
  const limit = pol?.limit ?? 800;
  const cap = Math.max(1, Math.min(MAX_CALLS_PER_MESSAGE, expectedCalls));
  const counterKey = `${pol?.keyPrefix ?? source}:${windowIdx}`;
  let prepaid = 0;
  let durableDenied = false;
  let anyDenied = false;
  const chunkSize = Math.min(cap, limit);
  const counter: RateCounter = async (p) => {
    if (prepaid >= p.increment) {
      prepaid -= p.increment;
      return { allowed: true };
    }
    const want = Math.min(Math.max(p.increment, chunkSize), p.limit);
    let granted = want;
    let r = await incrementRateCounter(st.db, { counterKey: p.counterKey, increment: want, limit: p.limit, windowEnd: p.windowEnd as EpochMs });
    if (!r.allowed && want > p.increment) {
      granted = p.increment;
      r = await incrementRateCounter(st.db, { counterKey: p.counterKey, increment: p.increment, limit: p.limit, windowEnd: p.windowEnd as EpochMs });
    }
    if (!r.allowed) {
      durableDenied = true;
      return { allowed: false };
    }
    prepaid += granted - p.increment;
    return { allowed: true };
  };
  const inner = createRateCounterBudget({ maxCalls: cap, counter, counterKey, limit, windowEnd });
  const budget: CallBudget = {
    maxCalls: inner.maxCalls,
    async reserve(n: number): Promise<boolean> {
      const ok = await inner.reserve(n);
      if (!ok) anyDenied = true;
      return ok;
    },
  };
  return { budget, denied: () => ({ any: anyDenied, durable: durableDenied }), windowEnd };
}

// ------------------------------------------------------------------ outcome builders

const retryWait = (productId: ProductId, at: number, errorCode: string): LookupOutcome =>
  ({ kind: "retry_wait", productId, nextAttemptAt: at as EpochMs, errorCode });

function failedOutcome(st: State, productId: ProductId, round: number, errorCode: string): LookupOutcome {
  const p = st.policy;
  const delay = round >= p.maxLookupRounds ? p.nutritionNoMatch.maxRetryMs : p.nutritionFailedRetryMs;
  return { kind: "failed", productId, nextAttemptAt: (st.now + delay) as EpochMs, errorCode };
}

function noMatchOutcome(st: State, productId: ProductId, round: number): LookupOutcome {
  const p = st.policy.nutritionNoMatch;
  const delay = Math.min(p.maxRetryMs, p.baseRetryMs * p.backoffFactor ** Math.max(0, Math.min(round, 30) - 1));
  return { kind: "no_match", productId, nextAttemptAt: (st.now + delay) as EpochMs };
}

function transient(st: State, c: ClaimedLookup, source: string, code: string): LookupOutcome {
  const max = MAX_ATTEMPTS[source] ?? DEFAULT_MAX_ATTEMPTS;
  if (c.attempts >= max) return failedOutcome(st, c.productId, c.round, code);
  const delay = TRANSIENT_DELAYS_MS[Math.min(Math.max(c.attempts, 1) - 1, TRANSIENT_DELAYS_MS.length - 1)] ?? 30 * SECOND;
  return retryWait(c.productId, st.now + delay, code);
}

function matchedFrom(
  st: State, productId: ProductId, facts: NutritionFacts | null, m: Omit<MatchWrite, "productId" | "matchedAt">, c: ClaimedLookup,
): LookupOutcome {
  const nm = noMatchOutcome(st, productId, c.round);
  return {
    kind: "matched", productId, facts,
    match: { ...m, productId, matchedAt: st.now },
    noMatchNextAttemptAt: nm.kind === "no_match" ? nm.nextAttemptAt : ((st.now + 7 * 24 * HOUR) as EpochMs),
  };
}

async function cooldownEnd(st: State, source: string): Promise<EpochMs | null> {
  if (st.cooldowns.has(source)) return st.cooldowns.get(source) ?? null;
  const end = await getFailureCooldown(st.db, `provider:${source}`, st.now);
  st.cooldowns.set(source, end);
  return end;
}

// ------------------------------------------------------------------ external lookup for one product

async function lookupExternal(
  st: State, providers: readonly NutritionProvider[], p: ClaimedProduct, c: ClaimedLookup,
): Promise<LookupOutcome> {
  const gtin = asGtin(p.gtin);
  const query: NutritionQuery = { productId: p.productId, title: p.title, brand: p.brand, gtins: gtin === null ? [] : [gtin] };
  let answered = false;
  if (!st.gateOpen) return retryWait(p.productId, st.now + DISABLED_DELAY_MS, "live_calls_disabled"); // defensive: no reservation, no call
  for (const provider of providers) {
    const source = provider.source;
    const cd = await cooldownEnd(st, source);
    if (cd !== null) return retryWait(p.productId, cd as number, "provider_cooldown");
    if (st.count() + CALL_STATEMENTS + TAIL_STATEMENTS > st.limit) return retryWait(p.productId, st.now + BUDGET_DEFER_MS, "statement_budget");

    let sb = st.budgets.get(source);
    if (sb === undefined) {
      sb = createSourceBudget(st, source, st.externalProducts * MAX_CALLS_PER_PRODUCT);
      st.budgets.set(source, sb);
    }
    let r;
    try {
      r = await provider.lookup(query, sb.budget, st.deps.signal);
    } catch {
      return transient(st, c, source, "provider_exception");
    }
    if (!r.ok) return mapError(st, c, source, r.error, sb);

    const picked = pickCandidate(p, r.value, source);
    if (picked !== null) {
      const f = picked.candidate.facts;
      return matchedFrom(st, p.productId, f, {
        nutritionId: f.nutritionId, source: f.source, method: picked.method, score: picked.score, confidence: picked.confidence,
        matchedName: picked.candidate.candidateName, matchedBrand: picked.candidate.candidateBrand, expiresAt: f.expiresAt,
      }, c);
    }
    // No usable candidate. It is a CLEAN no-match only when the provider was not cut short by a budget denial.
    const d = sb.denied();
    if (d.any) {
      return retryWait(p.productId, d.durable ? (sb.windowEnd as number) : st.now + BUDGET_DEFER_MS, "budget_exhausted");
    }
    answered = true;
  }
  if (!answered) return retryWait(p.productId, st.now + DISABLED_DELAY_MS, "no_provider_configured");
  return noMatchOutcome(st, p.productId, c.round);
}

async function mapError(st: State, c: ClaimedLookup, source: string, e: ProviderError, sb: SourceBudget): Promise<LookupOutcome> {
  const id = c.productId;
  if (e.code === "live_calls_disabled") return retryWait(id, st.now + DISABLED_DELAY_MS, "live_calls_disabled");
  if (e.kind === "rate_limited" && e.httpStatus === 429) {
    const duration = Math.max(USDA_COOLDOWN_MS, e.retryAfterMs ?? 0);
    let end: EpochMs;
    try {
      end = await armFailureCooldown(st.db, `provider:${source}`, st.now, duration);
    } catch {
      end = (st.now + duration) as EpochMs;
    }
    st.cooldowns.set(source, end);
    return retryWait(id, end as number, "provider_rate_limited");
  }
  if (e.kind === "rate_limited") {
    const d = sb.denied();
    return retryWait(id, d.durable ? (sb.windowEnd as number) : st.now + BUDGET_DEFER_MS, "budget_exhausted");
  }
  if (e.kind === "permanent") return failedOutcome(st, id, c.round, e.code);
  if (e.kind === "invalid_payload") {
    return c.attempts >= 2 ? failedOutcome(st, id, c.round, e.code) : retryWait(id, st.now + (TRANSIENT_DELAYS_MS[0] as number), e.code);
  }
  return transient(st, c, source, e.code); // transient, outcome_unknown
}

// ------------------------------------------------------------------ main

export async function handleNutritionLookup(
  msg: unknown, delivery: DeliveryInfo, deps: NutritionConsumerInput,
): Promise<ConsumerOutcome> {
  const v = validateQueueMessage(msg);
  if (!v.ok || v.value.type !== "nutrition.lookup") {
    const reason = v.ok ? "wrong_type" : v.reason;
    safeAlert(deps, "poison_message", { queue: "nutrition", reason, field: v.ok ? "type" : (v.field ?? null) });
    return { kind: "ack", reason: "poison_message" };
  }
  try {
    return await process(v.value, delivery, deps);
  } catch (e) {
    const code = e instanceof DbError ? e.code : "unexpected";
    safeAlert(deps, "nutrition_consumer_error", { code, deliveryAttempt: delivery.deliveryAttempt });
    // Claimed rows keep their lease; a later delivery or the sweeper takes them over when it expires.
    return { kind: "retry", delaySeconds: backoffSeconds(delivery.deliveryAttempt), reason: `exception:${code}` };
  }
}

async function process(m: NutritionLookupMessage, delivery: DeliveryInfo, deps: NutritionConsumerInput): Promise<ConsumerOutcome> {
  const counter = countingDb(deps.db);
  const now = deps.clock.now();
  const ctx: MaterialiseContext = deps.materialise ?? {
    policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: DEFAULT_RANKING_VERSION,
  };
  const st: State = {
    deps, db: counter.db, clock: deps.clock, now, limit: deps.statementLimit ?? NUTRITION_STATEMENT_LIMIT, count: counter.count,
    cooldowns: new Map(), budgets: new Map(), policy: ctx.policy, externalProducts: 0, gateOpen: false,
  };
  const batch = Math.min(5, Math.max(1, deps.batchSize ?? 5));
  const ids = m.productIds.slice(0, batch);
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;

  st.gateOpen = await resolveGate(deps);
  const listing = deps.providers.filter((p) => p.source === "listing_embedded");
  const external = deps.providers.filter((p) => p.source !== "listing_embedded");

  // Gate closed: products that need an external lookup are NOT claimed (attempts untouched, no row written, no counter use);
  // listing_embedded and exact-GTIN reuse need no network and are still resolved.
  let claimIds: readonly ProductId[] = ids;
  let preProducts: ClaimedProduct[] | null = null;
  let preReusable: Map<Gtin14, ReusableNutrition> | null = null;
  let heldForGate = 0;
  if (!st.gateOpen) {
    preProducts = await readClaimedProducts(st.db, ids);
    const gs = [...new Set(preProducts.map((p) => asGtin(p.gtin)).filter((g): g is Gtin14 => g !== null))];
    preReusable = gs.length > 0 ? await findReusableNutritionByGtins(st.db, st.clock, gs) : new Map();
    const local: ProductId[] = [];
    for (const p of preProducts) {
      const g = asGtin(p.gtin);
      const re = g === null ? undefined : preReusable.get(g);
      const reusableHit = re !== undefined && (re.source === "usda_fdc" || re.source === "open_food_facts");
      if (reusableHit || (await listingOutcome(st, listing, p, { productId: p.productId, round: 1, attempts: 1 })) !== null) local.push(p.productId);
      else heldForGate++;
    }
    claimIds = local;
  }

  // N2: claim. Only owned ids are processed (done, fresh, not yet due or leased elsewhere are skipped).
  const claimed = claimIds.length === 0 ? [] : await claimNutritionLookups(st.db, st.clock, claimIds, leaseMs);
  const byId = new Map(claimed.map((c) => [c.productId, c]));
  const outcomes: LookupOutcome[] = [];
  const effective: LookupOutcome[] = [];
  const persisted: PersistedOutcome[] = [];

  if (claimed.length > 0) {
    // N3: product facts + GTIN reuse
    const owned = new Set(claimed.map((c) => c.productId));
    const products = preProducts !== null ? preProducts.filter((p) => owned.has(p.productId)) : await readClaimedProducts(st.db, claimed.map((c) => c.productId));
    const gtins = [...new Set(products.map((p) => asGtin(p.gtin)).filter((g): g is Gtin14 => g !== null))];
    const reusable = preReusable !== null ? preReusable : gtins.length > 0 ? await findReusableNutritionByGtins(st.db, st.clock, gtins) : new Map();

    const pending: { p: ClaimedProduct; c: ClaimedLookup }[] = [];
    const resolved = new Map<ProductId, LookupOutcome>();
    for (const p of products) {
      const c = byId.get(p.productId);
      if (c === undefined) continue;
      // (a) listing_embedded with an identified basis: at most high, never verified.
      const lo = await listingOutcome(st, listing, p, c);
      if (lo !== null) {
        resolved.set(p.productId, lo);
        continue;
      }
      // (b) exact GTIN-14 reuse of an unexpired usda/off record
      const g = asGtin(p.gtin);
      const re = g === null ? undefined : reusable.get(g);
      if (re !== undefined && (re.source === "usda_fdc" || re.source === "open_food_facts")) {
        resolved.set(p.productId, matchedFrom(st, p.productId, null, {
          nutritionId: re.nutritionId, source: re.source, method: "barcode_exact", score: 100, confidence: "verified",
          matchedName: null, matchedBrand: null, expiresAt: re.expiresAt,
        }, c));
        continue;
      }
      pending.push({ p, c });
    }
    st.externalProducts = pending.length;
    // (c)-(e) external providers, one product at a time (calls are sequential; no timers).
    for (const { p, c } of pending) {
      resolved.set(p.productId, await lookupExternal(st, external, p, c));
    }
    for (const c of claimed) {
      const o = resolved.get(c.productId);
      // A claimed product that vanished from the read cannot be matched; park it rather than leave it leased.
      outcomes.push(o ?? retryWait(c.productId, st.now + BUDGET_DEFER_MS, "product_unreadable"));
    }

    // N5/H13: one batch. A per-product validation failure must not sink the other products.
    const res = await persist(st, outcomes);
    persisted.push(...res.results);
    effective.push(...res.effective);
  }

  // Counters / finalize (N6). `settled` = products this delivery moved out of in_progress into a terminal-for-now state.
  const settled = persisted.filter((o) => o.lookupUpdated && o.status !== "retry_wait").length;
  let superseded = false;
  if (m.searchId !== null) {
    const prog = await recordNutritionProgress(st.db, st.clock, m.searchId, settled);
    if (prog !== null) {
      const deadlinePassed = prog.nutritionDeadlineAt !== null && (prog.nutritionDeadlineAt as number) <= (now as number);
      const redelivery = claimed.length === 0 && delivery.deliveryAttempt > 1;
      if (prog.shouldMaterialise || prog.shouldFinalize || deadlinePassed || redelivery) {
        if (st.count() + FINALIZE_STATEMENTS <= st.limit) {
          const res = await finalizeNutrition(st.db, st.clock, m.searchId, ctx);
          superseded = res.superseded;
          if (res.becameFinal && deps.markSearchCompleted !== undefined) {
            try {
              await deps.markSearchCompleted(m.searchId, now);
            } catch {
              safeAlert(deps, "recent_queries_mark_failed", {});
            }
          }
        } else {
          superseded = true; // no room in this invocation: finalize on the next delivery
        }
      }
    }
  }

  safeLog(deps, "nutrition_message", {
    claimed: claimed.length, settled, statements: st.count(), superseded, deliveryAttempt: delivery.deliveryAttempt,
  });

  // N7: ack when nothing remains to wait for; else retry at the earliest next attempt.
  const waits = persisted.filter((o) => o.lookupUpdated && o.status === "retry_wait").map((o) => o.productId);
  let delayMs: number | null = null;
  for (const o of effective) {
    if (o.kind === "retry_wait" && waits.includes(o.productId)) {
      const d = (o.nextAttemptAt as number) - (now as number);
      delayMs = delayMs === null ? d : Math.min(delayMs, d);
    }
  }
  if (heldForGate > 0) delayMs = delayMs === null ? DISABLED_DELAY_MS : Math.min(delayMs, DISABLED_DELAY_MS);
  if (superseded) {
    if (delivery.deliveryAttempt >= delivery.maxDeliveries) {
      // Bounded: the rows are persisted; the deadline sweeper's recount will materialise. Loud, never silent.
      safeAlert(deps, "materialise_superseded_exhausted", { searchId: m.searchId, deliveryAttempt: delivery.deliveryAttempt });
      return waits.length > 0 && delayMs !== null
        ? { kind: "retry", delaySeconds: clampSeconds(delayMs), reason: "retry_wait" }
        : { kind: "ack", reason: "superseded_left_to_sweeper" };
    }
    const s = Math.min(60, SUPERSEDED_RETRY_SECONDS * 2 ** Math.min(Math.max(delivery.deliveryAttempt, 1) - 1, 4));
    const w = delayMs === null ? s : Math.min(s, clampSeconds(delayMs));
    return { kind: "retry", delaySeconds: w, reason: "materialise_superseded" };
  }
  if (delayMs !== null) return { kind: "retry", delaySeconds: clampSeconds(delayMs), reason: heldForGate > 0 ? "live_gate_closed" : "retry_wait" };
  return { kind: "ack", reason: claimed.length === 0 ? "nothing_claimed" : "settled" };
}

async function resolveGate(deps: NutritionConsumerInput): Promise<boolean> {
  try {
    if (deps.liveGate !== undefined) return (await deps.liveGate()) === true;
    if (deps.config !== undefined) return evaluateLiveGate(deps.config).open === true;
  } catch {
    // fall through: fail closed
  }
  return false;
}

async function listingOutcome(
  st: State, listing: readonly NutritionProvider[], p: ClaimedProduct, c: ClaimedLookup,
): Promise<LookupOutcome | null> {
  if (listing.length === 0 || p.listingNutritionId === null) return null;
  const query: NutritionQuery = { productId: p.productId, title: p.title, brand: p.brand, gtins: [] };
  const budget = createCallBudget(0);
  for (const provider of listing) {
    let r;
    try {
      r = await provider.lookup(query, budget, st.deps.signal);
    } catch {
      continue;
    }
    if (!r.ok) continue;
    const own = `listing_embedded:${p.productId}` as NutritionId;
    for (const cand of r.value) {
      const f = cand.facts;
      if (f.source !== "listing_embedded" || f.nutritionId !== own || f.sourceRef !== p.productId) continue;
      if (f.basis === null || f.basisIssue !== null) continue; // basis not identified: the lookup continues to USDA/OFF
      return matchedFrom(st, p.productId, f, {
        nutritionId: f.nutritionId, source: "listing_embedded", method: "listing_embedded", score: 100, confidence: "high",
        matchedName: f.name, matchedBrand: f.brand, expiresAt: f.expiresAt,
      }, c);
    }
  }
  return null;
}

async function persist(
  st: State, outcomes: readonly LookupOutcome[],
): Promise<{ readonly results: PersistedOutcome[]; readonly effective: LookupOutcome[] }> {
  try {
    return { results: await persistLookupOutcomes(st.db, st.clock, outcomes), effective: [...outcomes] };
  } catch (e) {
    if (!(e instanceof DbError) || e.code !== "invalid_input") throw e;
  }
  // Rare path: some candidate failed repository validation. Persist the non-matched outcomes together, each matched one alone;
  // a matched outcome that is refused becomes `failed` (never a stored match, never no_match).
  const results: PersistedOutcome[] = [];
  const effective: LookupOutcome[] = [];
  const plain = outcomes.filter((o) => o.kind !== "matched");
  if (plain.length > 0) {
    results.push(...(await persistLookupOutcomes(st.db, st.clock, plain)));
    effective.push(...plain);
  }
  const rejected: LookupOutcome[] = [];
  for (const o of outcomes) {
    if (o.kind !== "matched") continue;
    if (st.count() + 8 > st.limit) {
      rejected.push(retryWait(o.productId, st.now + BUDGET_DEFER_MS, "statement_budget"));
      continue;
    }
    try {
      results.push(...(await persistLookupOutcomes(st.db, st.clock, [o])));
      effective.push(o);
    } catch (e) {
      if (!(e instanceof DbError) || e.code !== "invalid_input") throw e;
      rejected.push({
        kind: "failed", productId: o.productId, errorCode: "candidate_rejected",
        nextAttemptAt: (st.now + st.policy.nutritionFailedRetryMs) as EpochMs,
      });
    }
  }
  if (rejected.length > 0) {
    results.push(...(await persistLookupOutcomes(st.db, st.clock, rejected)));
    effective.push(...rejected);
  }
  return { results, effective };
}
