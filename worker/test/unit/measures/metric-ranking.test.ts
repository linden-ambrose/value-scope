// M15 domain/metric-ranking: registry, query parsing, and the public metric ranking over RankingInputItem + nutrient rows.
import { describe, expect, it } from "vitest";
import type {
  Asin, AvailabilityState, CurrencyCode, EpochMs, Field, IsoTimestamp, MatchConfidence, MatchMethod, NutrientAmounts,
  NutrientBasis, NutrientObservation, NutritionFacts, NutritionId, ProductId, ProductIdentity, ProductNutritionMatch,
  ProductSummary, Quantity, SearchId, UnverifiedWhy, MetricRankingResponse,
} from "@valuescope/contracts";
import type { PackagingFacts } from "../../../src/internal/records";
import type { NutrientRow } from "../../../src/internal/nutrient-rows";
import type { RankingInputItem } from "../../../src/domain/ranking";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { NUTRIENT_IDS } from "../../../src/domain/measures";
import {
  buildMetricRanking, buildMetricRegistry, METRIC_PRESETS, parseMetricQuery,
} from "../../../src/domain/metric-ranking";
import type { MetricRankingItemInput } from "../../../src/domain/metric-ranking";

const D = 86_400_000;
const NOW = 1_800_000_000_000 as EpochMs;
const USD = "USD" as CurrencyCode;
const prov = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null } as const;
const ver = <T,>(value: T): Field<T> => ({ state: "verified", value, provenance: prov });
const unv = <T,>(value: T, why: UnverifiedWhy): Field<T> => ({ state: "unverified", value, provenance: prov, why });
const miss = { state: "missing", reason: null } as const;
const q = (value: number, unit: Quantity["unit"]): Quantity => ({ value, unit });
const per100g: NutrientBasis = { kind: "per_100g" };
const perServing = (quantity: Quantity | null, piecesPerServing: number | null = null): NutrientBasis => ({
  kind: "per_serving", serving: { quantity, householdText: null, piecesPerServing },
});
const NO_AMOUNTS: NutrientAmounts = { proteinG: null, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null };

const row = (key: string, amount: number | null, extra: Partial<NutrientRow> = {}): NutrientRow => {
  const unit = key === "energy" ? "kcal" : ["protein", "fat", "carbohydrate", "fiber", "sugar"].includes(key) ? "g" : "mg";
  return {
    nutritionId: "", nutrientKey: key as NutrientRow["nutrientKey"], state: amount === null ? "unavailable" : amount === 0 ? "zero" : "present",
    amount, unit: amount === null ? null : unit, sourceNutrientId: null, originalName: null, originalValue: amount, originalUnit: null,
    qualifier: null, note: null, ...extra,
  };
};

interface Opts {
  id: string; pos: number; basis: NutrientBasis | null; amounts: Partial<NutrientAmounts>; rows: NutrientRow[] | null;
  nutrients: NutrientObservation[] | undefined; servingsFacts: number | null;
  price: Field<{ amountMinor: number; currency: CurrencyCode }>; availability: AvailabilityState; observedAt: number | null;
  conf: MatchConfidence; method: MatchMethod; match: boolean; crossWired: boolean; pack: Partial<PackagingFacts>;
}
const money = (amountMinor: number, currency = "USD"): Field<{ amountMinor: number; currency: CurrencyCode }> => ver({ amountMinor, currency: currency as CurrencyCode });

function mk(o: Partial<Opts> = {}): MetricRankingItemInput {
  const f: Opts = {
    id: "p1", pos: 1, basis: per100g, amounts: {}, rows: [], nutrients: undefined, servingsFacts: null, price: money(1000),
    availability: "in_stock", observedAt: NOW, conf: "verified", method: "barcode_exact", match: true, crossWired: false,
    pack: { unitNetQuantity: ver(q(500, "g")) }, ...o,
  };
  const pid = f.id as ProductId;
  const identity: ProductIdentity = {
    productId: pid, marketplace: "US", kind: "asin", confidence: "high", asin: "B000000001" as Asin, asinSource: "record_field", gtins: [],
  };
  const nid = `usda_fdc:${f.id}` as NutritionId;
  const facts: NutritionFacts = {
    nutritionId: nid, source: "usda_fdc", sourceRef: `ref-${f.id}`, basisIssue: f.basis === null ? "unknown" : null, basis: f.basis,
    amounts: { ...NO_AMOUNTS, ...f.amounts }, servingsPerPackage: f.servingsFacts, name: null, brand: null, gtin: null,
    fetchedAt: NOW, expiresAt: (NOW + 90 * D) as EpochMs, ...(f.nutrients === undefined ? {} : { nutrients: f.nutrients }),
  };
  const match: ProductNutritionMatch = {
    productId: (f.crossWired ? "other" : pid) as ProductId, nutritionId: nid, source: "usda_fdc", method: f.method, score: 100,
    confidence: f.conf, verified: f.conf === "verified", matchedName: "m", matchedBrand: null, matcherVersion: "m2-1",
    matchedAt: NOW, expiresAt: (NOW + 90 * D) as EpochMs,
  };
  const packaging: PackagingFacts = {
    packCount: miss, unitNetQuantity: miss, totalNetQuantity: miss, servingsPerPackage: miss, pieceCount: miss, cues: [], ...f.pack,
  };
  const item: RankingInputItem = {
    product: { identity, title: `t-${f.id}`, brand: "b", productUrl: null, imageUrl: null, metadataFetchedAt: NOW },
    membership: { position: f.pos, page: 1, attribution: "provider_page_field" },
    packaging, price: f.price, availability: f.availability,
    priceObservedAt: f.observedAt === null ? null : (f.observedAt as EpochMs),
    match: f.match ? match : null, facts: f.match ? facts : null, lookup: f.match ? "matched" : "no_match",
  };
  return { item, rows: f.rows === null ? null : { rows: f.rows.map((r) => ({ ...r, nutritionId: nid })) } };
}

const summarize = (i: RankingInputItem): ProductSummary => ({
  productId: i.product.identity.productId, marketplace: "US", asin: null, identityConfidence: "high", title: i.product.title,
  brand: i.product.brand, imageUrl: null, productUrl: null, page: 1, position: i.membership.position,
});

function run(numerator: string, denominator: string, items: MetricRankingItemInput[], extra: { direction?: "higher_is_better" | "lower_is_better"; limit?: number; currency?: string; fresh?: boolean } = {}): MetricRankingResponse {
  const preset = METRIC_PRESETS.find((p) => p.numerator === numerator && p.denominator === denominator);
  return buildMetricRanking({
    numerator, denominator, direction: extra.direction ?? preset?.direction ?? "higher_is_better", limit: extra.limit ?? 25,
    searchId: "srch_test" as SearchId, computedAt: "2027-01-15T08:00:00.000Z" as IsoTimestamp, items,
    expectedCurrency: (extra.currency ?? "USD") as CurrencyCode, summarize,
    ...(extra.fresh === true ? { freshness: { now: NOW, policy: DEFAULT_FRESHNESS_POLICY } } : {}),
  });
}
const codes = (r: MetricRankingResponse, id: string): string[] => r.unrankable.find((u) => u.productId === id)?.reasons.map((x) => x.code) ?? [];
const ranked = (r: MetricRankingResponse): string[] => r.ranked.map((x) => x.productId);

// ------------------------------------------------------------------ registry

describe("buildMetricRegistry", () => {
  it("lists every registry nutrient, the two operands, the presets and USD only", () => {
    const reg = buildMetricRegistry();
    expect(reg.nutrients.map((n) => n.key)).toEqual([...NUTRIENT_IDS]);
    expect(reg.nutrients.find((n) => n.key === "magnesium")).toEqual({ key: "magnesium", label: "Magnesium", unit: "mg" });
    expect(reg.nutrients.find((n) => n.key === "energy")?.unit).toBe("kcal");
    expect(reg.operands.map((o) => o.key)).toEqual(["price", "net_mass_g"]);
    expect(reg.presets.map((p) => p.id).sort()).toEqual([
      "calories_per_protein", "fiber_per_calorie", "magnesium_per_dollar", "magnesium_per_sodium", "potassium_per_calorie", "price_per_100g", "protein_per_dollar",
    ]);
    expect(reg.presets.find((p) => p.id === "calories_per_protein")?.direction).toBe("lower_is_better");
    expect(reg.currencies).toEqual(["USD"]);
  });

  it("every preset round-trips through parseMetricQuery with its default direction", () => {
    for (const p of METRIC_PRESETS) {
      expect(parseMetricQuery({ numerator: p.numerator, denominator: p.denominator })).toEqual({
        ok: true, numerator: p.numerator, denominator: p.denominator, direction: p.direction, limit: 25,
      });
    }
  });
});

// ------------------------------------------------------------------ query parsing

describe("parseMetricQuery", () => {
  it.each<[string, Record<string, string | undefined>, string]>([
    ["missing numerator", { denominator: "price" }, "invalid_operand"],
    ["missing denominator", { numerator: "magnesium" }, "invalid_operand"],
    ["case differs", { numerator: "Magnesium", denominator: "price" }, "invalid_operand"],
    ["whitespace", { numerator: " magnesium", denominator: "price" }, "invalid_operand"],
    ["__proto__", { numerator: "__proto__", denominator: "price" }, "invalid_operand"],
    ["constructor", { numerator: "constructor", denominator: "price" }, "invalid_operand"],
    ["toString", { numerator: "magnesium", denominator: "toString" }, "invalid_operand"],
    ["sql-ish", { numerator: "magnesium'; DROP TABLE nutrition_nutrients;--", denominator: "price" }, "invalid_operand"],
    ["duplicate folded", { numerator: "magnesium,magnesium", denominator: "price" }, "invalid_operand"],
    ["unmapped key", { numerator: "unmapped:usda_fdc:1177", denominator: "price" }, "invalid_operand"],
    ["net_volume not offered", { numerator: "magnesium", denominator: "net_volume" }, "invalid_operand"],
    ["unknown param", { numerator: "magnesium", denominator: "price", sort: "x" }, "invalid_operand"],
    ["price/price", { numerator: "price", denominator: "price" }, "same_operand"],
    ["same nutrient", { numerator: "sodium", denominator: "sodium" }, "same_operand"],
    ["net/net", { numerator: "net_mass_g", denominator: "net_mass_g" }, "same_operand"],
    ["bad direction", { numerator: "magnesium", denominator: "price", direction: "desc" }, "invalid_direction"],
    ["direction case", { numerator: "magnesium", denominator: "price", direction: "Higher_is_better" }, "invalid_direction"],
    ["limit 0", { numerator: "magnesium", denominator: "price", limit: "0" }, "invalid_limit"],
    ["limit 101", { numerator: "magnesium", denominator: "price", limit: "101" }, "invalid_limit"],
    ["limit negative", { numerator: "magnesium", denominator: "price", limit: "-1" }, "invalid_limit"],
    ["limit decimal", { numerator: "magnesium", denominator: "price", limit: "2.5" }, "invalid_limit"],
    ["limit exp", { numerator: "magnesium", denominator: "price", limit: "1e2" }, "invalid_limit"],
    ["limit empty", { numerator: "magnesium", denominator: "price", limit: "" }, "invalid_limit"],
    ["limit long", { numerator: "magnesium", denominator: "price", limit: "0000025" }, "invalid_limit"],
  ])("%s => %s", (_n, params, code) => {
    const r = parseMetricQuery(params);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe(code);
      expect(r.message.length).toBeGreaterThan(0);
    }
  });

  it("accepts valid queries with defaults and explicit values", () => {
    expect(parseMetricQuery({ numerator: "magnesium", denominator: "sodium", direction: "lower_is_better", limit: "100" }))
      .toEqual({ ok: true, numerator: "magnesium", denominator: "sodium", direction: "lower_is_better", limit: 100 });
    expect(parseMetricQuery({ numerator: "iron", denominator: "price", direction: undefined, limit: undefined }))
      .toEqual({ ok: true, numerator: "iron", denominator: "price", direction: "higher_is_better", limit: 25 });
    expect(parseMetricQuery({ numerator: "net_mass_g", denominator: "price", limit: "1" })).toMatchObject({ ok: true, limit: 1 });
  });

  it("hostile containers never throw", () => {
    const throwing = new Proxy({}, { ownKeys: () => { throw new Error("x"); } }) as Record<string, string>;
    expect(parseMetricQuery(throwing)).toMatchObject({ ok: false, code: "invalid_operand" });
    expect(parseMetricQuery(null as unknown as Record<string, string>)).toMatchObject({ ok: false });
    expect(parseMetricQuery({ numerator: 7, denominator: "price" } as unknown as Record<string, string>)).toMatchObject({ ok: false, code: "invalid_operand" });
    const proto = JSON.parse('{"__proto__": {"numerator": "magnesium"}, "denominator": "price"}') as Record<string, string>;
    expect(parseMetricQuery(proto)).toMatchObject({ ok: false, code: "invalid_operand" });
  });
});

// ------------------------------------------------------------------ golden rankings

describe("buildMetricRanking: magnesium per dollar (priced)", () => {
  // A: 100 mg/100 g x 500 g verified net = 500 mg; $10 => 50 mg/USD.
  // B: 100 mg per 2 g serving x 60 servings (verified) = 6000 mg; $24 => 250 mg/USD (the M14 golden).
  const items = [
    mk({ id: "a", rows: [row("magnesium", 100)] }),
    mk({ id: "b", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], price: money(2400), pack: { servingsPerPackage: ver(60) } }),
    mk({ id: "c", rows: [row("magnesium", 100)], price: miss }),
    mk({ id: "d", rows: [row("magnesium", 100)], price: money(900, "EUR") }),
    mk({ id: "e", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], pack: {} }), // no servings, no net
  ];
  const r = run("magnesium", "price", items);

  it("ranks by the raw ratio with full precision and package-total operands", () => {
    expect(ranked(r)).toEqual(["b", "a"]);
    expect(r.ranked[0]).toMatchObject({ rank: 1, value: 250, unit: "mg per USD", verification: "verified", status: "ranked", reasons: [] });
    expect(r.ranked[1]?.value).toBe(50);
    expect(r.ranked[0]?.operands).toEqual([
      { role: "numerator", key: "magnesium", amount: 6000, unit: "mg", verification: "verified", basis: "package", source: "usda_fdc" },
      { role: "denominator", key: "price", amount: 24, unit: "USD", verification: "verified", basis: "package", source: "amazon_listing" },
    ]);
    expect(r.metric).toEqual({ numerator: "magnesium", denominator: "price", direction: "higher_is_better", unit: "mg per USD", label: "Magnesium per dollar" });
    expect(r.counts).toEqual({ ranked: 2, unrankable: 3, total: 5 });
  });

  it("missing price, currency mismatch and per_serving without servings/net are separate unrankables", () => {
    expect(codes(r, "c")).toEqual(["price_unavailable"]);
    expect(codes(r, "d")).toEqual(["incomparable_currency"]);
    expect(codes(r, "e")).toEqual(["package_quantity_unverified"]);
    expect(r.unrankable.every((u) => u.rank === null && u.value === null && u.verification === null && u.reasons.length > 0)).toBe(true);
    expect(r.notices.map((n) => n.code)).toEqual(["price_metric_needs_package_quantity"]);
  });

  it("per_serving uses servings derived from verified net / serving (S2) and refuses a servings conflict", () => {
    const s2 = run("magnesium", "price", [mk({ id: "s2", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], price: money(2400), pack: { unitNetQuantity: ver(q(120, "g")) } })]);
    expect(s2.ranked[0]?.value).toBeCloseTo(250, 12);
    const conflict = run("magnesium", "price", [mk({ id: "x", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], pack: { unitNetQuantity: ver(q(120, "g")), servingsPerPackage: ver(10) } })]);
    expect(codes(conflict, "x")).toEqual(["package_quantity_unverified"]);
  });

  it("unverified servings (title text) or net quantity => operand unverified", () => {
    const u = run("magnesium", "price", [
      mk({ id: "s", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], pack: { servingsPerPackage: unv(60, "text_parse") } }),
      mk({ id: "n", rows: [row("magnesium", 100)], pack: { unitNetQuantity: unv(q(500, "g"), "text_parse") } }),
    ]);
    for (const it of u.ranked) {
      expect(it.verification).toBe("unverified");
      expect(it.operands[0]?.verification).toBe("unverified");
      expect(it.operands[1]?.verification).toBe("verified");
    }
  });

  it("an unverified price state makes the price operand unverified", () => {
    const u = run("magnesium", "price", [mk({ id: "a", rows: [row("magnesium", 100)], price: unv({ amountMinor: 1000, currency: USD }, "text_parse") })]);
    expect(u.ranked[0]?.operands[1]?.verification).toBe("unverified");
    expect(u.ranked[0]?.verification).toBe("unverified");
  });

  it("out of stock / expired price: price not used for price metrics (ranking.ts rule), nutrient metrics unaffected", () => {
    const oos = mk({ id: "o", rows: [row("magnesium", 100), row("sodium", 50)], availability: "out_of_stock" });
    expect(codes(run("magnesium", "price", [oos]), "o")).toEqual(["price_unavailable"]);
    expect(ranked(run("magnesium", "sodium", [oos]))).toEqual(["o"]);
    const old = mk({ id: "x", rows: [row("magnesium", 100)], observedAt: NOW - 400 * D });
    expect(codes(run("magnesium", "price", [old], { fresh: true }), "x")).toEqual(["price_unavailable"]);
    expect(ranked(run("magnesium", "price", [mk({ id: "y", rows: [row("magnesium", 100)], availability: "unknown" })]))).toEqual(["y"]);
  });

  it("no usable price anywhere => no_priced_products notice", () => {
    const n = run("magnesium", "price", [mk({ id: "a", rows: [row("magnesium", 100)], price: miss }), mk({ id: "b", rows: [row("magnesium", 1)], price: money(5, "EUR") })]);
    expect(n.notices.map((x) => x.code)).toContain("no_priced_products");
    expect(n.counts.ranked).toBe(0);
  });

  it("multipack: unverified pack count > 1 is never multiplied (refused), verified count is", () => {
    const unvPack = run("magnesium", "price", [mk({ id: "p", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], pack: { packCount: unv(3, "text_parse"), servingsPerPackage: ver(10) } })]);
    expect(codes(unvPack, "p")).toEqual(["package_quantity_unverified"]);
    const verPack = run("magnesium", "price", [mk({ id: "p", basis: perServing(q(2, "g")), rows: [row("magnesium", 100)], price: money(3000), pack: { packCount: ver(3), servingsPerPackage: ver(10) } })]);
    expect(verPack.ranked[0]?.operands[0]?.amount).toBe(3000);
    expect(verPack.ranked[0]?.value).toBe(100);
  });
});

describe("buildMetricRanking: nutrient-only ratios (same basis, no package data needed)", () => {
  it("magnesium per sodium, missing vs zero, no match, partial_nutrition", () => {
    const r = run("magnesium", "sodium", [
      mk({ id: "a", rows: [row("magnesium", 120), row("sodium", 40)], pack: {} }),
      mk({ id: "b", rows: [row("magnesium", 30), row("sodium", 60)] }),
      mk({ id: "zero", rows: [row("magnesium", 30), row("sodium", 0)] }),
      mk({ id: "missing", rows: [row("magnesium", 30)] }),
      mk({ id: "nonum", rows: [row("sodium", 30)] }),
      mk({ id: "nomatch", match: false }),
      mk({ id: "low", rows: [row("magnesium", 120), row("sodium", 1)], conf: "low" }),
      mk({ id: "wired", rows: [row("magnesium", 120), row("sodium", 1)], crossWired: true }),
    ]);
    expect(ranked(r)).toEqual(["a", "b"]);
    expect(r.ranked[0]).toMatchObject({ value: 3, unit: "mg per mg", verification: "verified" });
    expect(r.ranked[0]?.operands[0]).toEqual({ role: "numerator", key: "magnesium", amount: 120, unit: "mg", verification: "verified", basis: "per_100g", source: "usda_fdc" });
    expect(codes(r, "zero")).toEqual(["zero_denominator"]);
    expect(r.unrankable.find((u) => u.productId === "zero")?.operands[1]?.amount).toBe(0);
    expect(codes(r, "missing")).toEqual(["missing_denominator"]);
    expect(codes(r, "nonum")).toEqual(["missing_numerator"]);
    expect(codes(r, "nomatch")).toEqual(["no_nutrition_match"]);
    expect(codes(r, "low")).toEqual(["no_nutrition_match"]);
    expect(codes(r, "wired")).toEqual(["no_nutrition_match"]);
    expect(r.notices.map((n) => n.code)).toEqual(["partial_nutrition"]);
  });

  it("calories per protein is lower-is-better (200 kcal / 20 g = 10)", () => {
    const r = run("energy", "protein", [
      mk({ id: "hi", rows: [row("energy", 400), row("protein", 20)] }),
      mk({ id: "lo", rows: [row("energy", 200), row("protein", 20)] }),
    ]);
    expect(r.metric.direction).toBe("lower_is_better");
    expect(r.ranked.map((x) => [x.productId, x.value, x.unit])).toEqual([["lo", 10, "kcal per g"], ["hi", 20, "kcal per g"]]);
    const flipped = run("energy", "protein", [mk({ id: "hi", rows: [row("energy", 400), row("protein", 20)] }), mk({ id: "lo", rows: [row("energy", 200), row("protein", 20)] })], { direction: "higher_is_better" });
    expect(ranked(flipped)).toEqual(["hi", "lo"]);
  });

  it("potassium per calorie (400 mg / 200 kcal = 2) and per_serving same-basis", () => {
    const r = run("potassium", "energy", [
      mk({ id: "a", rows: [row("potassium", 400), row("energy", 200)] }),
      mk({ id: "s", basis: perServing(q(30, "g")), rows: [row("potassium", 90), row("energy", 30)], pack: {} }),
    ]);
    expect(r.ranked.map((x) => [x.productId, x.value])).toEqual([["s", 3], ["a", 2]]);
    expect(r.ranked[0]?.operands[0]?.basis).toBe("per_serving");
  });

  it("basis unknown => incompatible_basis (never guessed)", () => {
    const r = run("magnesium", "sodium", [mk({ id: "u", basis: null, rows: [row("magnesium", 1), row("sodium", 1)] })]);
    expect(codes(r, "u")).toEqual(["incompatible_basis"]);
  });

  it("medium match => unverified operands; '~' approximate => estimated", () => {
    const r = run("magnesium", "sodium", [
      mk({ id: "m", rows: [row("magnesium", 10), row("sodium", 10)], conf: "medium" }),
      mk({ id: "e", rows: [row("magnesium", 10), row("sodium", 10, { qualifier: "approximate" })] }),
      mk({ id: "l", rows: [row("magnesium", 10), row("sodium", 10)], method: "listing_embedded" }),
    ]);
    const by = (id: string) => r.ranked.find((x) => x.productId === id);
    expect(by("m")?.verification).toBe("unverified");
    expect(by("m")?.operands.map((o) => o.verification)).toEqual(["unverified", "unverified"]);
    expect(by("e")?.verification).toBe("estimated");
    expect(by("e")?.operands.map((o) => o.verification)).toEqual(["verified", "estimated"]);
    expect(by("l")?.verification).toBe("unverified");
  });

  it("implausible per-100 g values are not used", () => {
    const r = run("protein", "energy", [mk({ id: "x", rows: [row("protein", 150), row("energy", 400)] })]);
    expect(codes(r, "x")).toEqual(["missing_numerator"]);
  });

  it("trace / unavailable rows are missing, never zero", () => {
    const r = run("magnesium", "sodium", [
      mk({ id: "t", rows: [row("magnesium", 10), { ...row("sodium", null), state: "trace" }] }),
      mk({ id: "u", rows: [row("magnesium", 10), row("sodium", null)] }),
    ]);
    expect(codes(r, "t")).toEqual(["missing_denominator"]);
    expect(codes(r, "u")).toEqual(["missing_denominator"]);
  });
});

describe("buildMetricRanking: legacy-only records and facts.nutrients", () => {
  it("rows null => legacy amounts still rank protein metrics (and protein per dollar)", () => {
    const legacyNull = mk({ id: "l", rows: null, amounts: { proteinG: 20, caloriesKcal: 200 }, pack: { unitNetQuantity: ver(q(1000, "g")) }, price: money(2000) });
    const readerLegacy = mk({ id: "r", rows: [row("protein", 20), row("energy", 200)], pack: { unitNetQuantity: ver(q(1000, "g")) }, price: money(2000) });
    const ppd = run("protein", "price", [legacyNull, readerLegacy]);
    expect(ppd.ranked.map((x) => [x.productId, x.value])).toEqual([["l", 10], ["r", 10]]);
    expect(ppd.ranked[0]?.operands[0]?.amount).toBe(200);
    expect(run("energy", "protein", [legacyNull]).ranked[0]?.value).toBe(10);
  });

  it("table rows win per key; legacy amounts fill the rest; facts.nutrients used when rows are not read", () => {
    const merged = run("magnesium", "protein", [mk({ id: "m", rows: [row("magnesium", 50)], amounts: { proteinG: 25 } })]);
    expect(merged.ranked[0]?.value).toBe(2);
    const obsItem = mk({ id: "o", rows: null, amounts: { proteinG: 10 }, nutrients: [{ nutrientKey: "magnesium", state: "present", amount: 40, unit: "mg", sourceNutrientId: "1090", originalName: null, originalValue: 40, originalUnit: "MG", qualifier: null, note: null }] });
    expect(run("magnesium", "protein", [obsItem]).ranked[0]?.value).toBe(4);
    const wins = run("protein", "energy", [mk({ id: "w", rows: [row("protein", 30), row("energy", 300)], amounts: { proteinG: 99 } })]);
    expect(wins.ranked[0]?.value).toBe(0.1);
  });

  it("rows naming another record are ignored", () => {
    const it = mk({ id: "a", rows: [] });
    const foreign: MetricRankingItemInput = { item: it.item, rows: { rows: [{ ...row("magnesium", 10), nutritionId: "usda_fdc:zzz" }, { ...row("sodium", 5), nutritionId: "usda_fdc:a" }] } };
    expect(codes(run("magnesium", "sodium", [foreign]), "a")).toEqual(["missing_numerator"]);
  });
});

describe("buildMetricRanking: price per 100 g and net mass", () => {
  it("price / net_mass_g is per 100 g; missing net => package_quantity_unverified", () => {
    const r = run("price", "net_mass_g", [
      mk({ id: "a", price: money(500), pack: { unitNetQuantity: ver(q(500, "g")) }, match: false }),
      mk({ id: "b", price: money(500), pack: { unitNetQuantity: ver(q(1, "kg")) }, match: false }),
      mk({ id: "c", price: money(500), pack: {}, match: false }),
      mk({ id: "v", price: money(500), pack: { unitNetQuantity: ver(q(500, "ml")) }, match: false }),
    ]);
    expect(r.metric).toMatchObject({ unit: "USD per 100 g", direction: "lower_is_better", label: "Price per 100 g" });
    expect(r.ranked.map((x) => [x.productId, x.value])).toEqual([["b", 0.5], ["a", 1]]);
    expect(r.ranked[0]?.operands[1]).toMatchObject({ key: "net_mass_g", amount: 1000, unit: "g", basis: "package", source: "amazon_listing" });
    expect(codes(r, "c")).toEqual(["package_quantity_unverified"]);
    expect(codes(r, "v")).toEqual(["package_quantity_unverified"]);
    expect(r.notices.map((n) => n.code)).not.toContain("partial_nutrition");
  });
});

describe("buildMetricRanking: ordering, limit, robustness", () => {
  const a = () => mk({ id: "a", pos: 3, rows: [row("magnesium", 10), row("sodium", 10)] });
  const b = () => mk({ id: "b", pos: 1, rows: [row("magnesium", 10), row("sodium", 10)] });
  const c = () => mk({ id: "c", pos: 2, rows: [row("magnesium", 20), row("sodium", 10)] });

  it("ties broken by productId; independent of input order", () => {
    const r1 = run("magnesium", "sodium", [a(), b(), c()]);
    const r2 = run("magnesium", "sodium", [c(), b(), a()]);
    expect(ranked(r1)).toEqual(["c", "a", "b"]);
    expect(r2).toEqual(r1);
    expect(r1.ranked.map((x) => x.rank)).toEqual([1, 2, 3]);
  });

  it("limit applies per section; counts are totals", () => {
    const r = run("magnesium", "sodium", [a(), b(), c(), mk({ id: "x", match: false }), mk({ id: "y", match: false })], { limit: 2 });
    expect(r.ranked.length).toBe(2);
    expect(r.unrankable.length).toBe(2);
    expect(r.counts).toEqual({ ranked: 3, unrankable: 2, total: 5 });
  });

  it("does not leak raw provider payloads or internal ids", () => {
    const r = run("magnesium", "price", [mk({ id: "a", rows: [row("magnesium", 10, { sourceNutrientId: "1090", originalName: "Magnesium, Mg" })] })]);
    const text = JSON.stringify(r);
    expect(text).not.toContain("usda_fdc:a");
    expect(text).not.toContain("ref-a");
    expect(text).not.toContain("1090");
    expect(Object.keys(r.ranked[0] ?? {}).sort()).toEqual(["operands", "product", "productId", "rank", "reasons", "status", "unit", "value", "verification"]);
  });

  it("hostile input never throws", () => {
    const evil = new Proxy({}, { get: () => { throw new Error("boom"); } }) as RankingInputItem;
    const hostileRows: MetricRankingItemInput = { item: a().item, rows: { rows: [null, 7, { nutrientKey: "__proto__", state: "present", amount: 1 }, row("magnesium", Number.NaN), row("sodium", Number.POSITIVE_INFINITY)] as unknown as NutrientRow[] } };
    const weirdPrice = mk({ id: "p", rows: [row("magnesium", 10)], price: ver({ amountMinor: Number.NaN, currency: "usd" as CurrencyCode }) });
    const weirdCur = mk({ id: "q", rows: [row("magnesium", 10)], price: ver({ amountMinor: 100, currency: "us dollars" as CurrencyCode }) });
    const inputs = [null, undefined, 5, { item: evil, rows: null }, hostileRows, weirdPrice, weirdCur] as unknown as MetricRankingItemInput[];
    for (const [n, d] of [["magnesium", "sodium"], ["magnesium", "price"], ["price", "net_mass_g"], ["__proto__", "price"], ["price", "price"]] as const) {
      expect(() => run(n, d, inputs)).not.toThrow();
    }
    const r = run("magnesium", "price", inputs);
    expect(codes(r, "p")).toEqual(["price_unavailable"]);
    expect(codes(r, "q")).toEqual(["incomparable_currency"]);
    expect(r.counts.total).toBe(3);
    const bad = run("__proto__", "price", [a()]);
    expect(bad.counts.ranked).toBe(0);
    expect(codes(bad, "a")).toEqual(["invalid_input"]);
    expect(() => buildMetricRanking({ ...({} as Parameters<typeof buildMetricRanking>[0]), items: null as unknown as [] })).not.toThrow();
  });
});
