import { describe, expect, it } from "vitest";
import type {
  Asin, AvailabilityState, CurrencyCode, EpochMs, Field, MatchConfidence, MatchMethod, NutrientBasis, NutritionFacts,
  NutritionId, NutritionLookupStatus, ProductId, ProductNutritionMatch, Quantity, SearchId, UnrankableReason,
  UnverifiedWhy, ProductIdentity, IdentityKind, NutritionSource,
} from "@valuescope/contracts";
import { UNRANKABLE_REASONS, UNVERIFIED_REASONS } from "@valuescope/contracts";
import type { QuantityCue, PackagingFacts } from "../../../src/internal/records";
import { DEFAULT_FRESHNESS_POLICY as POLICY, toPublicResult } from "../../../src/domain/freshness";
import { classifyConfidence } from "../../../src/domain/matching";
import { displayMetrics } from "../../../src/domain/nutrition";
import { parsePriceMinor } from "../../../src/domain/number";
import { rankSearch, rankItem, UNRANKABLE_MESSAGES } from "../../../src/domain/ranking";
import type { RankingContext, RankingInputItem } from "../../../src/domain/ranking";

const D = 86_400_000;
const NOW = 1_800_000_000_000 as EpochMs;
const CTX: RankingContext = { now: NOW, policy: POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "r1", asOf: NOW };

// ------------------------------------------------------------------ builders
const prov = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null } as const;
const ver = <T,>(value: T): Field<T> => ({ state: "verified", value, provenance: prov });
const unv = <T,>(value: T, why: UnverifiedWhy): Field<T> => ({ state: "unverified", value, provenance: prov, why });
const miss = { state: "missing", reason: null } as const;
const amb = { state: "ambiguous", candidates: [], reason: "multiple_cues" } as const;
const q = (value: number, unit: Quantity["unit"]): Quantity => ({ value, unit });
const cue = (kind: QuantityCue["kind"], value: number, unit: QuantityCue["unit"] = null, extra: Partial<QuantityCue> = {}): QuantityCue => ({
  kind, value, unit, text: "", approximate: false, isRange: false, ...extra,
});
const per100g: NutrientBasis = { kind: "per_100g" };
const per100ml: NutrientBasis = { kind: "per_100ml" };
const perPackage: NutrientBasis = { kind: "per_package" };
const perServing = (quantity: Quantity | null, piecesPerServing: number | null = null, householdText: string | null = null): NutrientBasis => ({
  kind: "per_serving", serving: { quantity, householdText, piecesPerServing },
});

interface Opts {
  id: string; pos: number; kind: IdentityKind; asin: string | null;
  basis: NutrientBasis | null; basisIssue: "mixed" | "unknown" | null; protein: number | null; servings: number | null;
  priceField: Field<{ amountMinor: number; currency: CurrencyCode }>;
  observedAt: number | null; availability: AvailabilityState;
  conf: MatchConfidence; method: MatchMethod; source: NutritionSource; match: boolean; lookup: NutritionLookupStatus | null;
  pack: Partial<PackagingFacts>; page: number | null; attribution: "provider_page_field" | "single_page_request" | "none";
}
const money = (amountMinor: number, currency = "USD"): Field<{ amountMinor: number; currency: CurrencyCode }> =>
  ver({ amountMinor, currency: currency as CurrencyCode });

function mk(o: Partial<Opts> = {}): RankingInputItem {
  const f: Opts = {
    id: "p1", pos: 1, kind: "asin", asin: "B000000001", basis: per100g, basisIssue: null, protein: 20, servings: null,
    priceField: money(1000), observedAt: NOW, availability: "in_stock", conf: "verified", method: "barcode_exact",
    source: "usda_fdc", match: true, lookup: "matched", pack: {}, page: 1, attribution: "provider_page_field", ...o,
  };
  const pid = f.id as ProductId;
  const identity: ProductIdentity = {
    productId: pid, marketplace: "US", kind: f.kind, confidence: "high",
    asin: f.kind === "asin" ? ((f.asin ?? "B000000001") as Asin) : null, asinSource: f.kind === "asin" ? "record_field" : null, gtins: [],
  };
  const facts: NutritionFacts = {
    nutritionId: `${f.source}:${f.id}` as NutritionId, source: f.source, sourceRef: f.id, basisIssue: f.basisIssue,
    basis: f.basisIssue === null ? f.basis : null,
    amounts: { proteinG: f.protein, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null },
    servingsPerPackage: f.servings, name: null, brand: null, gtin: null, fetchedAt: NOW, expiresAt: (NOW + 90 * D) as EpochMs,
  };
  const match: ProductNutritionMatch = {
    productId: pid, nutritionId: facts.nutritionId, source: f.source, method: f.method, score: 100, confidence: f.conf,
    verified: f.conf === "verified", matchedName: "m", matchedBrand: null, matcherVersion: "m2-1", matchedAt: NOW, expiresAt: (NOW + 90 * D) as EpochMs,
  };
  const packaging: PackagingFacts = {
    packCount: miss, unitNetQuantity: miss, totalNetQuantity: miss, servingsPerPackage: miss, pieceCount: miss, cues: [], ...f.pack,
  };
  return {
    product: { identity, title: "t", brand: "b", productUrl: null, imageUrl: null, metadataFetchedAt: NOW },
    membership: { position: f.pos, page: f.page, attribution: f.attribution },
    packaging,
    price: f.priceField,
    availability: f.availability,
    priceObservedAt: f.observedAt === null ? null : (f.observedAt as EpochMs),
    match: f.match ? match : null,
    facts: f.match ? facts : null,
    lookup: f.lookup,
  };
}
const outcome = (o: Partial<Opts>, ctx: RankingContext = CTX) => rankItem(mk(o), ctx).outcome;
const codes = (o: Partial<Opts>, ctx: RankingContext = CTX): string[] => {
  const r = outcome(o, ctx);
  if (r.rankStatus !== "unrankable") throw new Error(`expected unrankable, got ${r.rankStatus}`);
  return r.reasons.map((x) => x.code);
};
function okOutcome(o: Partial<Opts>) {
  const r = outcome(o);
  if (r.rankStatus === "unrankable") throw new Error(`unexpected unrankable: ${r.reasons.map((x) => x.code).join(",")}`);
  return r;
}

// ------------------------------------------------------------------ E1-E21 goldens
interface Golden {
  name: string;
  o: Partial<Opts>;
  status: "ranked" | "ranked_unverified" | "unrankable";
  total?: number; ppd?: number; // exact rounded display values (1 dp / 3 dp)
  totalRaw?: number; ppdRaw?: number;
  reasons?: string[]; // unrankable codes or unverifiedReasons
}
const GOLDENS: Golden[] = [
  { name: "E1 per-serving x servings per container", o: { basis: perServing(q(60, "g"), 1, "1 bar (60 g)"), protein: 20, servings: 12, priceField: money(2400), method: "listing_embedded", source: "listing_embedded", conf: "high", lookup: null }, status: "ranked", total: 240, ppd: 10, totalRaw: 240, ppdRaw: 10 },
  { name: "E1b servings from title cue 12 count", o: { basis: perServing(null, 1, "1 bar"), protein: 20, priceField: money(2400), method: "listing_embedded", source: "listing_embedded", conf: "high", lookup: null, pack: { cues: [cue("piece_count", 12)] } }, status: "ranked_unverified", total: 240, ppd: 10, reasons: ["servings_inferred"] },
  { name: "E1b no count at all", o: { basis: perServing(null, 1, "1 bar"), protein: 20, priceField: money(2400), method: "listing_embedded", source: "listing_embedded", conf: "high", lookup: null }, status: "unrankable", reasons: ["servings_per_package_missing", "serving_size_missing"] },
  { name: "E2 per-100g with 2 lb", o: { basis: per100g, protein: 80, priceField: money(2999), pack: { unitNetQuantity: ver(q(2, "lb")) } }, status: "ranked", total: 725.7, ppd: 24.2, totalRaw: 725.747792, ppdRaw: 24.199664 },
  { name: "E3 4-pack of 16 oz", o: { basis: per100g, protein: 33, priceField: money(3996), pack: { packCount: ver(4), unitNetQuantity: ver(q(16, "oz")) } }, status: "ranked", total: 598.7, ppd: 14.984, totalRaw: 598.7419284 },
  { name: "E4 price missing", o: { priceField: miss, pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["price_missing"] },
  { name: "E5 currency mismatch", o: { priceField: money(2499, "EUR"), pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["currency_mismatch"] },
  { name: "E6 per-100g no net weight", o: { basis: per100g, protein: 21 }, status: "unrankable", reasons: ["net_quantity_missing"] },
  { name: "E7 ambiguous multipack", o: { basis: perServing(null, 1, "1 bar"), protein: 20, priceField: money(4800), pack: { cues: [cue("piece_count", 12), cue("pack_count", 2)] } }, status: "unrankable", reasons: ["multipack_ambiguous"] },
  { name: "E7 resolved with structured C=2 and m=12", o: { basis: perServing(null, 1, "1 bar"), protein: 20, priceField: money(4800), pack: { packCount: ver(2), pieceCount: ver(12) } }, status: "ranked", total: 480, ppd: 10 },
  { name: "E8 volume with per-100g basis", o: { basis: per100g, protein: 9, priceField: money(250), pack: { unitNetQuantity: ver(q(330, "ml")) } }, status: "unrankable", reasons: ["volume_density_required"] },
  { name: "E9 per-100ml multipack of fl oz", o: { basis: per100ml, protein: 8, priceField: money(2799), pack: { packCount: ver(12), unitNetQuantity: ver(q(11, "fl_oz")) } }, status: "ranked", total: 312.3, ppd: 11.157, totalRaw: 312.29647218 },
  { name: "E10 servings cross-check passes", o: { basis: perServing(q(31, "g")), protein: 25, servings: 29, priceField: money(3499), pack: { unitNetQuantity: ver(q(2, "lb")) } }, status: "ranked", total: 725, ppd: 20.72 },
  { name: "E11 cross-check fails", o: { basis: perServing(q(31, "g")), protein: 25, servings: 60, priceField: money(3499), pack: { unitNetQuantity: ver(q(2, "lb")) } }, status: "unrankable", reasons: ["servings_count_conflict"] },
  { name: "E12 package-level basis, multipack", o: { basis: perPackage, protein: 30, priceField: money(1794), pack: { packCount: ver(6) } }, status: "ranked", total: 180, ppd: 10.033 },
  { name: "E13 approximate quantity", o: { basis: per100g, protein: 21, priceField: money(950), pack: { cues: [cue("unit_net", 500, "g", { approximate: true })] } }, status: "ranked_unverified", total: 105, ppd: 11.053, reasons: ["quantity_approximate"] },
  { name: "E14 range", o: { basis: per100g, protein: 21, pack: { cues: [cue("unit_net", 400, "g", { isRange: true })] } }, status: "unrankable", reasons: ["net_quantity_ambiguous"] },
  { name: "E16 mixed bases", o: { basis: per100g, basisIssue: "mixed", protein: 20, pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["basis_mixed"] },
  { name: "E17 zero protein", o: { protein: 0, pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["protein_zero"] },
  { name: "E17 null protein", o: { protein: null, pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["protein_missing"] },
  { name: "E18 implausible protein 120/100 g", o: { protein: 120, pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["implausible_value"] },
  { name: "E19 negative price", o: { priceField: money(-400), pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["price_invalid"] },
  { name: "E19 negative nutrient amount parsed as missing", o: { protein: null, pack: { unitNetQuantity: ver(q(1, "kg")) } }, status: "unrankable", reasons: ["protein_missing"] },
  { name: "E20 no lookup row", o: { match: false, lookup: null }, status: "unrankable", reasons: ["nutrition_pending"] },
  { name: "E20 in_progress", o: { match: false, lookup: "in_progress" }, status: "unrankable", reasons: ["nutrition_pending"] },
  { name: "E20 retry_wait", o: { match: false, lookup: "retry_wait" }, status: "unrankable", reasons: ["nutrition_pending"] },
  { name: "E21 label extraction never ranked", o: { basis: perServing(q(40, "g")), protein: 25, servings: 14, priceField: money(1999), method: "label_extraction", source: "label_extraction", conf: "high" }, status: "ranked_unverified", total: 350, ppd: 17.509, reasons: ["label_extracted"] },
  { name: "E21 misread protein 250 g per 40 g serving", o: { basis: perServing(q(40, "g")), protein: 250, servings: 14, priceField: money(1999), method: "label_extraction", source: "label_extraction", conf: "high" }, status: "unrankable", reasons: ["implausible_value"] },
];

describe("worked examples E1-E21 (golden)", () => {
  it.each(GOLDENS)("$name", (g) => {
    const r = outcome(g.o);
    expect(r.rankStatus).toBe(g.status);
    if (r.rankStatus === "unrankable") {
      expect(r.reasons.map((x) => x.code)).toEqual(g.reasons);
      expect(r.reasons.every((x) => x.message === UNRANKABLE_MESSAGES[x.code])).toBe(true);
      return;
    }
    const d = displayMetrics(r.metrics);
    if (g.total !== undefined) expect(d.totalProteinG).toBe(g.total);
    if (g.ppd !== undefined) expect(d.proteinPerDollar).toBe(g.ppd);
    if (g.totalRaw !== undefined) expect(r.metrics.totalProteinG).toBeCloseTo(g.totalRaw, 3);
    if (g.ppdRaw !== undefined) expect(r.metrics.proteinPerDollar).toBeCloseTo(g.ppdRaw, 3);
    if (r.rankStatus === "ranked_unverified") expect(r.unverifiedReasons).toEqual(g.reasons);
  });

  it("E10 records the servings cross-check note; E2 net mass and price-independent metrics", () => {
    const r = okOutcome(GOLDENS.find((g) => g.name.startsWith("E10"))!.o);
    expect(r.computation.notes.join(" ")).toContain("cross-checked");
    const e2 = okOutcome(GOLDENS.find((g) => g.name.startsWith("E2"))!.o);
    expect(e2.computation).toMatchObject({ formula: "per_100g_x_net_mass", netQuantityG: 907.18474, packCount: 1 });
    expect(e2.metrics.costPerGramProteinMinor).toBeCloseTo(2999 / 725.747792, 6);
    expect(e2.metrics.productGramsPerDollar).toBeCloseTo((907.18474 * 100) / 2999, 6);
  });

  it("E15 match tiers via classifyConfidence drive the gate", () => {
    const base = { basis: per100g, protein: 20, priceField: money(1000), pack: { unitNetQuantity: ver(q(1, "kg")) }, method: "fuzzy_title_brand" as const };
    const tier = (score: number, brand: number) =>
      classifyConfidence({ method: "fuzzy_title_brand", score, brand: { kind: "both", similarity: brand }, packConflict: false }).confidence;
    const high = tier(92, 90);
    expect(high).toBe("high");
    const rh = okOutcome({ ...base, conf: high as MatchConfidence });
    expect(rh.rankStatus).toBe("ranked");
    expect(displayMetrics(rh.metrics).proteinPerDollar).toBe(20);
    expect(tier(92.8, 60)).toBe("medium");
    const rm = okOutcome({ ...base, conf: tier(85, 90) as MatchConfidence });
    expect(rm).toMatchObject({ rankStatus: "ranked_unverified", unverifiedReasons: ["match_confidence_medium"] });
    expect(tier(76, 90)).toBe("low");
    expect(codes({ ...base, conf: "low" })).toEqual(["low_confidence_match"]);
    expect(tier(70, 90)).toBe("none");
    expect(codes({ ...base, match: false, lookup: "no_match" })).toEqual(["nutrition_not_found"]);
  });

  it("E19 decimal comma listing price parses to 1250 minor and ranks", () => {
    const p = parsePriceMinor("12,50", "USD" as CurrencyCode, { decimal: ",", group: "." });
    expect(p).toEqual({ ok: true, amountMinor: 1250 });
    const r = okOutcome({ priceField: money(1250), pack: { unitNetQuantity: ver(q(1, "kg")) } });
    expect(displayMetrics(r.metrics).proteinPerDollar).toBe(16);
    expect(codes({ priceField: ver({ amountMinor: -4, currency: "USD" as CurrencyCode }), pack: { unitNetQuantity: ver(q(1, "kg")) } })).toEqual(["price_invalid"]);
  });
});

// ------------------------------------------------------------------ reasons coverage
describe("every UnrankableReason and UnverifiedReason is produced", () => {
  const kg = { unitNetQuantity: ver(q(1, "kg")) };
  const cases: Array<[UnrankableReason, Partial<Opts>]> = [
    ["price_missing", { priceField: miss }],
    ["price_invalid", { priceField: money(0) }],
    ["price_expired", { observedAt: NOW - 91 * D, pack: kg }],
    ["currency_mismatch", { priceField: money(1000, "EUR"), pack: kg }],
    ["unavailable", { availability: "out_of_stock", pack: kg }],
    ["identity_unreliable", { kind: "unidentified", pack: kg }],
    ["nutrition_pending", { match: false, lookup: null }],
    ["nutrition_not_found", { match: false, lookup: "no_match" }],
    ["nutrition_lookup_failed", { match: false, lookup: "failed" }],
    ["low_confidence_match", { conf: "low", pack: kg }],
    ["protein_missing", { protein: null, pack: kg }],
    ["protein_zero", { protein: 0, pack: kg }],
    ["basis_unknown", { basis: null, basisIssue: "unknown", pack: kg }],
    ["basis_mixed", { basisIssue: "mixed", pack: kg }],
    ["serving_size_missing", { basis: perServing(null, 1) }],
    ["servings_per_package_missing", { basis: perServing(q(30, "g")), protein: 20 }],
    ["servings_count_conflict", { basis: perServing(q(31, "g")), protein: 25, servings: 60, pack: { unitNetQuantity: ver(q(2, "lb")) } }],
    ["net_quantity_missing", {}],
    ["net_quantity_ambiguous", { pack: { unitNetQuantity: amb } }],
    ["unit_unsupported", { pack: { cues: [cue("unit_net", 12, "piece")] } }],
    ["volume_density_required", { pack: { unitNetQuantity: ver(q(500, "ml")) } }],
    ["multipack_ambiguous", { pack: { packCount: amb, ...kg } }],
    ["implausible_value", { protein: 101, pack: kg }],
  ];
  it.each(cases)("%s", (reason, o) => {
    expect(codes(o)).toContain(reason);
  });
  it("covers the whole contract list", () => {
    expect(new Set(cases.map((c) => c[0]))).toEqual(new Set(UNRANKABLE_REASONS));
  });

  const unverCases: Array<[string, Partial<Opts>]> = [
    ["match_confidence_medium", { conf: "medium", pack: kg }],
    ["quantity_inferred", { pack: { cues: [cue("unit_net", 500, "g")] } }],
    ["quantity_approximate", { pack: { cues: [cue("unit_net", 500, "g", { approximate: true })] } }],
    ["pack_count_inferred", { pack: { ...kg, packCount: unv(3, "text_parse") } }],
    ["servings_inferred", { basis: perServing(null, 1), protein: 20, pack: { servingsPerPackage: unv(12, "text_parse") } }],
    ["currency_assumed", { priceField: ver({ amountMinor: 1000, currency: "" as CurrencyCode }), pack: kg }],
    ["price_unverified", { priceField: unv({ amountMinor: 1000, currency: "USD" as CurrencyCode }, "text_parse"), pack: kg }],
    ["identity_not_asin", { kind: "url", pack: kg }],
    ["unit_scope_unconfirmed", { pack: { unitNetQuantity: unv(q(1, "kg"), "unconfirmed_unit_scope") } }],
    ["label_extracted", { method: "label_extraction", source: "label_extraction", conf: "high", pack: kg }],
  ];
  it.each(unverCases)("%s", (reason, o) => {
    const r = okOutcome(o);
    expect(r.rankStatus).toBe("ranked_unverified");
    if (r.rankStatus === "ranked_unverified") expect(r.unverifiedReasons).toContain(reason);
  });
  it("covers the whole contract list", () => {
    expect(new Set(unverCases.map((c) => c[0]))).toEqual(new Set(UNVERIFIED_REASONS));
  });
  it("reasons are collected in step priority order", () => {
    expect(codes({ kind: "unidentified", priceField: miss, match: false, lookup: "failed" })).toEqual([
      "identity_unreliable", "price_missing", "nutrition_lookup_failed",
    ]);
    expect(codes({ priceField: money(0), availability: "out_of_stock", conf: "low", protein: null })).toEqual([
      "price_invalid", "unavailable", "low_confidence_match", "protein_missing", "net_quantity_missing",
    ]);
  });
});

// ------------------------------------------------------------------ gating details
describe("gating details", () => {
  const kg = { unitNetQuantity: ver(q(1, "kg")) };
  it("listing_embedded is never verified, even if stored as verified", () => {
    const r = rankItem(mk({ method: "listing_embedded", source: "listing_embedded", conf: "verified", pack: kg }), CTX);
    expect(r.nutrition).toMatchObject({ matchConfidence: "high", verified: false });
    expect(r.outcome.rankStatus).toBe("ranked");
  });
  it("barcode_exact verified match yields nutrition.verified true", () => {
    const r = rankItem(mk({ pack: kg }), CTX);
    expect(r.nutrition).toMatchObject({ matchConfidence: "verified", verified: true, basis: "per_100g", proteinGPerBasis: 20 });
  });
  it("identity: url and raw are never ranked, unidentified is unrankable", () => {
    for (const kind of ["url", "raw"] as const) expect(outcome({ kind, pack: kg }).rankStatus).toBe("ranked_unverified");
    expect(outcome({ kind: "unidentified", pack: kg }).rankStatus).toBe("unrankable");
  });
  it("missing price currency is assumed: unverified, never ranked", () => {
    const r = rankItem(mk({ priceField: ver({ amountMinor: 1000, currency: undefined as unknown as CurrencyCode }), pack: kg }), CTX);
    expect(r.price.state).toBe("unverified");
    expect(r.outcome).toMatchObject({ rankStatus: "ranked_unverified", unverifiedReasons: ["currency_assumed"] });
  });
  it("unverified price with assumed_default maps to currency_assumed", () => {
    const r = outcome({ priceField: unv({ amountMinor: 1000, currency: "USD" as CurrencyCode }, "assumed_default"), pack: kg });
    expect(r).toMatchObject({ rankStatus: "ranked_unverified", unverifiedReasons: ["currency_assumed"] });
  });
  it("a stored match for a different product is not used", () => {
    const item = mk({ pack: kg });
    const bad = { ...item, match: { ...item.match!, productId: "other" as ProductId } };
    const r = rankItem(bad, CTX).outcome;
    expect(r).toMatchObject({ rankStatus: "unrankable", reasons: [{ code: "nutrition_pending" }] });
  });
  it("per-serving protein is never the package total", () => {
    expect(codes({ basis: perServing(q(30, "g")), protein: 20 })).toEqual(["servings_per_package_missing"]);
  });
  it("C = 1 default is exempt; C = 3 from a title is pack_count_inferred", () => {
    expect(okOutcome({ pack: kg }).rankStatus).toBe("ranked");
    expect(okOutcome({ pack: { ...kg, cues: [cue("pack_count", 3)] } })).toMatchObject({ rankStatus: "ranked_unverified", unverifiedReasons: ["pack_count_inferred"] });
  });
  it("ranked_unverified carries metrics and a non-empty reason list", () => {
    const r = okOutcome({ conf: "medium", pack: kg });
    expect(r.rankStatus).toBe("ranked_unverified");
    expect(r.metrics.proteinPerDollar).toBeCloseTo(20, 6);
  });
  it("a ppd above the ceiling is implausible, not ranked", () => {
    expect(codes({ priceField: money(1), pack: kg })).toEqual(["implausible_value"]);
  });
  it("page attribution none -> page null and pageAttributionUnknown", () => {
    const r = rankItem(mk({ attribution: "none", page: 3, pack: kg }), CTX);
    expect(r.product.page).toBeNull();
    expect(r.pageAttributionUnknown).toBe(true);
    expect(rankItem(mk({ pack: kg }), CTX).pageAttributionUnknown).toBe(false);
  });
});

describe("price edge cases", () => {
  const kg = { unitNetQuantity: ver(q(1, "kg")) };
  it.each([[0], [-1], [Number.NaN], [1.5], [Infinity], [2 ** 60], [-Infinity]])("amountMinor %s -> price_invalid", (v) => {
    expect(codes({ priceField: ver({ amountMinor: v, currency: "USD" as CurrencyCode }), pack: kg })).toEqual(["price_invalid"]);
    expect(rankItem(mk({ priceField: ver({ amountMinor: v, currency: "USD" as CurrencyCode }), pack: kg }), CTX).price.amountMinor).toBeNull();
  });
  it("ambiguous price is price_invalid; price present but missing observation time is not expired", () => {
    expect(codes({ priceField: amb, pack: kg })).toEqual(["price_invalid"]);
    expect(okOutcome({ observedAt: null, pack: kg }).rankStatus).toBe("ranked");
  });
  it("stale (30 d) price stays ranked; 90 d boundary ranked, 90 d + 1 ms expired", () => {
    expect(okOutcome({ observedAt: NOW - 30 * D, pack: kg }).rankStatus).toBe("ranked");
    expect(okOutcome({ observedAt: NOW - 90 * D, pack: kg }).rankStatus).toBe("ranked");
    expect(codes({ observedAt: NOW - 90 * D - 1, pack: kg })).toEqual(["price_expired"]);
  });
  it("mixed currencies in one search: only the marketplace currency ranks", () => {
    const items = [
      mk({ id: "a", pos: 1, pack: kg }),
      mk({ id: "b", pos: 2, priceField: money(1000, "EUR"), pack: kg }),
      mk({ id: "c", pos: 3, priceField: money(1000, "GBP"), pack: kg }),
    ];
    const res = rankSearch(items, CTX);
    expect(res.items.map((i) => i.outcome.rankStatus)).toEqual(["ranked", "unrankable", "unrankable"]);
    expect(res.items[1]!.price).toMatchObject({ amountMinor: 1000, currency: "EUR", state: "unverified" });
  });
  it("huge values never produce a ranked item with a non-finite metric", () => {
    const r1 = outcome({ pack: { unitNetQuantity: ver(q(Number.MAX_VALUE, "kg")) } });
    expect(r1.rankStatus).toBe("unrankable");
    const r2 = outcome({ priceField: money(Number.MAX_SAFE_INTEGER), pack: kg });
    expect(r2.rankStatus).toBe("ranked");
    if (r2.rankStatus === "ranked") {
      for (const v of Object.values(r2.metrics)) expect(v === null || Number.isFinite(v)).toBe(true);
    }
    expect(outcome({ protein: 80, priceField: money(1), pack: { unitNetQuantity: ver(q(1e12, "kg")) } }).rankStatus).toBe("unrankable");
  });
});

// ------------------------------------------------------------------ ordering
describe("ordering and determinism", () => {
  const per = (id: string, pos: number, protein: number, price: number, extra: Partial<Opts> = {}) =>
    mk({ id, pos, basis: perPackage, protein, priceField: money(price), ...extra });
  const sectionIds = (items: RankingInputItem[]) => {
    const res = rankSearch(items, CTX);
    const pub = toPublicResult(res, {
      now: NOW, policy: POLICY, searchId: "srch_a" as SearchId, sourceSearchId: "srch_a" as SearchId, servedFrom: "this_search",
      effectiveSearchWindow: POLICY.searchList,
    });
    return {
      ranked: pub.ranked.map((x) => `${x.productId}#${x.rank}`),
      unv: pub.rankedUnverified.map((x) => `${x.productId}#${x.rank}`),
      unr: pub.unrankable.map((x) => x.productId as string),
      listing: res.items.map((x) => x.productId as string),
    };
  };
  const items = [
    per("d", 4, 100, 1000),
    per("a", 1, 100, 1000), // identical to d: tie -> productId asc
    per("b", 2, 200, 2000), // same ppd (10) but higher price: after a, d
    per("c", 3, 50, 400, { conf: "medium" }),
    per("e", 5, 40, 400, { conf: "medium" }),
    per("z", 6, 1, 1000, { priceField: miss }),
    per("y", 7, 1, 1000, { match: false, lookup: null }),
  ];
  it("ppd desc, then price asc, then total desc, then productId asc; sections separate", () => {
    const s = sectionIds(items);
    expect(s.ranked).toEqual(["a#1", "d#2", "b#3"]);
    expect(s.unv).toEqual(["c#1", "e#2"]);
    expect(s.unr).toEqual(["z", "y"]);
  });
  it("same ppd and price, higher total first", () => {
    const s = sectionIds([per("m", 1, 100, 1000), per("n", 2, 200, 2000)]);
    expect(s.ranked).toEqual(["m#1", "n#2"]);
    const t = sectionIds([per("x", 1, 100, 1000, { pack: { packCount: ver(1) } }), per("w", 2, 100, 1000)]);
    expect(t.ranked).toEqual(["w#1", "x#2"]);
  });
  it("result is identical for every input permutation", () => {
    const base = JSON.stringify(rankSearch(items, CTX));
    const perms: number[][] = [];
    const permute = (a: number[], k: number): void => {
      if (k === a.length) { perms.push([...a]); return; }
      for (let i = k; i < a.length; i++) {
        [a[k], a[i]] = [a[i]!, a[k]!];
        if (perms.length < 120) permute(a, k + 1);
        [a[k], a[i]] = [a[i]!, a[k]!];
      }
    };
    permute([0, 1, 2, 3, 4, 5, 6], 0);
    expect(perms.length).toBeGreaterThan(100);
    for (const p of perms) expect(JSON.stringify(rankSearch(p.map((i) => items[i]!), CTX))).toBe(base);
  });
  it("listing order is position asc then productId asc; result carries ctx values", () => {
    const res = rankSearch([per("b", 1, 1, 100), per("a", 1, 1, 100), per("c", Number.NaN, 1, 100), per("d", 0, 1, 100)], CTX);
    expect(res.items.map((i) => i.productId)).toEqual(["d", "a", "b", "c"]);
    expect(res).toMatchObject({ rankingVersion: "r1", computedAt: NOW, asOf: NOW });
  });
  it("is pure: same input twice gives equal output and inputs are not mutated", () => {
    const frozen = JSON.stringify(items);
    expect(rankSearch(items, CTX)).toEqual(rankSearch(items, CTX));
    expect(JSON.stringify(items)).toBe(frozen);
  });
});

// ------------------------------------------------------------------ verification semantics through the read-time serialiser
describe("verification labels", () => {
  const read = (o: Partial<Opts>) => {
    const pub = toPublicResult(rankSearch([mk(o)], CTX), {
      now: NOW, policy: POLICY, searchId: "s" as SearchId, sourceSearchId: "s" as SearchId, servedFrom: "this_search",
      effectiveSearchWindow: POLICY.searchList,
    });
    return pub.ranked[0] ?? pub.rankedUnverified[0] ?? pub.unrankable[0]!;
  };
  it("fully verified item: allVerified", () => {
    const it = read({ pack: { packCount: ver(1), unitNetQuantity: ver(q(1, "kg")) } });
    expect(it.rankStatus).toBe("ranked");
    expect(it.verification).toEqual({ nutrition: true, quantities: true, price: true, ranking: true, allVerified: true });
  });
  it("high match ranks but is not allVerified", () => {
    const it = read({ conf: "high", pack: { unitNetQuantity: ver(q(1, "kg")) } });
    expect(it.rankStatus).toBe("ranked");
    expect(it.verification).toMatchObject({ nutrition: false, ranking: true, allVerified: false });
  });
  it("ranked_unverified never claims ranking or allVerified, even with verified nutrition", () => {
    const it = read({ kind: "url", pack: { unitNetQuantity: ver(q(1, "kg")) } });
    expect(it.rankStatus).toBe("ranked_unverified");
    expect(it.verification).toMatchObject({ nutrition: true, ranking: false, allVerified: false });
  });
});

// ------------------------------------------------------------------ seeded property loop
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("property: ranked never occurs with a non-verified gating field", () => {
  it("20000 seeded random items", () => {
    const rnd = mulberry32(20260101);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const fieldOf = <T,>(v: T): Field<T> => pick<Field<T>>([ver(v), ver(v), ver(v), ver(v), ver(v), ver(v), unv(v, "text_parse"), unv(v, "approximate"), unv(v, "unconfirmed_unit_scope"), miss, amb]);
    let rankedCount = 0;
    let unverifiedCount = 0;
    for (let n = 0; n < 20000; n++) {
      const basis = pick<NutrientBasis>([per100g, per100ml, perPackage, perServing(q(30, "g")), perServing(null, 1), perServing(q(250, "ml"))]);
      const packField = fieldOf(pick([1, 2, 3, 6, 12]));
      const unitField = fieldOf(q(pick([100, 500, 1000, 2]), pick(["g", "kg", "lb", "ml", "fl_oz"] as const)));
      const servField = fieldOf(pick([1, 10, 29, 30]));
      const pieceField = fieldOf(pick([1, 12]));
      const priceField = pick<Field<{ amountMinor: number; currency: CurrencyCode }>>([
        money(pick([500, 1000, 2999])), money(2999), money(2999), money(1500), money(1), unv({ amountMinor: 1000, currency: "USD" as CurrencyCode }, pick(["text_parse", "assumed_default"] as const)),
        money(1000, "EUR"), miss, money(0), money(-5), money(1000, ""),
      ]);
      const o: Partial<Opts> = {
        kind: pick(["asin", "asin", "asin", "asin", "asin", "url", "raw", "unidentified"] as const),
        basis, protein: pick([null, 0, 5, 20, 20, 20, 20, 80, 120]), servings: pick([null, null, 12, 29]),
        priceField, observedAt: pick([NOW, NOW - 30 * D, NOW - 100 * D, null]), availability: pick(["in_stock", "in_stock", "in_stock", "out_of_stock", "unknown"] as const),
        conf: pick(["verified", "verified", "high", "high", "medium", "low"] as const),
        method: pick(["barcode_exact", "barcode_exact", "barcode_exact", "fuzzy_title_brand", "listing_embedded", "label_extraction"] as const),
        match: rnd() > 0.05, lookup: pick([null, "matched", "no_match", "failed", "in_progress", "retry_wait"] as const),
        pack: {
          packCount: packField, unitNetQuantity: unitField, servingsPerPackage: servField, pieceCount: pieceField,
          cues: pick([[], [], [], [cue("pack_count", 3)], [cue("piece_count", 12), cue("pack_count", 2)], [cue("unit_net", 500, "g")]]),
        },
      };
      const item = mk(o);
      const r = rankItem(item, CTX);
      const out = r.outcome;
      if (out.rankStatus === "unrankable") {
        expect(out.reasons.length).toBeGreaterThan(0);
        continue;
      }
      // finite metrics on every non-unrankable outcome
      expect(Number.isFinite(out.metrics.totalProteinG) && out.metrics.totalProteinG > 0).toBe(true);
      expect(Number.isFinite(out.metrics.proteinPerDollar) && out.metrics.proteinPerDollar > 0).toBe(true);
      if (out.rankStatus === "ranked_unverified") {
        unverifiedCount++;
        expect(out.unverifiedReasons.length).toBeGreaterThan(0);
        continue;
      }
      rankedCount++;
      // ranked: every gating field must be verified
      expect(item.product.identity.kind).toBe("asin");
      expect(item.product.identity.asin).not.toBeNull();
      expect(item.price.state).toBe("verified");
      expect(r.price.state).toBe("verified");
      expect(r.price.currency).toBe("USD");
      expect(["verified", "high"]).toContain(item.match!.confidence);
      expect(item.match!.method).not.toBe("label_extraction");
      expect(item.facts!.source).not.toBe("label_extraction");
      expect(out.computation.quantityState).toBe("verified");
      expect(item.availability).not.toBe("out_of_stock");
      // quantity inputs of the chosen formula
      const pk = item.packaging;
      if (pk.packCount.state === "unverified") expect(pk.packCount.value === 1 && pk.packCount.why === "assumed_default").toBe(true);
      if (out.computation.formula === "per_100g_x_net_mass" || out.computation.formula === "per_100ml_x_net_volume") {
        for (const f of [pk.unitNetQuantity, pk.totalNetQuantity]) expect(f.state === "unverified" || f.state === "ambiguous").toBe(false);
        expect(item.packaging.cues.some((c) => c.kind === "unit_net" || c.kind === "total_net") && pk.unitNetQuantity.state !== "verified" && pk.totalNetQuantity.state !== "verified").toBe(false);
      }
      if (out.computation.formula === "per_serving_x_servings") {
        expect(pk.servingsPerPackage.state === "unverified" && item.facts!.servingsPerPackage === null).toBe(false);
        expect(pk.pieceCount.state === "unverified" && item.facts!.servingsPerPackage === null && pk.servingsPerPackage.state !== "verified").toBe(false);
      }
    }
    expect(rankedCount).toBeGreaterThan(30);
    expect(unverifiedCount).toBeGreaterThan(50);
  });
});

describe("cycle 1 fixes", () => {
  const kg = { unitNetQuantity: ver(q(1, "kg")) };
  it.each([[0], [Number.NaN], [2.5], [-1], [Infinity]])("verified pack count %s -> multipack_ambiguous, never default C=1", (v) => {
    expect(codes({ pack: { ...kg, packCount: ver(v) } })).toContain("multipack_ambiguous");
    expect(codes({ pack: { ...kg, packCount: ver(v) } })[0]).toBe("multipack_ambiguous");
  });
  it("unverified pack count 2.5 -> multipack_ambiguous; verified 6 ranks (positive control)", () => {
    expect(codes({ pack: { ...kg, packCount: unv(2.5, "text_parse") } })[0]).toBe("multipack_ambiguous");
    expect(codes({ pack: { ...kg, packCount: unv(0, "assumed_default") } })[0]).toBe("multipack_ambiguous");
    const r = okOutcome({ priceField: money(5000), pack: { ...kg, packCount: ver(6) } });
    expect(r.rankStatus).toBe("ranked");
    expect(r.computation.packCount).toBe(6);
  });
  it("cross-wired nutrition pair (nutritionId or source differs) is nutrition_pending", () => {
    const item = mk({ pack: kg });
    const a = { ...item, match: { ...item.match!, nutritionId: "usda_fdc:other" as NutritionId } };
    const b = { ...item, match: { ...item.match!, source: "open_food_facts" as NutritionSource } };
    for (const x of [a, b]) {
      expect(rankItem(x, CTX).outcome).toMatchObject({ rankStatus: "unrankable", reasons: [{ code: "nutrition_pending" }] });
    }
  });
  it("M5-default pack count: ranked but quantities and allVerified are false at read time", () => {
    const res = rankSearch([mk({ pack: kg })], CTX);
    const pub = toPublicResult(res, {
      now: NOW, policy: POLICY, searchId: "s" as SearchId, sourceSearchId: "s" as SearchId, servedFrom: "this_search",
      effectiveSearchWindow: POLICY.searchList,
    });
    expect(pub.ranked[0]!.computation.packCountState).not.toBe("verified");
    expect(pub.ranked[0]!.verification.quantities).toBe(false);
    expect(pub.ranked[0]!.verification.allVerified).toBe(false);
  });
  it("duplicate productId inputs are not deduped (DB UNIQUE (search_id, product_id) is relied on)", () => {
    const res = rankSearch([mk({ id: "dup", pos: 1, pack: kg }), mk({ id: "dup", pos: 2, pack: kg })], CTX);
    expect(res.items).toHaveLength(2);
    expect(res.items.map((i) => i.product.position)).toEqual([1, 2]);
  });
});
