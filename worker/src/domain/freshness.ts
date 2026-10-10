// Freshness classification, policy values and the read-time serialiser (data-contracts.md sections 11.1 and 12). Pure: `now` is injected.
import type {
  EpochMs, FreshnessState, FreshnessWindow, IsoTimestamp, NutritionView, PriceView, ProductId, ProductSummary,
  ProteinComputationView, ProteinMetrics, RankedItem, RankedSearchResult, RankedUnverifiedItem, RankWarning,
  SearchId, UnrankableItem, UnrankableReasonDetail, UnverifiedReason, CapacityReason, FreshnessInfo, ItemVerification,
  AnyRankedItem,
} from "@valuescope/contracts";
import type { FreshnessPolicy } from "../internal/freshness";
import { displayMetrics } from "./nutrition";
import type { MaterialisedItem, MaterialisedResult, RankOutcome } from "../internal/materialised";

const H = 3_600_000;
const D = 86_400_000;

export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = {
  searchList: { freshMs: 7 * D, staleMs: 90 * D },
  offerPrice: { freshMs: 7 * D, staleMs: 90 * D },
  productMetadata: { freshMs: 30 * D, staleMs: 180 * D },
  nutritionMatched: { freshMs: 90 * D, staleMs: 180 * D },
  nutritionNoMatch: { baseRetryMs: 7 * D, backoffFactor: 2, maxRetryMs: 28 * D },
  nutritionFailedRetryMs: 24 * H,
  maxLookupRounds: 5,
  emptyPageFreshMs: 24 * H,
};

/** Rule SX: empty results (or any `fetched_empty` page) are cached shortly. */
export function effectiveSearchWindow(
  p: FreshnessPolicy,
  search: { productsTotal: number; anyPageFetchedEmpty: boolean },
): FreshnessWindow {
  return search.productsTotal === 0 || search.anyPageFetchedEmpty
    ? {
        freshMs: Math.min(p.searchList.freshMs, p.emptyPageFreshMs),
        staleMs: Math.min(p.searchList.staleMs, 2 * p.emptyPageFreshMs),
      }
    : p.searchList;
}

/**
 * age = now - asOf. age <= freshMs -> fresh; age <= staleMs -> stale; otherwise expired.
 * A null `asOf` (never observed) has no classification: returns null (never invented as fresh or expired).
 * An `asOf` in the future (clock skew) gives a negative age and is `fresh`.
 */
export function classifyFreshness(asOf: EpochMs, now: EpochMs, w: FreshnessWindow): FreshnessState;
export function classifyFreshness(asOf: EpochMs | null, now: EpochMs, w: FreshnessWindow): FreshnessState | null;
export function classifyFreshness(asOf: EpochMs | null, now: EpochMs, w: FreshnessWindow): FreshnessState | null {
  if (asOf === null) return null;
  const age = (now as number) - (asOf as number);
  if (age <= w.freshMs) return "fresh";
  if (age <= w.staleMs) return "stale";
  return "expired";
}

const iso = (ms: number): IsoTimestamp => new Date(ms).toISOString() as IsoTimestamp;

export function toFreshnessInfo(asOf: EpochMs, now: EpochMs, w: FreshnessWindow): FreshnessInfo {
  return {
    state: classifyFreshness(asOf, now, w),
    asOf: iso(asOf),
    staleAt: iso((asOf as number) + w.freshMs),
    expiresAt: iso((asOf as number) + w.staleMs),
  };
}

// Materialised types live in ../internal/materialised (shared with ranking and the DB/API layers).

export interface ToPublicResultContext {
  readonly now: EpochMs;
  readonly policy: FreshnessPolicy;
  readonly searchId: SearchId;
  readonly sourceSearchId: SearchId;
  readonly servedFrom: "this_search" | "previous_search";
  readonly effectiveSearchWindow: FreshnessWindow;
  /** Why a stale/expired list was served instead of refreshed (capacity state; independent of freshness). Default null. */
  readonly staleReason?: CapacityReason | null;
}

const PRICE_EXPIRED: UnrankableReasonDetail = { code: "price_expired", message: "The price is too old to compare." };

const copyProduct = (p: ProductSummary): ProductSummary => ({
  productId: p.productId, marketplace: p.marketplace, asin: p.asin, identityConfidence: p.identityConfidence,
  title: p.title, brand: p.brand, imageUrl: p.imageUrl, productUrl: p.productUrl, page: p.page, position: p.position,
});
const copyMetrics = (m: ProteinMetrics): ProteinMetrics => ({
  totalProteinG: m.totalProteinG, proteinPerDollar: m.proteinPerDollar,
  costPerGramProteinMinor: m.costPerGramProteinMinor, productGramsPerDollar: m.productGramsPerDollar,
});
const copyComputation = (c: ProteinComputationView): ProteinComputationView => ({
  formula: c.formula, proteinGPerBasis: c.proteinGPerBasis, netQuantityG: c.netQuantityG, netQuantityMl: c.netQuantityMl,
  servingsTotal: c.servingsTotal, packCount: c.packCount, packCountState: c.packCountState, quantityState: c.quantityState,
  notes: c.notes.map((n) => n),
});
const copyReason = (r: UnrankableReasonDetail): UnrankableReasonDetail => ({ code: r.code, message: r.message });

const cmpNullLast = (a: number | null, b: number | null): number => {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
};
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** proteinPerDollar desc, price asc, totalProteinG desc, productId asc. */
function compareRanked(a: RankedItem | RankedUnverifiedItem, b: RankedItem | RankedUnverifiedItem): number {
  return (
    b.metrics.proteinPerDollar - a.metrics.proteinPerDollar ||
    cmpNullLast(a.price.amountMinor, b.price.amountMinor) ||
    b.metrics.totalProteinG - a.metrics.totalProteinG ||
    cmpStr(a.productId, b.productId)
  );
}

export function toPublicResult(m: MaterialisedResult, ctx: ToPublicResultContext): RankedSearchResult {
  const { now, policy } = ctx;
  const ranked: RankedItem[] = [];
  const unverified: RankedUnverifiedItem[] = [];
  const unrankable: UnrankableItem[] = [];

  for (const it of m.items) {
    const priceFreshness = classifyFreshness(it.price.observedAt, now, policy.offerPrice);
    const price: PriceView = {
      amountMinor: it.price.amountMinor, currency: it.price.currency, listPriceMinor: it.price.listPriceMinor,
      availability: it.price.availability, state: it.price.state,
      observedAt: it.price.observedAt === null ? null : iso(it.price.observedAt),
      freshness: priceFreshness,
    };
    const nutrition: NutritionView | null = it.nutrition
      ? (() => {
          const n = it.nutrition;
          return {
            source: n.source, sourceRef: n.sourceRef, method: n.method, matchConfidence: n.matchConfidence,
            matchScore: n.matchScore, verified: n.verified, matchedName: n.matchedName, basis: n.basis,
            proteinGPerBasis: n.proteinGPerBasis, servingSizeText: n.servingSizeText,
            freshness: classifyFreshness(n.matchedAt, now, policy.nutritionMatched),
          };
        })()
      : null;

    // Demotion only ever moves an item towards unrankable; nothing is promoted at read time.
    let outcome: RankOutcome = it.outcome;
    const priceExpired = priceFreshness === "expired";
    if (priceExpired && outcome.rankStatus !== "unrankable") {
      outcome = { rankStatus: "unrankable", reasons: [PRICE_EXPIRED] };
    }

    const warnings: RankWarning[] = [];
    if (outcome.rankStatus !== "unrankable") {
      if (priceFreshness === "stale") warnings.push("price_stale");
      if (nutrition !== null && nutrition.freshness !== "fresh") warnings.push("nutrition_stale");
      if (it.pageAttributionUnknown) warnings.push("page_attribution_unknown");
    }

    const quantities = outcome.rankStatus !== "unrankable" && outcome.computation.quantityState === "verified" && outcome.computation.packCountState === "verified";
    const v = {
      nutrition: nutrition?.verified === true,
      quantities,
      price: price.state === "verified",
      ranking: outcome.rankStatus === "ranked",
    };
    const verification: ItemVerification = {
      ...v,
      allVerified: v.nutrition && v.quantities && v.price && v.ranking && it.product.asin !== null,
    };
    const base = { productId: it.productId, product: copyProduct(it.product), price, nutrition, warnings, verification };

    if (outcome.rankStatus === "ranked") {
      ranked.push({ ...base, rankStatus: "ranked", rank: 0, metrics: copyMetrics(outcome.metrics), computation: copyComputation(outcome.computation) });
    } else if (outcome.rankStatus === "ranked_unverified") {
      unverified.push({
        ...base, rankStatus: "ranked_unverified", rank: 0, metrics: copyMetrics(outcome.metrics),
        computation: copyComputation(outcome.computation), unverifiedReasons: outcome.unverifiedReasons.map((r) => r),
      });
    } else {
      unrankable.push({ ...base, rankStatus: "unrankable", reasons: outcome.reasons.map(copyReason) });
    }
  }

  ranked.sort(compareRanked);
  unverified.sort(compareRanked);
  // A non-finite position sorts last (same mapping as ranking.ts); a plain subtraction would give NaN and break transitivity.
  const pos = (n: number): number => (Number.isFinite(n) ? n : Number.POSITIVE_INFINITY);
  unrankable.sort((a, b) => {
    const pa = pos(a.product.position), pb = pos(b.product.position);
    return (pa < pb ? -1 : pa > pb ? 1 : 0) || cmpStr(a.productId, b.productId);
  });
  // Display rounding happens once, after sorting on the unrounded values (nutrition-normalization section 8).
  const rankedOut = ranked.map((x, i): RankedItem => ({
    productId: x.productId, product: x.product, price: x.price, nutrition: x.nutrition, warnings: x.warnings,
    verification: x.verification, rankStatus: "ranked", rank: i + 1, metrics: copyMetrics(displayMetrics(x.metrics)),
    computation: x.computation,
  }));
  const unverifiedOut = unverified.map((x, i): RankedUnverifiedItem => ({
    productId: x.productId, product: x.product, price: x.price, nutrition: x.nutrition, warnings: x.warnings,
    verification: x.verification, rankStatus: "ranked_unverified", rank: i + 1, metrics: copyMetrics(displayMetrics(x.metrics)),
    computation: x.computation, unverifiedReasons: x.unverifiedReasons,
  }));

  return {
    searchId: ctx.searchId,
    sourceSearchId: ctx.sourceSearchId,
    servedFrom: ctx.servedFrom,
    staleReason: ctx.staleReason ?? null,
    rankingVersion: m.rankingVersion,
    computedAt: iso(m.computedAt),
    asOf: iso(m.asOf),
    freshness: toFreshnessInfo(m.asOf, now, ctx.effectiveSearchWindow),
    counts: {
      ranked: rankedOut.length,
      rankedUnverified: unverifiedOut.length,
      unrankable: unrankable.length,
      total: rankedOut.length + unverifiedOut.length + unrankable.length,
    },
    ranked: rankedOut,
    rankedUnverified: unverifiedOut,
    unrankable,
  };
}

export type { AnyRankedItem };
