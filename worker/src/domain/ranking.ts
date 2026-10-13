// Ranking and verification gating (data-contracts.md section 11, nutrition-normalization.md sections 6-9).
// Pure: time is injected through ctx.now; no I/O, no Date.now, no RNG. Produces the TIME-INDEPENDENT materialised form;
// sections, `rank`, warnings, freshness states and verification flags are built at read time by domain/freshness.toPublicResult.
import type {
  AvailabilityState, CurrencyCode, EpochMs, Field, Money, NutritionFacts, NutritionLookupStatus, PageEvidenceKind,
  PriceView, ProductIdentity, ProductNutritionMatch, ProductSummary, Quantity, UnrankableReason, UnrankableReasonDetail,
  UnverifiedReason, UnverifiedWhy,
} from "@valuescope/contracts";
import { MINOR_EXPONENT } from "@valuescope/contracts";
import type { FreshnessPolicy } from "../internal/freshness";
import type { MaterialisedItem, MaterialisedResult, RankOutcome } from "../internal/materialised";
import type { PackagingFacts } from "../internal/records";
import { classifyFreshness } from "./freshness";
import { computeMetrics, computeTotalProtein } from "./nutrition";
import type { TotalProteinResult } from "./nutrition";
import type { NetQuantities, Resolved, Stated } from "./packaging";
import { reasonForWhy, resolveNetQuantity, resolvePackCount } from "./packaging";

/** Decoded row of `products` (database-design.md section 3.1). */
export interface StoredProduct {
  readonly identity: ProductIdentity;
  readonly title: string | null;
  readonly brand: string | null;
  readonly productUrl: string | null;
  readonly imageUrl: string | null;
  readonly metadataFetchedAt: EpochMs;
}

export interface RankingInputItem {
  readonly product: StoredProduct;
  readonly membership: { readonly position: number; readonly page: number | null; readonly attribution: PageEvidenceKind };
  readonly packaging: PackagingFacts;
  readonly price: Field<Money>;
  readonly availability: AvailabilityState;
  readonly priceObservedAt: EpochMs | null;
  readonly match: ProductNutritionMatch | null;
  readonly facts: NutritionFacts | null;
  readonly lookup: NutritionLookupStatus | null;
}

export interface RankingContext {
  readonly now: EpochMs;
  readonly policy: FreshnessPolicy;
  readonly expectedCurrency: CurrencyCode;
  readonly rankingVersion: string;
  readonly asOf: EpochMs;
}

// ---------------------------------------------------------------- reasons

export const UNRANKABLE_MESSAGES: Readonly<Record<UnrankableReason, string>> = {
  price_missing: "No price was found for this listing.",
  price_invalid: "The listing price could not be read reliably.",
  price_expired: "The price is too old to compare.",
  currency_mismatch: "The price is not in the marketplace currency.",
  unavailable: "This product is out of stock.",
  identity_unreliable: "This listing has no reliable product identifier.",
  nutrition_pending: "Nutrition data is still being looked up.",
  nutrition_not_found: "No nutrition data was found for this product.",
  nutrition_lookup_failed: "Nutrition lookup failed; it will be retried.",
  low_confidence_match: "The nutrition data match is too uncertain to use.",
  protein_missing: "The matched nutrition data has no protein value.",
  protein_zero: "The matched nutrition data lists 0 g protein.",
  basis_unknown: "The nutrition data does not say what amount it refers to.",
  basis_mixed: "The nutrition data mixes different amounts (e.g. per serving and per 100 g).",
  serving_size_missing: "The serving size is unknown.",
  servings_per_package_missing: "The number of servings per package is unknown.",
  servings_count_conflict: "The stated number of servings conflicts with the package size.",
  net_quantity_missing: "The package weight or volume is unknown.",
  net_quantity_ambiguous: "The package weight or volume is stated inconsistently or as a range.",
  unit_unsupported: "The package size uses a unit we cannot convert.",
  volume_density_required: "Weight and volume cannot be converted without the product density.",
  multipack_ambiguous: "The number of units in the pack is unclear.",
  implausible_value: "The numbers do not add up (for example more protein than product).",
};

/** Canonical order of unverified reasons (declaration order of UnverifiedReason in data-contracts.md section 11). */
const UNVERIFIED_ORDER: readonly UnverifiedReason[] = [
  "match_confidence_medium", "quantity_inferred", "quantity_approximate", "pack_count_inferred", "servings_inferred",
  "currency_assumed", "price_unverified", "identity_not_asin", "unit_scope_unconfirmed", "label_extracted",
];

const detail = (code: UnrankableReason): UnrankableReasonDetail => ({ code, message: UNRANKABLE_MESSAGES[code] });

function pushUnique<T>(list: T[], ...add: readonly T[]): void {
  for (const x of add) if (!list.includes(x)) list.push(x);
}

// ---------------------------------------------------------------- field adapters (PackagingFacts -> Resolved inputs)

const isCountInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1;

export function packCountOf(p: PackagingFacts): Resolved<number> {
  const f = p.packCount;
  if (f.state === "ambiguous") return { ok: false, state: "ambiguous", ambiguity: f.reason, unrankable: ["multipack_ambiguous"], rule: "F" };
  // A present but corrupt count (0, NaN, 2.5, negative, Infinity) is never replaced by the single-unit default.
  if ((f.state === "verified" || f.state === "unverified") && !isCountInt(f.value)) {
    return { ok: false, state: "ambiguous", ambiguity: "conflicting_sources", unrankable: ["multipack_ambiguous"], rule: "F" };
  }
  if (f.state === "unverified" && isCountInt(f.value)) {
    // The single-unit default is exempt from downgrading; any other unverified count is inferred.
    const exempt = f.why === "assumed_default" && f.value === 1;
    return { ok: true, state: "unverified", value: f.value, why: f.why, reason: exempt ? null : "pack_count_inferred", rule: "F", notes: [] };
  }
  // verified, or missing (cue rules M2-M6, else the M5 default).
  return resolvePackCount({
    structured: f.state === "verified" && isCountInt(f.value) ? f.value : null,
    cues: p.cues, multiplyForm: null, cueWordWithoutNumber: false,
  });
}

export function netOf(p: PackagingFacts, packCount: Resolved<number>): Resolved<NetQuantities> {
  // An unresolved pack count makes the whole-offer quantity unknowable; the pack-count reason is the root cause.
  if (!packCount.ok) return { ok: false, state: "ambiguous", ambiguity: packCount.ambiguity, unrankable: packCount.unrankable, rule: "C" };
  const u = p.unitNetQuantity;
  const t = p.totalNetQuantity;
  if (u.state === "ambiguous" || t.state === "ambiguous") {
    return { ok: false, state: "ambiguous", ambiguity: "conflicting_sources", unrankable: ["net_quantity_ambiguous"], rule: "F" };
  }
  const value = (f: Field<Quantity>): Quantity | null => (f.state === "verified" || f.state === "unverified" ? f.value : null);
  const r = resolveNetQuantity({
    packCount: packCount.value, structuredUnit: value(u), structuredTotal: value(t), itemWeight: null, cues: p.cues,
  });
  if (!r.ok || r.state === "unverified") return r;
  // Structured fields that are themselves unverified (item weight, approximate, parsed text) cannot be `verified`.
  const weak = [u, t].find((f) => f.state === "unverified");
  if (weak !== undefined && weak.state === "unverified") {
    const why: UnverifiedWhy = weak.why;
    return { ...r, state: "unverified", why, reason: reasonForWhy(why) };
  }
  return r;
}

export function pieceCountOf(p: PackagingFacts): Stated<number> | null {
  const f = p.pieceCount;
  if (f.state === "verified" && Number.isFinite(f.value) && f.value > 0) return { value: f.value, level: "verified" };
  if (f.state === "unverified" && Number.isFinite(f.value) && f.value > 0) return { value: f.value, level: "unverified", why: f.why };
  if (f.state === "ambiguous") return null;
  // m from a single title cue is unverified (servings_inferred).
  const cues = [...new Set(p.cues.filter((c) => c.kind === "piece_count" && Number.isFinite(c.value) && c.value > 0).map((c) => c.value))];
  return cues.length === 1 && cues[0] !== undefined ? { value: cues[0], level: "unverified", why: "text_parse" } : null;
}

/** S1 explicit servings: the facts' structured value first, then the packaging field (whose state is returned). */
export function explicitServings(facts: NutritionFacts, p: PackagingFacts): { value: number | null; unverified: UnverifiedWhy | null } {
  const sp = facts.servingsPerPackage;
  if (sp !== null && Number.isFinite(sp) && sp > 0) return { value: sp, unverified: null };
  const f = p.servingsPerPackage;
  if (f.state === "verified" && Number.isFinite(f.value) && f.value > 0) return { value: f.value, unverified: null };
  if (f.state === "unverified" && Number.isFinite(f.value) && f.value > 0) return { value: f.value, unverified: f.why };
  return { value: null, unverified: null };
}

// ---------------------------------------------------------------- price gating

interface PriceEval {
  readonly reasons: UnrankableReason[];
  readonly unverified: UnverifiedReason[];
  readonly amountMinor: number | null; // usable integer minor units, else null
  readonly view: MaterialisedItem["price"];
  readonly usable: boolean; // may feed metrics (valid, positive, expected currency, not expired, in stock)
}

function evalPrice(item: RankingInputItem, ctx: RankingContext): PriceEval {
  const reasons: UnrankableReason[] = [];
  const unverified: UnverifiedReason[] = [];
  const f = item.price;
  let amount: number | null = null;
  let currency: string | null = null;
  let state: PriceView["state"] = "missing";
  let mismatch = false;

  if (f.state === "missing") reasons.push("price_missing");
  else if (f.state === "ambiguous") reasons.push("price_invalid");
  else {
    const raw: unknown = (f.value as Partial<Money> | null | undefined)?.amountMinor;
    const cur: unknown = (f.value as Partial<Money> | null | undefined)?.currency;
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) amount = raw;
    else reasons.push("price_invalid");
    const hasCurrency = typeof cur === "string" && cur.trim() !== "";
    currency = hasCurrency ? (cur as string) : null;
    if (MINOR_EXPONENT[ctx.expectedCurrency] === undefined && !reasons.includes("price_invalid")) reasons.push("price_invalid");
    if (amount !== null) {
      state = f.state === "verified" && hasCurrency ? "verified" : "unverified";
      if (!hasCurrency) pushUnique(unverified, "currency_assumed");
      if (f.state === "unverified") pushUnique(unverified, f.why === "assumed_default" ? "currency_assumed" : "price_unverified");
      if (hasCurrency && cur !== ctx.expectedCurrency) mismatch = true;
    }
    if (amount !== null && item.priceObservedAt !== null && classifyFreshness(item.priceObservedAt, ctx.now, ctx.policy.offerPrice) === "expired") {
      reasons.push("price_expired");
    }
    if (mismatch) {
      reasons.push("currency_mismatch");
      state = "unverified";
    }
  }
  if (item.availability === "out_of_stock") reasons.push("unavailable");

  return {
    reasons,
    unverified,
    amountMinor: amount,
    usable: reasons.length === 0 && amount !== null,
    view: {
      amountMinor: amount,
      currency: (currency === null ? (amount !== null ? ctx.expectedCurrency : null) : (currency as CurrencyCode)),
      listPriceMinor: null, // not part of RankingInputItem; never used for ranking (section 7)
      availability: item.availability,
      state,
      observedAt: item.priceObservedAt,
    },
  };
}

// ---------------------------------------------------------------- item evaluation

function summary(item: RankingInputItem): ProductSummary {
  const id = item.product.identity;
  return {
    productId: id.productId,
    marketplace: id.marketplace,
    asin: id.kind === "asin" ? id.asin : null,
    identityConfidence: id.confidence,
    title: item.product.title,
    brand: item.product.brand,
    imageUrl: item.product.imageUrl,
    productUrl: item.product.productUrl,
    page: item.membership.attribution === "none" ? null : item.membership.page,
    position: item.membership.position,
  };
}

export function rankItem(item: RankingInputItem, ctx: RankingContext): MaterialisedItem {
  const id = item.product.identity;
  const product = summary(item);
  const reasons: UnrankableReason[] = [];
  const unverified: UnverifiedReason[] = [];

  // Step 0: identity.
  if (id.kind === "unidentified") reasons.push("identity_unreliable");
  else if (id.kind !== "asin" || id.asin === null) pushUnique(unverified, "identity_not_asin");

  // Step 1: price.
  const price = evalPrice(item, ctx);
  pushUnique(reasons, ...price.reasons);
  pushUnique(unverified, ...price.unverified);

  // Step 2: nutrition lookup / match. A stored match + facts pair is used whatever the lookup row says (a refresh may be in flight).
  const { match, facts } = item;
  // A cross-wired pair (other product, other nutrition row, other source) is never used.
  const pair = match !== null && facts !== null && match.productId === id.productId && match.nutritionId === facts.nutritionId && match.source === facts.source
      ? { match, facts }
      : null;
  let confidence: ProductNutritionMatch["confidence"] | null = null;
  if (pair === null) {
    switch (item.lookup) {
      case "no_match": reasons.push("nutrition_not_found"); break;
      case "failed": reasons.push("nutrition_lookup_failed"); break;
      default: reasons.push("nutrition_pending"); // no lookup row, in_progress, retry_wait, or matched without a readable pair
    }
  } else {
    // A listing-embedded panel is `high` at best, whatever was stored.
    confidence = pair.match.method === "listing_embedded" && pair.match.confidence === "verified" ? "high" : pair.match.confidence;
    if (confidence === "low") reasons.push("low_confidence_match");
    else if (confidence === "medium") pushUnique(unverified, "match_confidence_medium");
    if (pair.match.method === "label_extraction" || pair.facts.source === "label_extraction") pushUnique(unverified, "label_extracted");
  }

  // Steps 3-5: basis, protein, quantities (only meaningful with facts).
  let total: TotalProteinResult | null = null;
  if (pair !== null) {
    const packCount = packCountOf(item.packaging);
    const net = netOf(item.packaging, packCount);
    const explicit = explicitServings(pair.facts, item.packaging);
    total = computeTotalProtein({
      basis: pair.facts.basis,
      basisIssue: pair.facts.basisIssue,
      proteinG: pair.facts.amounts.proteinG,
      packCount, net,
      servingsPerPackage: explicit.value,
      pieceCount: pieceCountOf(item.packaging),
    });
    if (total.status === "unrankable") pushUnique(reasons, ...total.reasons);
    else if (explicit.unverified !== null && total.formula === "per_serving_x_servings") {
      // An unverified explicit servings count (title text) feeds F3 through S1; it must not look verified.
      const r: UnverifiedReason = explicit.unverified === "text_parse" || explicit.unverified === "assumed_default" ? "servings_inferred" : reasonForWhy(explicit.unverified);
      total = {
        ...total,
        computation: { ...total.computation, quantityState: "unverified" },
        unverifiedReasons: total.unverifiedReasons.includes(r) ? total.unverifiedReasons : [...total.unverifiedReasons, r],
      };
    }
  }

  // Metrics (price must be usable; the ppd plausibility ceiling is applied here).
  let metrics: ReturnType<typeof computeMetrics> | null = null;
  if (total !== null && total.status === "computed" && price.usable) {
    metrics = computeMetrics(total, price.amountMinor, MINOR_EXPONENT[ctx.expectedCurrency] ?? 2);
    if (!metrics.ok) pushUnique(reasons, ...metrics.reasons);
  }

  const nutrition: MaterialisedItem["nutrition"] =
    pair === null || confidence === null
      ? null
      : {
          source: pair.match.source,
          sourceRef: pair.facts.sourceRef,
          method: pair.match.method,
          matchConfidence: confidence,
          matchScore: pair.match.score,
          verified: confidence === "verified",
          matchedName: pair.match.matchedName,
          basis: pair.facts.basis?.kind ?? null,
          proteinGPerBasis: pair.facts.amounts.proteinG,
          servingSizeText: pair.facts.basis?.kind === "per_serving" ? pair.facts.basis.serving.householdText : null,
          matchedAt: pair.match.matchedAt,
          expiresAt: pair.match.expiresAt,
        };

  let outcome: RankOutcome;
  if (reasons.length > 0 || total === null || total.status !== "computed" || metrics === null || !metrics.ok) {
    const list = reasons.length > 0 ? reasons : (["implausible_value"] as UnrankableReason[]); // defensive: never an empty list
    outcome = { rankStatus: "unrankable", reasons: list.map(detail) };
  } else {
    const comp = total.computation;
    if (comp.quantityState !== "verified" && unverified.length === 0 && total.unverifiedReasons.length === 0) {
      pushUnique(unverified, "quantity_inferred"); // defensive: a non-verified quantity always names a reason
    }
    pushUnique(unverified, ...total.unverifiedReasons);
    const gatedVerified =
      unverified.length === 0 &&
      comp.quantityState === "verified" &&
      (confidence === "verified" || confidence === "high") &&
      id.kind === "asin" && id.asin !== null &&
      price.view.state === "verified";
    if (gatedVerified) {
      outcome = { rankStatus: "ranked", metrics: metrics.metrics, computation: comp };
    } else {
      const ordered = UNVERIFIED_ORDER.filter((r) => unverified.includes(r));
      outcome = {
        rankStatus: "ranked_unverified", metrics: metrics.metrics, computation: comp,
        unverifiedReasons: ordered.length > 0 ? ordered : ["quantity_inferred"],
      };
    }
  }

  return {
    productId: id.productId,
    product,
    price: price.view,
    nutrition,
    outcome,
    pageAttributionUnknown: product.page === null,
  };
}

// ---------------------------------------------------------------- ordering

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const pos = (n: number): number => (Number.isFinite(n) ? n : Number.POSITIVE_INFINITY);

/**
 * Materialised items are in LISTING order: position asc, then productId asc (deterministic under input permutation).
 *
 * Section order and tie-breaks (applied at read time by freshness.toPublicResult, documented here):
 *   ranked and rankedUnverified: proteinPerDollar desc (unrounded), price.amountMinor asc, totalProteinG desc, productId asc.
 *   unrankable: listing position asc, then productId asc.
 */
export function compareListingOrder(a: MaterialisedItem, b: MaterialisedItem): number {
  const pa = pos(a.product.position);
  const pb = pos(b.product.position);
  return (pa === pb ? 0 : pa < pb ? -1 : 1) || cmpStr(a.productId, b.productId);
}

/**
 * NOTE: rankSearch does NOT dedupe by productId; two inputs with the same productId yield two items. The DB
 * UNIQUE (search_id, product_id) membership constraint is relied on upstream.
 */
export function rankSearch(items: readonly RankingInputItem[], ctx: RankingContext): MaterialisedResult {
  const out = items.map((i) => rankItem(i, ctx)).sort(compareListingOrder);
  return { rankingVersion: ctx.rankingVersion, computedAt: ctx.now, asOf: ctx.asOf, items: out };
}
