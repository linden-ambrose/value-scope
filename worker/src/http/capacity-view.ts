// M6 read-time capacity class (data-contracts.md section 14, provider-budget.md sections 8.3-8.5). Pure: `now` is injected,
// no D1, no fetch. It runs the same decision functions the reserve path uses (decideCapacity -> decideRefresh, same
// config) on the read-time rows, and its single result feeds SearchSummary.capacity, results.staleReason and the ETag C
// token, so those three can never disagree with each other. It is a read-time projection, not the reserve itself: see the
// shadow-pass note on computeCapacityOutcome for the one known (fail-safe) divergence.
import type { CapacityReason, EpochMs, FreshnessState, IsoTimestamp } from "@valuescope/contracts";
import { DEFAULT_BUDGET_CONFIG, decideCapacity, decideRefresh, deriveCapacityResetsAt, usedFraction } from "../domain/budget";
import type { BudgetPolicyConfig } from "../domain/budget";
import type { CapacityState, CapacityView } from "./contracts";

/** The BudgetPolicyConfig subset decideCapacity/decideRefresh (and the guard used for resetsAt) read. */
export type CapacityViewConfig = Pick<
  BudgetPolicyConfig,
  "openShareNewPct" | "openShareRepeatPct" | "boundaryGuardMin" | "refreshMinRequestsNormal" | "refreshMinRequestsLow" | "lowHeadroomUsedFraction"
>;

export interface CapacityViewInput {
  /** F: freshness class of the served list; null while asOf is null. */
  readonly freshness: FreshnessState | null;
  /** budget_periods + runtime_flags rows; null when the period row is not open or the read failed (=> UNKNOWN). */
  readonly capacity: CapacityState | null;
  /** Exact-string gate result of SCRAPING_ENABLED (=== "true"), already evaluated by the caller. */
  readonly configScrapingEnabled: boolean;
  readonly now: EpochMs;
  /** recent_queries.curated for the search's key. */
  readonly curated: boolean;
  /** recent_queries.requests_since_scrape for the search's key. */
  readonly requestsSinceScrape: number;
  /** REQUIRED: reservationUnits(view.pagesRequested, config.recordsPerPageEstimate). Invalid => usage check unknown. */
  readonly units: number;
  /** True when this search's refresh is already running (status queued|fetching while a previous list is served). */
  readonly refreshInFlight: boolean;
  /** Defaults to DEFAULT_BUDGET_CONFIG; pass the same config the reserve path uses. */
  readonly config?: CapacityViewConfig;
}

export interface CapacityOutcome {
  readonly view: CapacityView;
  /** results.staleReason: any CapacityReason (including low_demand) or null when fresh / a refresh would be admitted. */
  readonly staleReason: CapacityReason | null;
}

const FRESH_VIEW: CapacityView = Object.freeze({ reason: null, resetsAt: null, etagClass: "0" });
/** D-unknown-capacity (docs/m6-plan.md): unknown period/usage is never "allowance used up" and never carries a reset. */
const UNKNOWN: CapacityOutcome = Object.freeze({
  view: Object.freeze({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" }) as CapacityView,
  staleReason: "period_boundary",
});
const DISABLED_NO_RESET: CapacityOutcome = Object.freeze({
  view: Object.freeze({ reason: "scraping_disabled", resetsAt: null, etagClass: "scraping_disabled" }) as CapacityView,
  staleReason: "scraping_disabled",
});

type BudgetReason = Exclude<CapacityReason, "low_demand">;

const isNonNegInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
const isPosInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

/**
 * The single "usage is known" predicate shared by this read view and the POST create gate (handlers-public createGate):
 * used and ceiling are non-negative integers and units is a positive integer. Not known => period_boundary, resetsAt null.
 */
export function usageKnown(s: CapacityState, units: number): boolean {
  return isNonNegInt(s.used) && isNonNegInt(s.ceiling) && isPosInt(units);
}

/**
 * ETag C token (contracts.ts CapacityView.etagClass): "0" for no reason; otherwise the reason, suffixed
 * `@<epochSeconds of resetsAt>` when resetsAt is non-null, so a changed or vanished reset time changes the ETag.
 * Only [A-Za-z0-9_@] characters (reason values are snake_case; the suffix is a non-negative integer).
 */
export function capacityEtagClass(reason: BudgetReason | null, resetsAt: IsoTimestamp | null): string {
  if (reason === null) return "0";
  if (resetsAt === null) return reason;
  const t = Date.parse(resetsAt);
  return Number.isFinite(t) && t >= 0 ? `${reason}@${Math.floor(t / 1000)}` : reason;
}

function refused(reason: BudgetReason, now: number, guardMin: number): CapacityOutcome {
  const resetsAt: IsoTimestamp | null = deriveCapacityResetsAt(reason, now, now, guardMin);
  return { view: { reason, resetsAt, etagClass: capacityEtagClass(reason, resetsAt) }, staleReason: reason };
}

function isBudgetReason(r: CapacityReason | null): r is BudgetReason {
  return r !== null && r !== "low_demand";
}

/**
 * Fail-closed choices (a stale list is never reported as "refreshable" on missing information):
 *  - refresh already in flight for this search                                    -> no reason, etag "0" (no notice)
 *  - config flag off, runtime flag / external trip / period tripped off or unknown -> scraping_disabled, resetsAt null
 *  - CapacityState null, or used/ceiling/units not a valid integer (UNKNOWN)        -> period_boundary, resetsAt null
 *  - period does not contain `now` / boundary guard / shadows pending             -> period_boundary (derived resetsAt)
 *  - allowance_exhausted only when used is a valid non-negative integer and decideCapacity refuses on it
 *  - unknown usage fraction in decideRefresh                                      -> headroom_reserved
 *  - any unexpected exception                                                     -> UNKNOWN (period_boundary, resetsAt null)
 * resetsAt is only ever deriveCapacityResetsAt (publicResetsAt) output: null when unknowable.
 *
 * Shadow-pass divergence (fail-safe, accepted): when the period row says shadowsDone = false this view reports
 * period_boundary, while the reserve path would first run the lazy shadow pass and might then admit. The read view can
 * only be more conservative than the reserve, never less; the next read after the pass converges.
 */
export function computeCapacityOutcome(i: CapacityViewInput): CapacityOutcome {
  try {
    const f = i.freshness;
    if (f === null || f === "fresh") return { view: FRESH_VIEW, staleReason: null };
    if (i.refreshInFlight === true) return { view: FRESH_VIEW, staleReason: null };
    const cfg: CapacityViewConfig = i.config ?? DEFAULT_BUDGET_CONFIG;
    const now = i.now as number;
    if (i.configScrapingEnabled !== true) return DISABLED_NO_RESET;
    const s = i.capacity;
    if (s === null || typeof s !== "object") return UNKNOWN;

    const known = usageKnown(s, i.units);
    const queryClass = i.curated === true ? "curated" : "repeat";
    const decision = decideCapacity({
      now,
      units: i.units,
      queryClass,
      switches: {
        configEnabled: true,
        runtimeEnabled: s.scrapingEnabled,
        externalTrip: s.externalTrip,
        periodTripped: typeof s.tripped === "boolean" ? s.tripped : null,
        shadowsDone: typeof s.shadowsDone === "boolean" ? s.shadowsDone : null,
      },
      period: { startsAt: s.startsAt as number, endsAt: s.endsAt as number, ceiling: s.ceiling },
      used: s.used,
      config: cfg,
    });
    const refusal: CapacityReason | null = decision.ok ? null : decision.reason;
    if (refusal === "allowance_exhausted" && !known) return UNKNOWN;
    const frac = s.used === null ? null : usedFraction(s.used, s.ceiling);
    const refresh = decideRefresh({
      ageState: f,
      usedFraction: frac,
      requestsSinceScrape: i.requestsSinceScrape,
      curated: i.curated === true,
      capacityRefusal: refusal,
      config: cfg,
    });
    const staleReason = refresh.staleReason;
    if (!isBudgetReason(staleReason)) return { view: FRESH_VIEW, staleReason }; // refresh admitted, or demand-only (low_demand)
    return refused(staleReason, now, cfg.boundaryGuardMin);
  } catch {
    return UNKNOWN; // D-unknown-capacity: an exception means the class is unknown, not that scraping is switched off
  }
}

export function computeCapacityView(i: CapacityViewInput): CapacityView {
  return computeCapacityOutcome(i).view;
}
