import { describe, expect, it } from "vitest";
import type { NutrientBasis, Quantity } from "@valuescope/contracts";
import type { QuantityCue } from "../../../src/internal/records";
import { computeMetrics, computeTotalProtein, displayMetrics, pricePerPackMinor, proteinPerDollar, selectOffNutrition } from "../../../src/domain/nutrition";
import type { TotalProteinInput, TotalProteinResult } from "../../../src/domain/nutrition";
import { resolveNetQuantity, resolvePackCount } from "../../../src/domain/packaging";
import type { PackCountInput } from "../../../src/domain/packaging";

const q = (value: number, unit: Quantity["unit"]): Quantity => ({ value, unit });
const cue = (kind: QuantityCue["kind"], value: number, unit: QuantityCue["unit"] = null, extra: Partial<QuantityCue> = {}): QuantityCue => ({
  kind, value, unit, text: "", approximate: false, isRange: false, ...extra,
});
const noPack: PackCountInput = { structured: null, cues: [], multiplyForm: null, cueWordWithoutNumber: false };
const per100g: NutrientBasis = { kind: "per_100g" };
const per100ml: NutrientBasis = { kind: "per_100ml" };
const perPackage: NutrientBasis = { kind: "per_package" };
const perServing = (quantity: Quantity | null, piecesPerServing: number | null = null, householdText: string | null = null): NutrientBasis => ({
  kind: "per_serving", serving: { quantity, householdText, piecesPerServing },
});

interface Scenario {
  basis: NutrientBasis | null; basisIssue?: "mixed" | "unknown" | null; proteinG: number | null;
  pack?: Partial<PackCountInput>;
  structuredUnit?: Quantity; structuredTotal?: Quantity; cues?: QuantityCue[];
  servings?: number | null; pieces?: TotalProteinInput["pieceCount"];
}
function run(s: Scenario): TotalProteinResult {
  const packCount = resolvePackCount({ ...noPack, ...s.pack });
  const C = packCount.ok ? packCount.value : 1;
  const net = resolveNetQuantity({ packCount: C, structuredUnit: s.structuredUnit ?? null, structuredTotal: s.structuredTotal ?? null, itemWeight: null, cues: s.cues ?? [] });
  return computeTotalProtein({
    basis: s.basis, basisIssue: s.basisIssue ?? null, proteinG: s.proteinG, packCount, net,
    servingsPerPackage: s.servings ?? null, pieceCount: s.pieces ?? null,
  });
}
function computed(r: TotalProteinResult) {
  if (r.status !== "computed") throw new Error(`expected computed, got ${r.reasons.join(",")}`);
  return r;
}
function ppdOf(r: TotalProteinResult, priceMinor: number): number {
  const m = computeMetrics(r, priceMinor);
  if (!m.ok) throw new Error(m.reasons.join(","));
  return m.metrics.proteinPerDollar;
}
const unrankable = (r: TotalProteinResult): readonly string[] => (r.status === "unrankable" ? r.reasons : []);

describe("worked examples (pure parts of section 11)", () => {
  it("E1 trap: per-serving protein x servings per container (240 g, ppd 10.000), not 20/24.00", () => {
    const r = computed(run({ basis: perServing(q(60, "g"), 1, "1 bar (60 g)"), proteinG: 20, servings: 12 }));
    expect(r.totalProteinG).toBe(240);
    expect(r.formula).toBe("per_serving_x_servings");
    expect(r.computation).toMatchObject({ servingsTotal: 12, packCount: 1, packCountState: "unverified", quantityState: "verified" });
    expect(r.unverifiedReasons).toEqual([]); // C = 1 default is exempt
    expect(ppdOf(r, 2400)).toBeCloseTo(10, 3);
    const m = computeMetrics(r, 2400);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(10);
  });
  it("E1b servings from title '12 Count' (unverified servings_inferred); no count -> servings_per_package_missing", () => {
    const basis = perServing(null, 1, "1 bar");
    const r = computed(run({ basis, proteinG: 20, pieces: { value: 12, level: "unverified", why: "text_parse" } }));
    expect(r.totalProteinG).toBe(240);
    expect(r.computation.quantityState).toBe("unverified");
    expect(r.unverifiedReasons).toEqual(["servings_inferred"]);
    expect(unrankable(run({ basis, proteinG: 20 }))).toEqual(["servings_per_package_missing", "serving_size_missing"]);
  });
  it("E2 per-100g with 2 lb: 725.747792 g, ppd 24.200 (24.19966)", () => {
    const r = computed(run({ basis: per100g, proteinG: 80, structuredUnit: q(2, "lb") }));
    expect(r.totalProteinG).toBeCloseTo(725.747792, 6);
    expect(r.computation.netQuantityG).toBeCloseTo(907.18474, 8);
    const ppd = ppdOf(r, 2999);
    expect(ppd).toBeCloseTo(24.19966, 5);
    const m = computeMetrics(r, 2999);
    expect(m.ok && displayMetrics(m.metrics)).toMatchObject({ totalProteinG: 725.7, proteinPerDollar: 24.2 });
    expect(80 / 29.99).toBeCloseTo(2.66756, 5); // doc prints 2.667 (truncated; 3-decimal rounding is 2.668)
  });
  it("E3 4-pack of 16 oz: 598.7419284 g, ppd 14.984", () => {
    const r = computed(run({ basis: per100g, proteinG: 33, pack: { structured: 4 }, structuredUnit: q(16, "oz") }));
    expect(r.totalProteinG).toBeCloseTo(598.7419284, 7);
    expect(r.computation).toMatchObject({ packCount: 4, packCountState: "verified", quantityState: "verified" });
    const m = computeMetrics(r, 3996);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(14.984);
  });
  it("E4 price missing: no metrics (price_missing); E4 price 0 and negative are price_invalid", () => {
    const r = computed(run({ basis: per100g, proteinG: 33, structuredUnit: q(1, "kg") }));
    expect(computeMetrics(r, null)).toEqual({ ok: false, reasons: ["price_missing"] });
    expect(computeMetrics(r, 0)).toEqual({ ok: false, reasons: ["price_invalid"] });
    expect(computeMetrics(r, -400)).toEqual({ ok: false, reasons: ["price_invalid"] });
  });
  it("E6 per-100g without net weight -> net_quantity_missing", () => {
    expect(unrankable(run({ basis: per100g, proteinG: 21 }))).toEqual(["net_quantity_missing"]);
  });
  it("E7 ambiguous multipack -> multipack_ambiguous only; resolved with structured C=2, m=12 -> 480 g, ppd 10.000", () => {
    const basis = perServing(null, 1, "1 bar");
    const cues = [cue("piece_count", 12), cue("pack_count", 2)];
    expect(unrankable(run({ basis, proteinG: 20, pack: { cues } }))).toEqual(["multipack_ambiguous"]);
    const r = computed(run({ basis, proteinG: 20, pack: { structured: 2, cues }, pieces: { value: 12, level: "verified" } }));
    expect(r.totalProteinG).toBe(480);
    expect(r.computation.servingsTotal).toBe(24);
    expect(ppdOf(r, 4800)).toBeCloseTo(10, 3);
  });
  it("E8 volume net with a per-100g basis -> volume_density_required (never converted)", () => {
    expect(unrankable(run({ basis: per100g, proteinG: 9, structuredUnit: q(330, "ml") }))).toEqual(["volume_density_required"]);
  });
  it("E8 mirror: mass net with a per-100ml basis -> volume_density_required (also covers plain 'oz' on a per-100ml basis)", () => {
    expect(unrankable(run({ basis: per100ml, proteinG: 8, structuredUnit: q(12, "oz") }))).toEqual(["volume_density_required"]);
  });
  it("E9 per-100ml, 12 x 11 fl oz: 312.29647218 g, ppd 11.157", () => {
    const r = computed(run({ basis: per100ml, proteinG: 8, pack: { structured: 12 }, structuredUnit: q(11, "fl_oz") }));
    expect(r.formula).toBe("per_100ml_x_net_volume");
    expect(r.computation.netQuantityMl).toBeCloseTo(3903.70590225, 8);
    expect(r.computation.netQuantityG).toBeNull();
    expect(r.totalProteinG).toBeCloseTo(312.29647218, 8);
    const m = computeMetrics(r, 2799);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(11.157);
    expect(m.ok && m.metrics.productGramsPerDollar).toBeNull(); // volume net: no grams per dollar
  });
  it("E10 derived-servings cross-check passes: 725 g, ppd 20.720, note recorded", () => {
    const r = computed(run({ basis: perServing(q(31, "g")), proteinG: 25, servings: 29, structuredUnit: q(2, "lb") }));
    expect(r.totalProteinG).toBe(725);
    expect(r.computation.notes).toContain("servings cross-checked (29 vs 29.26)");
    const m = computeMetrics(r, 3499);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(20.72);
  });
  it("E11 cross-check fails (S = 60) -> servings_count_conflict", () => {
    expect(unrankable(run({ basis: perServing(q(31, "g")), proteinG: 25, servings: 60, structuredUnit: q(2, "lb") }))).toEqual(["servings_count_conflict"]);
  });
  it("E12 per-package basis, C = 6: 180 g, ppd 10.033", () => {
    const r = computed(run({ basis: perPackage, proteinG: 30, pack: { structured: 6 } }));
    expect(r.totalProteinG).toBe(180);
    const m = computeMetrics(r, 1794);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(10.033);
  });
  it("E13 approximate 500 g: 105 g, ppd 11.053, unverified quantity_approximate", () => {
    const r = computed(run({ basis: per100g, proteinG: 21, cues: [cue("unit_net", 500, "g", { approximate: true })] }));
    expect(r.totalProteinG).toBeCloseTo(105, 10);
    expect(r.computation.quantityState).toBe("unverified");
    expect(r.unverifiedReasons).toEqual(["quantity_approximate"]);
    const m = computeMetrics(r, 950);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(11.053);
  });
  it("E14 range '400-500 g' -> net_quantity_ambiguous", () => {
    expect(unrankable(run({ basis: per100g, proteinG: 21, cues: [cue("unit_net", 400, "g", { isRange: true })] }))).toEqual(["net_quantity_ambiguous"]);
  });
  it("E15 numbers: per-100g 20, 1 kg, price 1000 -> 200 g, ppd 20.000", () => {
    const r = computed(run({ basis: per100g, proteinG: 20, structuredUnit: q(1, "kg") }));
    expect(r.totalProteinG).toBe(200);
    expect(ppdOf(r, 1000)).toBe(20);
  });
  it("E17 zero protein -> protein_zero; null -> protein_missing", () => {
    expect(unrankable(run({ basis: per100g, proteinG: 0, structuredUnit: q(1, "kg") }))).toEqual(["protein_zero"]);
    expect(unrankable(run({ basis: per100g, proteinG: null, structuredUnit: q(1, "kg") }))).toEqual(["protein_missing"]);
  });
  it("E18 per-100g protein 120 -> implausible_value", () => {
    expect(unrankable(run({ basis: per100g, proteinG: 120, structuredUnit: q(1, "kg") }))).toEqual(["implausible_value"]);
  });
  it("E19 negative nutrient amount is missing -> protein_missing (negative input never becomes positive)", () => {
    expect(unrankable(run({ basis: per100g, proteinG: -5, structuredUnit: q(1, "kg") }))).toEqual(["protein_missing"]);
  });
  it("E21 label extraction numbers: 25 g x 14 servings, ppd 17.509; mis-read 250 g per 40 g serving -> implausible_value", () => {
    const serving = q(40, "g");
    const r = computed(run({ basis: perServing(serving), proteinG: 25, servings: 14 }));
    expect(r.totalProteinG).toBe(350);
    const m = computeMetrics(r, 1999);
    expect(m.ok && displayMetrics(m.metrics).proteinPerDollar).toBe(17.509);
    expect(unrankable(run({ basis: perServing(serving), proteinG: 250, servings: 14 }))).toEqual(["implausible_value"]);
  });
});

describe("hand-checked doc arithmetic", () => {
  it("E2: 2 lb = 907.18474 g; 80 * 907.18474 / 100 = 725.747792; * 100 / 2999 = 24.19966", () => {
    expect(2 * 453.59237).toBeCloseTo(907.18474, 10);
    expect((80 * 907.18474) / 100).toBeCloseTo(725.747792, 9);
    expect((725.747792 * 100) / 2999).toBeCloseTo(24.19966, 5);
  });
  it("E3: 4 * 16 oz = 1814.36948 g; 33 * 18.1436948 = 598.7419284; ppd 14.98353", () => {
    expect(4 * 16 * (453.59237 / 16)).toBeCloseTo(1814.36948, 8);
    expect(33 * 18.1436948).toBeCloseTo(598.7419284, 8);
    expect((598.7419284 * 100) / 3996).toBeCloseTo(14.98353, 5);
  });
  it("E9: 11 fl oz = 325.3088251875 ml; x12 = 3903.70590225; protein 312.29647218; ppd 11.15742", () => {
    expect(11 * 29.5735295625).toBeCloseTo(325.3088251875, 9);
    expect(12 * 325.3088251875).toBeCloseTo(3903.70590225, 8);
    expect((8 * 3903.70590225) / 100).toBeCloseTo(312.29647218, 8);
    expect((312.29647218 * 100) / 2799).toBeCloseTo(11.15742, 4);
  });
  it("E10: 907.18474 / 31 = 29.264; tolerance max(1, 1.463)", () => {
    expect(907.18474 / 31).toBeCloseTo(29.264, 3);
    expect(Math.max(1, 0.05 * (907.18474 / 31))).toBeCloseTo(1.463, 3);
  });
});

describe("I1/I2/I5: no unsafe fallbacks", () => {
  it("mixed basis -> basis_mixed, unknown -> basis_unknown, no basis -> basis_unknown; formulas never run", () => {
    expect(unrankable(run({ basis: null, basisIssue: "mixed", proteinG: 20, structuredUnit: q(1, "kg") }))).toEqual(["basis_mixed"]);
    expect(unrankable(run({ basis: null, basisIssue: "unknown", proteinG: 20, structuredUnit: q(1, "kg") }))).toEqual(["basis_unknown"]);
    expect(unrankable(run({ basis: null, proteinG: 20, structuredUnit: q(1, "kg") }))).toEqual(["basis_unknown"]);
  });
  it("a stored basis together with a basisIssue is still rejected (issue wins)", () => {
    expect(unrankable(run({ basis: per100g, basisIssue: "mixed", proteinG: 20, structuredUnit: q(1, "kg") }))).toEqual(["basis_mixed"]);
  });
  it("basis problem and protein problem are both reported, in priority order", () => {
    expect(unrankable(run({ basis: null, basisIssue: "unknown", proteinG: null }))).toEqual(["basis_unknown", "protein_missing"]);
  });
  it("per-serving protein is never the package total without servings", () => {
    expect(unrankable(run({ basis: perServing(q(30, "g")), proteinG: 20 }))).toEqual(["servings_per_package_missing"]);
  });
  it("per-serving with serving only in pieces and no counts is unrankable", () => {
    expect(unrankable(run({ basis: perServing(null, 1), proteinG: 20, servings: null }))).toEqual(["servings_per_package_missing", "serving_size_missing"]);
  });
  it("per-package basis with ambiguous C does not default to 1", () => {
    const cues = [cue("piece_count", 12), cue("pack_count", 2)];
    expect(unrankable(run({ basis: perPackage, proteinG: 30, pack: { cues } }))).toEqual(["multipack_ambiguous"]);
  });
  it("per-100g with C ambiguous and no usable net reports the root cause first", () => {
    const cues = [cue("piece_count", 12), cue("pack_count", 2)];
    expect(unrankable(run({ basis: per100g, proteinG: 20, pack: { cues } }))).toEqual(["multipack_ambiguous", "net_quantity_missing"]);
  });
  it("piece-only quantity under per-100g -> unit_unsupported", () => {
    expect(unrankable(run({ basis: per100g, proteinG: 20, cues: [cue("unit_net", 12, "piece")] }))).toEqual(["unit_unsupported"]);
  });
  it("per-serving mass plausibility P > 1.05 * serving mass", () => {
    expect(unrankable(run({ basis: perServing(q(30, "g")), proteinG: 31.6, servings: 10 }))).toEqual(["implausible_value"]);
    expect(run({ basis: perServing(q(30, "g")), proteinG: 31.5, servings: 10 }).status).toBe("computed");
  });
  it("total cannot outweigh the product (P x S x C > 1.05 x net mass)", () => {
    // 25 g x 40 servings = 1000 g protein from a 500 g bag
    expect(unrankable(run({ basis: perServing(q(30, "g")), proteinG: 25, servings: 40, structuredUnit: q(500, "g") }))).toContain("servings_count_conflict");
    expect(unrankable(run({ basis: perPackage, proteinG: 90, pack: { structured: 3 }, structuredUnit: q(80, "g") }))).toEqual(["implausible_value"]);
  });
  it("NaN / Infinity protein is missing, never computed", () => {
    for (const p of [Number.NaN, Infinity, -Infinity]) expect(unrankable(run({ basis: per100g, proteinG: p, structuredUnit: q(1, "kg") }))).toEqual(["protein_missing"]);
  });
  it("huge net quantity overflowing to Infinity is not computed", () => {
    const r = run({ basis: per100g, proteinG: 20, structuredUnit: q(Number.MAX_VALUE, "kg") });
    expect(r.status).toBe("unrankable");
  });
  it("unverified net and pack count surface quantity reasons; M5 default does not", () => {
    const r = computed(run({ basis: per100g, proteinG: 20, pack: { cues: [cue("pack_count", 3)] }, cues: [cue("unit_net", 500, "g")] }));
    expect(r.computation).toMatchObject({ packCount: 3, packCountState: "unverified", quantityState: "unverified" });
    expect(r.unverifiedReasons).toEqual(["pack_count_inferred", "quantity_inferred"]);
  });
  it("Q2 item weight surfaces unit_scope_unconfirmed", () => {
    const packCount = resolvePackCount(noPack);
    const net = resolveNetQuantity({ packCount: 1, structuredUnit: null, structuredTotal: null, itemWeight: { quantity: q(1, "kg"), scope: "unit" }, cues: [] });
    const r = computed(computeTotalProtein({ basis: per100g, basisIssue: null, proteinG: 20, packCount, net, servingsPerPackage: null, pieceCount: null }));
    expect(r.unverifiedReasons).toEqual(["unit_scope_unconfirmed"]);
  });
});

describe("correction cycle 1: unresolved pack count is never defaulted to 1 (every basis)", () => {
  const ambiguousPack = { cues: [cue("pack_count", 2), cue("piece_count", 12)] };
  const missingPack = { ok: false, state: "missing", ambiguity: null, unrankable: ["multipack_ambiguous"], rule: "test" } as const;
  const bases: [string, NutrientBasis, Partial<Scenario>][] = [
    ["per_100g", per100g, { structuredUnit: q(2, "lb") }],
    ["per_100ml", per100ml, { structuredUnit: q(11, "fl_oz") }],
    ["per_serving", perServing(q(30, "g")), { servings: 10, structuredUnit: q(2, "lb") }],
    ["per_package", perPackage, {}],
  ];
  for (const [name, basis, extra] of bases) {
    it(`${name}: ambiguous pack count -> multipack_ambiguous even when net/servings resolve`, () => {
      const r = run({ basis, proteinG: 8, pack: ambiguousPack, ...extra });
      expect(r).toEqual({ status: "unrankable", reasons: ["multipack_ambiguous"] });
    });
    it(`${name}: unresolved (missing/invalid) pack count passed directly -> unrankable`, () => {
      const net = resolveNetQuantity({ packCount: 1, structuredUnit: extra.structuredUnit ?? null, structuredTotal: null, itemWeight: null, cues: [] });
      const r = computeTotalProtein({ basis, basisIssue: null, proteinG: 8, packCount: missingPack, net, servingsPerPackage: extra.servings ?? null, pieceCount: null });
      expect(r).toEqual({ status: "unrankable", reasons: ["multipack_ambiguous"] });
    });
  }
  it("exact failing input from QA: per_100g, 80 g, 2 lb, ambiguous pack", () => {
    const r = run({ basis: { kind: "per_100g" }, proteinG: 80, pack: ambiguousPack, structuredUnit: q(2, "lb") });
    expect(r.status).toBe("unrankable");
    expect(unrankable(r)).toEqual(["multipack_ambiguous"]);
  });
  it("positive control: unambiguous structured pack count computes", () => {
    expect(computed(run({ basis: per100g, proteinG: 80, pack: { structured: 2 }, structuredUnit: q(2, "lb") })).totalProteinG).toBeCloseTo(1451.495584, 5);
    expect(computed(run({ basis: perPackage, proteinG: 30, pack: { structured: 6 } })).totalProteinG).toBe(180);
  });
  it("Overseer decision: per_serving with explicit servings and AMBIGUOUS net (16 oz vs 20 oz) computes F3", () => {
    const amb = [cue("unit_net", 16, "oz"), cue("unit_net", 20, "oz")];
    const r = computed(run({ basis: perServing(q(30, "g")), proteinG: 20, servings: 10, cues: amb }));
    expect(r.formula).toBe("per_serving_x_servings");
    expect(r.totalProteinG).toBe(200);
  });
  it("Overseer decision: per_package with AMBIGUOUS net computes F4", () => {
    const amb = [cue("unit_net", 16, "oz"), cue("unit_net", 20, "oz")];
    const r = computed(run({ basis: perPackage, proteinG: 30, pack: { structured: 6 }, cues: amb }));
    expect(r.formula).toBe("per_package_x_units");
    expect(r.totalProteinG).toBe(180);
  });
  it("per_100g and per_100ml stay unrankable when their N_t is ambiguous (formula input)", () => {
    const amb = [cue("unit_net", 16, "oz"), cue("unit_net", 20, "oz")];
    expect(unrankable(run({ basis: per100g, proteinG: 20, cues: amb }))).toEqual(["net_quantity_ambiguous"]);
    expect(unrankable(run({ basis: per100ml, proteinG: 8, cues: [cue("unit_net", 11, "fl_oz"), cue("unit_net", 12, "fl_oz")] }))).toEqual(["net_quantity_ambiguous"]);
  });
  it("absent net stays fine for per_package and per_serving (not a formula input)", () => {
    expect(run({ basis: perPackage, proteinG: 30, pack: { structured: 6 } }).status).toBe("computed");
  });
  it("missing (absent) net under per_serving with explicit servings still computes", () => {
    expect(run({ basis: perServing(q(30, "g")), proteinG: 20, servings: 10 }).status).toBe("computed");
  });
});

describe("proteinPerDollar guards", () => {
  it("computes with integer minor units", () => {
    expect(proteinPerDollar(240, 2400)).toEqual({ ok: true, value: 10 });
    expect(proteinPerDollar(100, 1000, 2)).toEqual({ ok: true, value: 10 });
    expect(proteinPerDollar(10, 1, 0)).toEqual({ ok: true, value: 10 }); // JPY-like exponent 0
  });
  it("refuses missing / zero / negative / fractional / unsafe prices", () => {
    expect(proteinPerDollar(100, null)).toEqual({ ok: false, reason: "price_missing" });
    for (const p of [0, -1, 12.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 2]) expect(proteinPerDollar(100, p)).toEqual({ ok: false, reason: "price_invalid" });
  });
  it("refuses missing / zero / negative / non-finite protein", () => {
    expect(proteinPerDollar(null, 1000)).toEqual({ ok: false, reason: "protein_missing" });
    expect(proteinPerDollar(Number.NaN, 1000)).toEqual({ ok: false, reason: "protein_missing" });
    expect(proteinPerDollar(-5, 1000)).toEqual({ ok: false, reason: "protein_missing" });
    expect(proteinPerDollar(0, 1000)).toEqual({ ok: false, reason: "protein_zero" });
  });
  it("ceiling: > 100 g per dollar is implausible, exactly 100 is allowed", () => {
    expect(proteinPerDollar(100, 100)).toEqual({ ok: true, value: 100 });
    expect(proteinPerDollar(101, 100)).toEqual({ ok: false, reason: "implausible_value" });
    expect(proteinPerDollar(1e308, 1)).toEqual({ ok: false, reason: "implausible_value" });
  });
  it("bad exponent is price_invalid", () => {
    expect(proteinPerDollar(10, 100, -1)).toEqual({ ok: false, reason: "price_invalid" });
    expect(proteinPerDollar(10, 100, 2.5)).toEqual({ ok: false, reason: "price_invalid" });
  });
  it("computeMetrics refuses an unrankable result: no ppd without package-level information", () => {
    const r = run({ basis: perServing(q(30, "g")), proteinG: 20 });
    expect(computeMetrics(r, 1000)).toEqual({ ok: false, reasons: ["servings_per_package_missing"] });
  });
  it("metrics per section 8 (E2 grams per dollar, cost per gram)", () => {
    const r = computed(run({ basis: per100g, proteinG: 80, structuredUnit: q(2, "lb") }));
    const m = computeMetrics(r, 2999);
    expect(m.ok).toBe(true);
    if (m.ok) {
      expect(m.metrics.costPerGramProteinMinor).toBeCloseTo(2999 / 725.747792, 8);
      expect(m.metrics.productGramsPerDollar).toBeCloseTo((907.18474 * 100) / 2999, 8);
      expect(displayMetrics(m.metrics).costPerGramProteinMinor).toBe(4.13);
    }
  });
  it("pricePerPackMinor is round half up in integers", () => {
    expect(pricePerPackMinor(1000, 3)).toBe(333);
    expect(pricePerPackMinor(1001, 2)).toBe(501);
    expect(pricePerPackMinor(1000, 0)).toBeNull();
    expect(pricePerPackMinor(-1, 2)).toBeNull();
  });
});

describe("OFF one-basis selection (section 5.2; ported from test_nutrition.py)", () => {
  const solid = { productState: "solid", servingQuantity: 40, servingSizeText: "1 scoop (40 g)" } as const;
  it("E16: proteins_serving 20, proteins_100g 50, carbohydrates_100g 10 -> per_100g, protein 50, carbs 10", () => {
    const r = selectOffNutrition({ proteins_serving: 20, proteins_100g: 50, carbohydrates_100g: 10 }, solid);
    expect(r.basis).toEqual({ kind: "per_100g" });
    expect(r.amounts).toMatchObject({ proteinG: 50, carbsG: 10 });
  });
  it("INTENTIONAL CHANGE vs test_off_nutrition_prefers_serving_over_100g: 100g keys win, no serving/100g mixing, bare key not borrowed", () => {
    const r = selectOffNutrition({ proteins_serving: "20", proteins_100g: 60, carbohydrates_100g: 10, sodium_100g: 0.5, "energy-kcal": 380 }, solid);
    expect(r.basis).toEqual({ kind: "per_100g" });
    expect(r.amounts.proteinG).toBe(60); // prototype: 20.0
    expect(r.amounts.carbsG).toBe(10);
    expect(r.amounts.sodiumMg).toBe(500); // g -> mg preserved
    expect(r.amounts.caloriesKcal).toBeNull(); // prototype: 380 from the bare key
    expect(r.amounts.fatG).toBeNull();
    expect(r.amounts.fiberG).toBeNull();
  });
  it("liquid product -> per_100ml; unknown product state -> basis unknown (amounts kept)", () => {
    expect(selectOffNutrition({ proteins_100g: 3.4 }, { ...solid, productState: "liquid" }).basis).toEqual({ kind: "per_100ml" });
    const u = selectOffNutrition({ proteins_100g: 3.4 }, { ...solid, productState: "unknown" });
    expect(u).toMatchObject({ basis: null, basisIssue: "unknown", amounts: { proteinG: 3.4 } });
  });
  it("per-serving only: needs a positive serving_quantity; all values from *_serving keys", () => {
    const r = selectOffNutrition({ proteins_serving: 20, carbohydrates_serving: 5, carbohydrates_100g: 99 }, solid);
    expect(r.basis).toEqual({ kind: "per_serving", serving: { quantity: { value: 40, unit: "g" }, householdText: "1 scoop (40 g)", piecesPerServing: null } });
    expect(r.amounts).toMatchObject({ proteinG: 20, carbsG: 5 });
    const ml = selectOffNutrition({ proteins_serving: 8 }, { productState: "liquid", servingQuantity: "250", servingSizeText: "250 ml" });
    expect(ml.basis).toMatchObject({ kind: "per_serving", serving: { quantity: { value: 250, unit: "ml" } } });
  });
  it("per-serving without a usable serving_quantity -> unknown", () => {
    for (const servingQuantity of [null, 0, -3, "n/a", Number.NaN]) {
      expect(selectOffNutrition({ proteins_serving: 20 }, { ...solid, servingQuantity })).toMatchObject({ basis: null, basisIssue: "unknown" });
    }
  });
  it("bare proteins key has no stated basis -> unknown", () => {
    expect(selectOffNutrition({ proteins: 20 }, solid)).toMatchObject({ basis: null, basisIssue: "unknown", amounts: { proteinG: 20 } });
  });
  it("missing and malformed -> all null (test_off_nutrition_missing_and_malformed)", () => {
    for (const n of [{}, "x", null, undefined, [1, 2]]) {
      const r = selectOffNutrition(n, solid);
      expect(Object.values(r.amounts).every((v) => v === null)).toBe(true);
      expect(r.basisIssue).toBe("unknown");
    }
  });
  it("malformed serving value falls through to 100g (proteins_serving 'n/a', proteins_100g 7 -> 7)", () => {
    expect(selectOffNutrition({ proteins_serving: "n/a", proteins_100g: 7 }, solid).amounts.proteinG).toBe(7);
  });
  it("negative nutrient values are missing, not positive", () => {
    const r = selectOffNutrition({ proteins_100g: 10, fat_100g: -3 }, solid);
    expect(r.amounts.fatG).toBeNull();
  });
  it("sodium g -> mg has no float noise", () => {
    expect(selectOffNutrition({ proteins_100g: 1, sodium_100g: 0.0123 }, solid).amounts.sodiumMg).toBe(12.3);
  });
});
