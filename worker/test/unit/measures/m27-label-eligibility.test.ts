// M27: label-first eligibility gate in front of the existing metric engine (test-only wrapper; the gate module is a local seam
// that no route/handler/queue imports). Synthetic data only.
import { describe, expect, it } from "vitest";
import { evaluate, parseMetricSpec, rank } from "../../../src/domain/metric-engine";
import type { EngineItem, EngineMetricSpec, EngineOutcome } from "../../../src/domain/metric-engine";
import { labelGate, labelOnlyItem, parseEligibility, specUsesPackageQuantity, specUsesPrice } from "../../../src/domain/label-eligibility";
import type { LabelGateCode } from "../../../src/domain/label-eligibility";
import { normalizeDatum, NUTRIENT_REGISTRY } from "../../../src/domain/measures-index";
import type { MeasurementBasis, NutrientDatum, NutrientId } from "../../../src/domain/measures-index";
import { dat, pack, price, P100, T } from "./helpers";

const nut = (id: string) => ({ op: "nutrient", id });
const spec = (o: Record<string, unknown>): EngineMetricSpec => {
  const r = parseMetricSpec({ id: "m", label: "M", direction: "higher_is_better", ...o });
  if (!r.ok) throw new Error(`spec rejected: ${r.reason}`);
  return r.spec;
};
const labelDat = (n: NutrientId, value: number, basis: MeasurementBasis = P100): NutrientDatum => {
  const d = normalizeDatum({ name: n, nutrient: n, value, unit: NUTRIENT_REGISTRY[n].canonicalUnit, basis, source: "label_extraction", observedAt: T, verification: "unverified" });
  if (d === null) throw new Error("datum");
  return d;
};
const item = (id: string, data: NutrientDatum[]): EngineItem => ({ id, data, packaging: pack({ netMassG: 500 }), price: price() });

type GatedOutcome =
  | { readonly id: string; readonly status: "ranked"; readonly outcome: EngineOutcome }
  | { readonly id: string; readonly status: "unrankable"; readonly code: LabelGateCode | EngineOutcome["status"]; readonly detail: string };

/** Test-only wrapper: the label gate, then the UNCHANGED metric engine on the label-only view of each admitted item. */
function gatedEvaluate(s: EngineMetricSpec, entries: readonly { readonly item: EngineItem; readonly eligibility: unknown }[]): GatedOutcome[] {
  const admitted = entries.filter((e) => labelGate(e.eligibility, s).allowed).map((e) => labelOnlyItem(e.item));
  const ranked = rank(s, admitted);
  return entries.map((e): GatedOutcome => {
    const g = labelGate(e.eligibility, s);
    if (!g.allowed) return { id: e.item.id, status: "unrankable", code: g.code, detail: g.detail };
    const o = evaluate(s, labelOnlyItem(e.item));
    if (o.status !== "computable") return { id: e.item.id, status: "unrankable", code: o.status, detail: JSON.stringify(o) };
    expect(ranked.ranked.some((r) => r.id === e.item.id)).toBe(true);
    return { id: e.item.id, status: "ranked", outcome: o };
  });
}

const USABLE = { state: "label_usable", reasons: [] };
const MG_PER_NA = spec({ numerator: nut("magnesium"), denominator: nut("sodium"), basisPolicy: "same_basis" });
const MG_PER_NA_PKG = spec({ numerator: nut("magnesium"), denominator: nut("sodium") }); // per_package_total policy

describe("M27 label eligibility gate", () => {
  it("a USDA-only product (no usable label) is unrankable even though its USDA nutrients would compute", () => {
    const usda = item("usda", [dat("magnesium", 120, P100), dat("sodium", 40, P100)]);
    expect(evaluate(MG_PER_NA, usda).status).toBe("computable"); // the bypass the gate must block
    for (const elig of [{ state: "no_label", reasons: ["no_label_evidence"] }, null, undefined]) {
      const [o] = gatedEvaluate(MG_PER_NA, [{ item: usda, eligibility: elig }]);
      expect(o).toMatchObject({ status: "unrankable", code: "no_nutrition_match" });
    }
  });

  it("an eligible item cannot be ranked on USDA/OFF values: only label-extracted data reaches the engine", () => {
    const mixed = item("mixed", [dat("magnesium", 120, P100), labelDat("sodium", 40)]);
    const [o] = gatedEvaluate(MG_PER_NA, [{ item: mixed, eligibility: USABLE }]);
    expect(o).toMatchObject({ status: "unrankable", code: "insufficient_data" });
    expect(labelOnlyItem(mixed).data.every((d) => d.source === "label_extraction")).toBe(true);
  });

  it.each<[unknown, string]>([
    [{ state: "label_unusable", reasons: ["multiple_panels_unsupported", "panel_ambiguity"] }, "label_unusable:multiple_panels_unsupported,panel_ambiguity"],
    [{ state: "label_unusable", reasons: ["no_supported_quantity"] }, "label_unusable:no_supported_quantity"],
    [{ state: "extraction_unavailable", reasons: ["paddle_unavailable"] }, "extraction_unavailable:paddle_unavailable"],
  ])("state %j is unrankable with an explicit reason", (elig, detail) => {
    expect(labelGate(elig, MG_PER_NA)).toEqual({ allowed: false, code: "no_nutrition_match", detail });
  });

  it.each<[string, unknown]>([
    ["unknown state", { state: "verified", reasons: [] }],
    ["missing reasons", { state: "label_usable" }],
    ["reasons not an array", { state: "label_usable", reasons: "x" }],
    ["non-string reason", { state: "label_usable", reasons: [1] }],
    ["array input", ["label_usable"]],
    ["string input", "label_usable"],
  ])("%s fails closed without throwing", (_l, elig) => {
    expect(() => labelGate(elig, MG_PER_NA)).not.toThrow();
    expect(labelGate(elig, MG_PER_NA)).toEqual({ allowed: false, code: "no_nutrition_match", detail: "label_eligibility_missing_or_invalid" });
    expect(parseEligibility(elig)).toBeNull();
  });

  it("label-usable but no magnesium operand -> not ranked for a magnesium metric; the other item ranks", () => {
    const noMg = item("no-mg", [labelDat("sodium", 40), labelDat("protein", 20)]);
    const withMg = item("mg", [labelDat("magnesium", 100), labelDat("sodium", 50)]);
    const out = gatedEvaluate(MG_PER_NA, [{ item: noMg, eligibility: USABLE }, { item: withMg, eligibility: USABLE }]);
    expect(out[0]).toMatchObject({ id: "no-mg", status: "unrankable", code: "insufficient_data" });
    expect(out[0]?.status === "unrankable" && out[0].detail).toContain("magnesium");
    expect(out[1]).toMatchObject({ id: "mg", status: "ranked" });
  });

  it("price operands are blocked for label-derived and non-label data without a verified offer linkage", () => {
    const perDollar = spec({ numerator: nut("protein"), denominator: { op: "price" } });
    const dollarPer = spec({ numerator: { op: "price" }, denominator: nut("protein"), direction: "lower_is_better" });
    expect(specUsesPrice(perDollar) && specUsesPrice(dollarPer)).toBe(true);
    for (const s of [perDollar, dollarPer]) {
      const [o] = gatedEvaluate(s, [{ item: item("lbl", [labelDat("protein", 20)]), eligibility: USABLE }]);
      expect(o).toMatchObject({ status: "unrankable", code: "unverifiable", detail: "no_verified_offer_linkage" });
    }
    // even with the option, the label-only view carries no price: the engine itself cannot compute it
    expect(labelGate(USABLE, perDollar, { verifiedOfferLinkage: true })).toEqual({ allowed: true });
    expect(evaluate(perDollar, labelOnlyItem(item("lbl", [labelDat("protein", 20)]))).status).not.toBe("computable");
    expect(specUsesPrice(spec({ numerator: nut("protein"), denominator: { op: "scale", factor: 2, expr: { op: "price" } } }))).toBe(true);
    expect(specUsesPrice(MG_PER_NA)).toBe(false);
  });

  it("package quantities and per-container totals are blocked for OCR data", () => {
    const perNetMass = spec({ numerator: nut("protein"), denominator: { op: "net_mass" } });
    expect(specUsesPackageQuantity(perNetMass)).toBe(true);
    expect(labelGate(USABLE, perNetMass)).toMatchObject({ allowed: false, code: "package_quantity_unverified" });
    const ps: MeasurementBasis = { kind: "per_serving", servingG: 30, servingMl: null, servingsPerPackage: 20 };
    const it_ = item("ps", [labelDat("magnesium", 100, ps), labelDat("sodium", 50, ps), labelDat("protein", 5, { kind: "per_package" })]);
    const v = labelOnlyItem(it_);
    expect(v.data.every((d) => d.basis.kind !== "per_package")).toBe(true);
    expect(v.data.every((d) => d.basis.kind !== "per_serving" || d.basis.servingsPerPackage === null)).toBe(true);
    expect(v.packaging).toMatchObject({ netMassG: null, netVolumeMl: null, packCount: null, packCountVerified: false });
    expect(v.price).toBeNull();
    // a per_package_total metric needs package totals: never computable from the label-only view
    const pk = evaluate(MG_PER_NA_PKG, v);
    expect(pk.status === "computable" && pk.basis === "per_package_total").toBe(false);
  });

  it("the gate never upgrades verification: a ranked label item keeps its unverified operands", () => {
    const [o] = gatedEvaluate(MG_PER_NA, [{ item: item("x", [labelDat("magnesium", 100), labelDat("sodium", 50)]), eligibility: USABLE }]);
    expect(o, JSON.stringify(o)).toMatchObject({ status: "ranked" });
    if (o?.status === "ranked" && o.outcome.status === "computable") expect(o.outcome.verification).not.toBe("verified");
  });
});
