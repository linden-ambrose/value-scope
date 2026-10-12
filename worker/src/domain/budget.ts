// Pure provider-budget policy (provider-budget.md sections 3, 4, 6, 8, 10, 11). No I/O, no clock reads, no SQL.
// Every function takes `now` explicitly. Unknown or invalid inputs fail closed (refuse / do not refresh).
import type { CapacityReason, EpochMs, FreshnessState, IsoTimestamp } from "@valuescope/contracts";
import type { QueryClass } from "../internal/enums";

const MIN_MS = 60_000;
const H_MS = 3_600_000;
const D_MS = 86_400_000;

// ---------------------------------------------------------------- configuration (section 4)

export interface BudgetPolicyConfig {
  readonly allowance: number; // BUDGET_ALLOWANCE
  readonly safetyMarginPct: number; // BUDGET_SAFETY_MARGIN_PCT
  readonly recordsPerPageEstimate: number; // RECORDS_PER_PAGE_ESTIMATE
  readonly maxPages: number; // MAX_PAGES
  readonly openShareNewPct: number; // OPEN_SHARE_NEW_PCT
  readonly openShareRepeatPct: number; // OPEN_SHARE_REPEAT_PCT
  readonly refreshMinRequestsNormal: number; // REFRESH_MIN_REQUESTS_NORMAL
  readonly refreshMinRequestsLow: number; // REFRESH_MIN_REQUESTS_LOW
  readonly lowHeadroomUsedFraction: number; // LOW_HEADROOM_USED_FRACTION
  readonly boundaryGuardMin: number; // BOUNDARY_GUARD_MIN
  readonly uncertainTripPct: number; // UNCERTAIN_TRIP_PCT
  readonly boundaryShadowWindowMin: number; // BOUNDARY_SHADOW_WINDOW_MIN
  readonly boundaryShadowTtlH: number; // BOUNDARY_SHADOW_TTL_H
  readonly driftTripPct: number; // DRIFT_TRIP_PCT
}

export const DEFAULT_BUDGET_CONFIG: BudgetPolicyConfig = {
  allowance: 5000,
  safetyMarginPct: 10,
  recordsPerPageEstimate: 80,
  maxPages: 3,
  openShareNewPct: 70,
  openShareRepeatPct: 90,
  refreshMinRequestsNormal: 3,
  refreshMinRequestsLow: 10,
  lowHeadroomUsedFraction: 0.8,
  boundaryGuardMin: 30,
  uncertainTripPct: 10,
  boundaryShadowWindowMin: 120,
  boundaryShadowTtlH: 24,
  driftTripPct: 25,
};

/** Critical tier threshold; the doc fixes 0.90 and gives it no configuration name (section 8.3). */
export const CRITICAL_USED_FRACTION = 0.9;

const isNonNegInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isPosInt = (n: unknown): n is number => isNonNegInt(n) && n > 0;
const isPct = (n: unknown): n is number => isNonNegInt(n) && n <= 100;

// ---------------------------------------------------------------- capacity arithmetic (section 3, 6, 8.4)

/** floor(allowance x (100 - margin) / 100). Invalid input yields 0 (nothing may be planned). */
export function ceiling(allowance: number, safetyMarginPct: number): number {
  if (!isNonNegInt(allowance) || !isPct(safetyMarginPct)) return 0;
  return Math.floor((allowance * (100 - safetyMarginPct)) / 100);
}

/** Cold searches per month = floor(ceiling / (pages x recordsPerPage)). Invalid input yields 0. */
export function coldSearchesPerMonth(ceilingUnits: number, pages: number, recordsPerPage: number): number {
  if (!isNonNegInt(ceilingUnits) || !isPosInt(pages) || !isPosInt(recordsPerPage)) return 0;
  return Math.floor(ceilingUnits / (pages * recordsPerPage));
}

/** Integer limit floor(ceiling x pct / 100) bound to L3 as ?7. Invalid input yields 0 (refuse everything). */
export function classShareLimit(ceilingUnits: number, pct: number): number {
  if (!isNonNegInt(ceilingUnits) || !isPct(pct)) return 0;
  return Math.floor((ceilingUnits * pct) / 100);
}

/** public_new -> OPEN_SHARE_NEW_PCT, repeat -> OPEN_SHARE_REPEAT_PCT, curated -> 100. */
export function classLimit(
  ceilingUnits: number,
  queryClass: QueryClass,
  cfg: Pick<BudgetPolicyConfig, "openShareNewPct" | "openShareRepeatPct"> = DEFAULT_BUDGET_CONFIG,
): number {
  switch (queryClass) {
    case "public_new":
      return classShareLimit(ceilingUnits, cfg.openShareNewPct);
    case "repeat":
      return classShareLimit(ceilingUnits, cfg.openShareRepeatPct);
    case "curated":
      return classShareLimit(ceilingUnits, 100);
    default:
      return 0; // unknown class: fail closed
  }
}

/**
 * Reservation units = pages x recordsPerPage (default 80), or min(that, providerRecordCap) when a verified cap is
 * used (section 6). Throws RangeError for pages outside 1..5 or non-positive-integer estimate/cap: callers validate
 * `pages` at the API edge, so this is a programming error and must not silently under-reserve.
 */
export function reservationUnits(
  pages: number,
  recordsPerPageEstimate: number = DEFAULT_BUDGET_CONFIG.recordsPerPageEstimate,
  providerRecordCap?: number | null,
): number {
  if (!Number.isInteger(pages) || pages < 1 || pages > 5) throw new RangeError(`pages must be an integer 1..5, got ${pages}`);
  if (!isPosInt(recordsPerPageEstimate)) throw new RangeError("recordsPerPageEstimate must be a positive integer");
  const base = pages * recordsPerPageEstimate;
  if (providerRecordCap === undefined || providerRecordCap === null) return base;
  if (!isPosInt(providerRecordCap)) throw new RangeError("providerRecordCap must be a positive integer");
  return Math.min(base, providerRecordCap);
}

// ---------------------------------------------------------------- period key and boundary guard (section 11)

export interface PeriodBounds {
  readonly periodKey: string; // 'YYYY-MM' (UTC)
  readonly startsAt: EpochMs;
  readonly endsAt: EpochMs; // UTC start of the next month
}

/** UTC calendar month containing `now`. Throws RangeError for a non-finite or out-of-range instant. */
export function periodBounds(now: number): PeriodBounds {
  if (!Number.isFinite(now)) throw new RangeError("now must be a finite epoch ms");
  const d = new Date(now);
  const y = d.getUTCFullYear();
  if (Number.isNaN(y) || y < 0 || y > 9999) throw new RangeError("now out of supported range");
  const m = d.getUTCMonth();
  const startsAt = Date.UTC(y, m, 1);
  const endsAt = Date.UTC(y, m + 1, 1); // Dec rolls to Jan of y + 1
  const periodKey = `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}`;
  return { periodKey, startsAt: startsAt as EpochMs, endsAt: endsAt as EpochMs };
}

export function periodKey(now: number): string {
  return periodBounds(now).periodKey;
}

export interface BoundaryGuardResult {
  readonly blocked: boolean;
  /** boundary + guard when blocked (the doc's retry.nextRetryAt); null otherwise. */
  readonly retryAt: EpochMs | null;
}

/** True when `now` is in [boundary - guard, boundary + guard). Fail-closed at the early edge, open at boundary + guard. */
export function inGuardWindow(now: number, boundary: number, guardMin: number): boolean {
  // Invalid input counts as "inside the guard" (blocked): fail closed.
  if (!Number.isFinite(now) || !Number.isFinite(boundary) || !isNonNegInt(guardMin)) return true;
  const g = guardMin * MIN_MS;
  return now >= boundary - g && now < boundary + g;
}

/**
 * No new trigger within `guardMin` minutes before or after a UTC month boundary (section 11). The early edge
 * (boundary - guard exactly) is blocked, boundary + guard exactly is allowed (the doc's nextRetryAt = boundary + guard
 * must be a time at which a trigger is accepted). An invalid clock or guard blocks.
 */
export function boundaryGuard(now: number, guardMin: number = DEFAULT_BUDGET_CONFIG.boundaryGuardMin): BoundaryGuardResult {
  if (!Number.isFinite(now) || !isNonNegInt(guardMin)) return { blocked: true, retryAt: null };
  let bounds: PeriodBounds;
  try {
    bounds = periodBounds(now);
  } catch {
    return { blocked: true, retryAt: null }; // out-of-range clock: fail closed
  }
  const { startsAt, endsAt } = bounds;
  for (const boundary of [startsAt, endsAt]) {
    if (inGuardWindow(now, boundary, guardMin)) return { blocked: true, retryAt: (boundary + guardMin * MIN_MS) as EpochMs };
  }
  return { blocked: false, retryAt: null };
}

/** L9a window start: boundary - BOUNDARY_SHADOW_WINDOW_MIN (an entry is shadowed when its trigger time is >= this). */
export function shadowWindowStart(boundary: number, windowMin: number = DEFAULT_BUDGET_CONFIG.boundaryShadowWindowMin): EpochMs {
  // Bound into SQL (L9a ?5): throw rather than hand a NaN/garbage cutoff to a statement.
  if (!Number.isFinite(boundary) || !isNonNegInt(windowMin)) throw new RangeError("invalid shadow window input");
  return (boundary - windowMin * MIN_MS) as EpochMs;
}

/**
 * Whether a still non-terminal (requested/triggered) reservation of the ending period gets a boundary shadow:
 * COALESCE(triggered_at, requested_at) >= boundary - window (L9a; inclusive). Conservative on invalid input: any
 * unusable time or window shadows (true) unless the snapshot is known terminal (`snapshotNonTerminal === false`);
 * a non-boolean flag is treated as non-terminal.
 */
export function isShadowCandidate(
  requestedOrTriggeredAt: number,
  boundary: number,
  snapshotNonTerminal: boolean,
  windowMin: number = DEFAULT_BUDGET_CONFIG.boundaryShadowWindowMin,
): boolean {
  if (snapshotNonTerminal === false) return false;
  if (!Number.isFinite(requestedOrTriggeredAt) || !Number.isFinite(boundary) || !isNonNegInt(windowMin)) return true;
  return requestedOrTriggeredAt >= boundary - windowMin * MIN_MS;
}

/** L9d cutoff: shadows with created_at <= now - TTL expire (inclusive; 24 h exactly expires). */
export function shadowExpiryCutoff(now: number, ttlH: number = DEFAULT_BUDGET_CONFIG.boundaryShadowTtlH): EpochMs {
  // Bound into SQL (L9d ?3 - ?4): throw on unusable input rather than expire (or fail to expire) on a garbage cutoff.
  if (!Number.isFinite(now) || !isPosInt(ttlH)) throw new RangeError("invalid shadow TTL input");
  return (now - ttlH * H_MS) as EpochMs;
}

/**
 * Time-only half of L9d. Callers MUST also require the shadow's snapshot status to be requested|triggered|failed|
 * canceled: a shadow whose snapshot is ready/ingested is NEVER expired (L9c converts it to reconciled first).
 */
export function isShadowExpired(createdAt: number, now: number, ttlH: number = DEFAULT_BUDGET_CONFIG.boundaryShadowTtlH): boolean {
  // Invalid time or TTL never expires (expiring releases the hold: not conservative).
  if (!Number.isFinite(createdAt) || !Number.isFinite(now) || !isPosInt(ttlH)) return false;
  return createdAt <= now - ttlH * H_MS;
}

/** Close-out runs at or after ends_at + BOUNDARY_GUARD_MIN (L9b). */
export function isCloseOutDue(now: number, endsAt: number, guardMin: number = DEFAULT_BUDGET_CONFIG.boundaryGuardMin): boolean {
  // Close-out expires holds: invalid input is never "due".
  if (!Number.isFinite(now) || !Number.isFinite(endsAt) || !isNonNegInt(guardMin)) return false;
  return now >= endsAt + guardMin * MIN_MS;
}

// ---------------------------------------------------------------- reserve decision (L3 + its refusal classification)

/** `null` means "could not be determined": every null fails closed. */
export interface CapacitySwitches {
  readonly configEnabled: boolean | null; // SCRAPING_ENABLED
  readonly runtimeEnabled: boolean | null; // runtime_flags.scraping_enabled
  readonly externalTrip: boolean | null; // runtime_flags.external_trip
  readonly periodTripped: boolean | null; // budget_periods.tripped
  readonly shadowsDone: boolean | null; // budget_periods.shadows_done = 1
}

export interface CapacityInput {
  readonly now: number;
  readonly units: number; // reservation units
  readonly queryClass: QueryClass;
  readonly switches: CapacitySwitches;
  readonly period: { readonly startsAt: number; readonly endsAt: number; readonly ceiling: number };
  /** reserved + consumed + uncertain + adjust of the open period, or null when unknown. */
  readonly used: number | null;
  readonly config?: Pick<BudgetPolicyConfig, "openShareNewPct" | "openShareRepeatPct" | "boundaryGuardMin">;
}

export type CapacityDecision =
  | { readonly ok: true; readonly classLimit: number; readonly usedAfter: number }
  | { readonly ok: false; readonly reason: CapacityReason; readonly resetsAt: EpochMs };

/**
 * Admit iff the effective switch is on AND outside the boundary guard AND shadows are done AND
 * used + units <= ceiling AND used + units <= classLimit (equality admits; L3 `<=`).
 * Reason precedence follows the L3 classification: switches -> period_boundary -> allowance_exhausted -> headroom_reserved.
 */
export function decideCapacity(input: CapacityInput): CapacityDecision {
  const cfg = input.config ?? DEFAULT_BUDGET_CONFIG;
  const { startsAt, endsAt } = input.period;
  const guardMs = cfg.boundaryGuardMin * MIN_MS;
  // resetsAt is always finite. Fallback chain: the period row's endsAt (next period start) when finite, else the UTC
  // start of the month after `now` when `now` is finite and in range, else 0 (epoch; "no usable reset time").
  const fallbackReset = ((): number => {
    if (Number.isFinite(endsAt)) return Number.isFinite(input.now) ? Math.max(input.now, endsAt) : endsAt;
    try {
      return periodBounds(input.now).endsAt;
    } catch {
      return 0;
    }
  })();
  const nextPeriod = fallbackReset;
  const refuse = (reason: CapacityReason, resetsAt: number): CapacityDecision => ({
    ok: false,
    reason,
    resetsAt: (Number.isFinite(resetsAt) ? resetsAt : fallbackReset) as EpochMs,
  });
  const s = input.switches;

  if (s.configEnabled !== true || s.runtimeEnabled !== true || s.externalTrip !== false || s.periodTripped !== false) {
    return refuse("scraping_disabled", nextPeriod);
  }
  if (!Number.isFinite(input.now) || !Number.isFinite(startsAt) || !Number.isFinite(endsAt) || !isNonNegInt(cfg.boundaryGuardMin)) {
    return refuse("period_boundary", nextPeriod);
  }
  for (const boundary of [startsAt, endsAt]) {
    if (inGuardWindow(input.now, boundary, cfg.boundaryGuardMin)) return refuse("period_boundary", boundary + guardMs);
  }
  // The period row must contain `now`; otherwise the row is not the current period (fail closed).
  if (input.now < startsAt || input.now >= endsAt) return refuse("period_boundary", Math.max(input.now, startsAt + guardMs));
  if (s.shadowsDone !== true) return refuse("period_boundary", Math.max(input.now, startsAt + guardMs));

  if (!isNonNegInt(input.used) || !isPosInt(input.units) || !isNonNegInt(input.period.ceiling)) {
    return refuse("allowance_exhausted", nextPeriod);
  }
  const usedAfter = input.used + input.units;
  if (usedAfter > input.period.ceiling) return refuse("allowance_exhausted", nextPeriod);
  const limit = Math.min(classLimit(input.period.ceiling, input.queryClass, cfg), input.period.ceiling);
  if (usedAfter > limit) return refuse("headroom_reserved", nextPeriod);
  return { ok: true, classLimit: limit, usedAfter };
}

// ---------------------------------------------------------------- headroom and refresh (section 8.3)

export type HeadroomTier = "normal" | "low" | "critical";
export type AgeState = FreshnessState;

/** used / ceiling; null when either input is unusable. */
export function usedFraction(used: number, ceilingUnits: number): number | null {
  if (!isNonNegInt(used) || !isPosInt(ceilingUnits)) return null;
  return used / ceilingUnits;
}

/** normal < low threshold (0.80) <= low < 0.90 <= critical. null for an unusable fraction. */
export function headroomTier(fraction: number | null, lowThreshold: number = DEFAULT_BUDGET_CONFIG.lowHeadroomUsedFraction): HeadroomTier | null {
  if (fraction === null || !Number.isFinite(fraction) || fraction < 0) return null;
  if (typeof lowThreshold !== "number" || !Number.isFinite(lowThreshold) || lowThreshold <= 0 || lowThreshold > CRITICAL_USED_FRACTION) return null;
  if (fraction >= CRITICAL_USED_FRACTION) return "critical";
  if (fraction >= lowThreshold) return "low";
  return "normal";
}

export interface RefreshInput {
  readonly ageState: AgeState;
  readonly usedFraction: number | null;
  readonly requestsSinceScrape: number;
  readonly curated: boolean;
  /** Set when L3 would refuse (exhausted, tripped, disabled, boundary): refresh is never. */
  readonly capacityRefusal?: CapacityReason | null;
  readonly config?: Pick<BudgetPolicyConfig, "refreshMinRequestsNormal" | "refreshMinRequestsLow" | "lowHeadroomUsedFraction">;
}

export interface RefreshDecision {
  readonly action: "serve_cached" | "refresh";
  /** Why a stale/expired list was served instead of refreshed; null when fresh or refreshed. */
  readonly staleReason: CapacityReason | null;
}

export function decideRefresh(input: RefreshInput): RefreshDecision {
  const cfg = input.config ?? DEFAULT_BUDGET_CONFIG;
  const serve = (staleReason: CapacityReason | null): RefreshDecision => ({ action: "serve_cached", staleReason });
  if (input.ageState === "fresh") return serve(null);
  if (input.ageState !== "stale" && input.ageState !== "expired") return serve("headroom_reserved"); // unknown age: fail closed
  if (input.capacityRefusal) return serve(input.capacityRefusal);
  const curated = input.curated === true;
  const f = cfg.lowHeadroomUsedFraction;
  if (
    !isPosInt(cfg.refreshMinRequestsNormal) || !isPosInt(cfg.refreshMinRequestsLow) ||
    typeof f !== "number" || !Number.isFinite(f) || f <= 0 || f > CRITICAL_USED_FRACTION
  ) {
    return serve("headroom_reserved"); // invalid configuration: fail closed
  }
  const tier = headroomTier(input.usedFraction, cfg.lowHeadroomUsedFraction);
  if (tier === null) return serve("headroom_reserved"); // unknown usage: fail closed
  const requests = isNonNegInt(input.requestsSinceScrape) ? input.requestsSinceScrape : 0;
  switch (tier) {
    case "normal":
      return curated || requests >= cfg.refreshMinRequestsNormal ? { action: "refresh", staleReason: null } : serve("low_demand");
    case "low":
      return curated || requests >= cfg.refreshMinRequestsLow ? { action: "refresh", staleReason: null } : serve("low_demand");
    case "critical":
      return curated ? { action: "refresh", staleReason: null } : serve("headroom_reserved");
  }
}

// effectiveSearchWindow (rule SX; 7 d / 90 d, empty 24 h / 48 h) lives in ./freshness; re-exported for budget callers.
export { effectiveSearchWindow } from "./freshness";

// ---------------------------------------------------------------- drift and auto-trip (sections 7, 10)

export interface DriftSample {
  readonly unitsEstimated: number;
  readonly unitsConsumed: number;
}

/** delivered > estimated: an under-estimate that must be alerted (section 7.3). */
export function isUnderEstimate(sample: DriftSample): boolean {
  // Unusable numbers alert (true): never silently "no under-estimate".
  if (!isNonNegInt(sample?.unitsConsumed) || !isPosInt(sample?.unitsEstimated)) return true;
  return sample.unitsConsumed > sample.unitsEstimated;
}

/** Mean over samples of 100 x |consumed - estimated| / estimated. null when empty or any estimate is not positive. */
export function meanAbsoluteDriftPct(samples: readonly DriftSample[]): number | null {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  let sum = 0;
  for (const s of samples) {
    if (s === null || typeof s !== "object" || !isPosInt(s.unitsEstimated) || !isNonNegInt(s.unitsConsumed)) return null;
    sum += (100 * Math.abs(s.unitsConsumed - s.unitsEstimated)) / s.unitsEstimated;
  }
  return sum / samples.length;
}

export const DRIFT_SAMPLE_COUNT = 5;

export type AutoTripReason = "uncertain_too_high" | "drift_too_high" | "used_reached_allowance" | "reconcile_above_ceiling" | "unknown_state";

export interface AutoTripInput {
  readonly allowance: number;
  readonly ceiling: number;
  readonly used: number;
  readonly uncertain: number;
  /** Most recent reconciled reservation entries, newest first; only the first 5 count. */
  readonly recentDrift: readonly DriftSample[];
  /** Authoritative consumed from a manual reconcile, if one just happened. */
  readonly manualReconcileConsumed?: number | null;
  readonly config?: Pick<BudgetPolicyConfig, "uncertainTripPct" | "driftTripPct">;
}

export interface AutoTripDecision {
  readonly trip: boolean;
  readonly reasons: readonly AutoTripReason[];
}

/**
 * (a) uncertain > uncertainTripPct x allowance (strict; 500 of 5,000 does not trip, 501 does);
 * (b) LEGACY mean-drift rule (M2): mean absolute drift of the last 5 reconciled snapshots > driftTripPct (strict; needs exactly 5
 *     samples). SUPERSEDED in M3 by domain/drift.evaluateDriftTrip (4-of-5 anomalous / 5-consecutive-proven-empty, docs/provider-budget.md
 *     section 10): the ledger's autoTrip passes `recentDrift: []` so this rule never runs there; a new caller MUST do the same and use
 *     evaluateDriftTrip, otherwise the old rule is resurrected;
 * (c) used >= allowance; (d) manual reconcile consumed > ceiling (strict).
 * Unusable numbers trip with `unknown_state` (fail closed).
 */
export function evaluateAutoTrip(input: AutoTripInput): AutoTripDecision {
  const cfg = input.config ?? DEFAULT_BUDGET_CONFIG;
  const reasons: AutoTripReason[] = [];
  const validPct = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  if (!validPct(cfg.uncertainTripPct) || !validPct(cfg.driftTripPct)) return { trip: true, reasons: ["unknown_state"] };
  if (!isNonNegInt(input.allowance) || !isNonNegInt(input.ceiling) || !isNonNegInt(input.used) || !isNonNegInt(input.uncertain)) {
    return { trip: true, reasons: ["unknown_state"] };
  }
  if (input.uncertain * 100 > cfg.uncertainTripPct * input.allowance) reasons.push("uncertain_too_high");
  if (!Array.isArray(input.recentDrift)) return { trip: true, reasons: ["unknown_state"] };
  const window = input.recentDrift.slice(0, DRIFT_SAMPLE_COUNT);
  if (window.length === DRIFT_SAMPLE_COUNT) {
    const drift = meanAbsoluteDriftPct(window);
    if (drift === null) reasons.push("unknown_state");
    else if (drift > cfg.driftTripPct) reasons.push("drift_too_high");
  }
  if (input.used >= input.allowance) reasons.push("used_reached_allowance");
  const m = input.manualReconcileConsumed;
  if (m !== undefined && m !== null) {
    if (!isNonNegInt(m)) reasons.push("unknown_state");
    else if (m > input.ceiling) reasons.push("reconcile_above_ceiling");
  }
  return { trip: reasons.length > 0, reasons };
}

/**
 * Auto-tune proposal (section 7.3): ceil(max observed per page x 1.1), computed in integers. Raising applies
 * automatically; lowering needs an admin action. null for an unusable observation.
 */
export function proposeRecordsPerPageEstimate(
  maxObservedPerPage: number,
  current: number,
): { readonly proposed: number; readonly autoApply: boolean } | null {
  if (!isPosInt(maxObservedPerPage) || !isPosInt(current)) return null;
  const proposed = Math.ceil((maxObservedPerPage * 11) / 10);
  return { proposed, autoApply: proposed > current };
}

/** JOB_DEADLINE_MIN default (queue-lifecycle.md): part of the shadow-window rule: minimum 90 = 30 + 2 x 30; the default window is 120. */
export const DEFAULT_JOB_DEADLINE_MIN = 30;

export type BudgetConfigValidation = { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Validates every numeric field of a budget configuration (for the config parser; decideCapacity does not call it).
 * Never throws. Error strings are `<fieldName>: <rule>`, e.g. `boundaryShadowWindowMin: must be >= jobDeadlineMin + 2 * boundaryGuardMin (90)`.
 * NOTE: the doc text "120 = job deadline 30 + 2 x guard 30" is arithmetically 90; the literal formula is enforced
 * (minimum 90 = 30 + 2 x 30; default 120). Unknown extra fields are ignored; a misspelt required field is caught as missing.
 * The safety margin upper bound of 50 percent is a coordinator-set sanity bound, not a number in provider-budget.md.
 */
export function validateBudgetConfig(cfg: BudgetPolicyConfig, opts: { readonly jobDeadlineMin?: number } = {}): BudgetConfigValidation {
  const errors: string[] = [];
  const c = (cfg ?? {}) as Partial<Record<keyof BudgetPolicyConfig, unknown>>;
  const num = (k: keyof BudgetPolicyConfig): number | null => {
    const v = c[k];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      errors.push(`${k}: must be a finite number`);
      return null;
    }
    return v;
  };
  const int = (k: keyof BudgetPolicyConfig, min: number, rule: string): number | null => {
    const v = num(k);
    if (v === null) return null;
    if (!Number.isSafeInteger(v) || v < min) {
      errors.push(`${k}: ${rule}`);
      return null;
    }
    return v;
  };
  const allowance = int("allowance", 1, "must be an integer > 0");
  const margin = int("safetyMarginPct", 0, "must be an integer in [0, 50]");
  if (margin !== null && margin > 50) errors.push("safetyMarginPct: must be an integer in [0, 50]");
  if (allowance !== null && margin !== null && margin <= 50) {
    const ceil = ceiling(allowance, margin);
    if (!(ceil > 0 && ceil <= allowance)) errors.push("ceiling: derived ceiling must be > 0 and <= allowance");
  }
  int("recordsPerPageEstimate", 1, "must be an integer > 0");
  int("maxPages", 1, "must be an integer in [1, 5]");
  if (typeof c.maxPages === "number" && Number.isSafeInteger(c.maxPages) && c.maxPages > 5) errors.push("maxPages: must be an integer in [1, 5]");
  const pctOpen = (k: "openShareNewPct" | "openShareRepeatPct"): number | null => {
    const v = int(k, 1, "must be an integer in (0, 100]");
    if (v !== null && v > 100) {
      errors.push(`${k}: must be an integer in (0, 100]`);
      return null;
    }
    return v;
  };
  const shareNew = pctOpen("openShareNewPct");
  const shareRepeat = pctOpen("openShareRepeatPct");
  if (shareNew !== null && shareRepeat !== null && !(shareNew <= shareRepeat)) {
    errors.push("openShareRepeatPct: must be >= openShareNewPct (shares must not decrease across public_new, repeat, curated=100)");
  }
  const minNormal = int("refreshMinRequestsNormal", 1, "must be an integer >= 1");
  const minLow = int("refreshMinRequestsLow", 1, "must be an integer >= 1");
  if (minNormal !== null && minLow !== null && minLow < minNormal) {
    errors.push("refreshMinRequestsLow: must be >= refreshMinRequestsNormal (low headroom is stricter, section 8.3)");
  }
  const low = num("lowHeadroomUsedFraction");
  if (low !== null && !(low > 0 && low <= CRITICAL_USED_FRACTION)) errors.push(`lowHeadroomUsedFraction: must be in (0, ${CRITICAL_USED_FRACTION}]`);
  const guard = int("boundaryGuardMin", 1, "must be an integer > 0");
  const window = int("boundaryShadowWindowMin", 1, "must be an integer > 0");
  const deadline = opts.jobDeadlineMin === undefined ? DEFAULT_JOB_DEADLINE_MIN : opts.jobDeadlineMin; // null is invalid, not "default"
  if (!isPosInt(deadline)) errors.push("jobDeadlineMin: must be an integer > 0");
  else if (guard !== null && window !== null) {
    const need = deadline + 2 * guard;
    if (window < need) errors.push(`boundaryShadowWindowMin: must be >= jobDeadlineMin + 2 * boundaryGuardMin (${need})`);
  }
  int("boundaryShadowTtlH", 1, "must be an integer > 0");
  for (const k of ["uncertainTripPct", "driftTripPct"] as const) {
    const v = num(k);
    if (v !== null && (v < 0 || v > 100)) errors.push(`${k}: must be in [0, 100]`);
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** 9999-12-31T23:59:59.999Z: the last instant with a four-digit year. */
const MAX_PUBLIC_ISO_MS = 253_402_300_799_999;

/**
 * Public-API form of a reset time: ISO string only when both inputs are finite, nowMs > 0 and the reset is strictly
 * in the future and no later than year 9999; otherwise null (the domain fallback 0 or a past value must never
 * surface as 1970, a past date or an extended-year string).
 */
export function publicResetsAt(resetsAtMs: number, nowMs: number): IsoTimestamp | null {
  if (typeof resetsAtMs !== "number" || typeof nowMs !== "number") return null;
  if (!Number.isFinite(resetsAtMs) || !Number.isFinite(nowMs) || !(resetsAtMs > nowMs)) return null;
  if (!(nowMs > 0) || resetsAtMs > MAX_PUBLIC_ISO_MS) return null; // no 1970 clock, no extended-year strings
  try {
    return new Date(resetsAtMs).toISOString() as IsoTimestamp;
  } catch {
    return null;
  }
}


// ---------------------------------------------------------------- derived capacity reset (public CapacityNotice.resetsAt)

/**
 * Public `CapacityNotice.resetsAt`, DERIVED at read time (the repository persists only the reason; there is no
 * `capacity_resets_at` column). Single source for every public capacity notice:
 *   - allowance_exhausted: the UTC start of the month after the refusal's period (the ledger period of `refusedAtMs`);
 *   - period_boundary: the end of the boundary guard around the refusal's period edge (start + guard when the refusal
 *     fell right after the period start, end + guard when right before it); anything else (e.g. shadow pass still
 *     pending mid-period) has no knowable reset -> null;
 *   - scraping_disabled / headroom_reserved / any unknown reason: null (the switch or class share does not reset by
 *     the calendar, and no reset time is invented).
 * Never throws; null for a non-finite or out-of-range clock, a refusal time, or a result not strictly in the future
 * (a stale notice read after the period rolled over carries no reset), via publicResetsAt.
 */
export function deriveCapacityResetsAt(
  reason: string | null,
  refusedAtMs: number,
  nowMs: number,
  guardMin: number = DEFAULT_BUDGET_CONFIG.boundaryGuardMin,
): IsoTimestamp | null {
  if (reason !== "allowance_exhausted" && reason !== "period_boundary") return null;
  if (typeof refusedAtMs !== "number" || typeof nowMs !== "number" || !Number.isFinite(refusedAtMs) || !Number.isFinite(nowMs)) return null;
  if (!isNonNegInt(guardMin)) return null;
  let p: PeriodBounds;
  try {
    p = periodBounds(refusedAtMs);
  } catch {
    return null;
  }
  if (reason === "allowance_exhausted") return publicResetsAt(p.endsAt, nowMs);
  const guardMs = guardMin * MIN_MS;
  if (refusedAtMs >= p.startsAt && refusedAtMs < p.startsAt + guardMs) return publicResetsAt(p.startsAt + guardMs, nowMs);
  if (refusedAtMs >= p.endsAt - guardMs) return publicResetsAt(p.endsAt + guardMs, nowMs);
  return null;
}
