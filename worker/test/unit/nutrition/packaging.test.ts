import { describe, expect, it } from "vitest";
import type { Quantity } from "@valuescope/contracts";
import type { QuantityCue } from "../../../src/internal/records";
import { reasonForWhy, resolveNetQuantity, resolvePackCount, resolveServings } from "../../../src/domain/packaging";
import type { PackCountInput } from "../../../src/domain/packaging";

const cue = (kind: QuantityCue["kind"], value: number, unit: QuantityCue["unit"] = null, extra: Partial<QuantityCue> = {}): QuantityCue => ({
  kind, value, unit, text: `${value}${unit ?? ""}`, approximate: false, isRange: false, ...extra,
});
const q = (value: number, unit: Quantity["unit"]): Quantity => ({ value, unit });
const pack = (o: Partial<PackCountInput> = {}): PackCountInput => ({ structured: null, cues: [], multiplyForm: null, cueWordWithoutNumber: false, ...o });

describe("pack count M1-M6", () => {
  it("M1 structured is verified and wins", () => {
    const r = resolvePackCount(pack({ structured: 2, cues: [cue("pack_count", 3), cue("piece_count", 12)] }));
    expect(r).toMatchObject({ ok: true, state: "verified", value: 2, rule: "M1" });
  });
  it("invalid structured value is ignored (0, 1.5, NaN)", () => {
    for (const structured of [0, 1.5, Number.NaN, -2]) expect(resolvePackCount(pack({ structured })).ok && resolvePackCount(pack({ structured })).rule).toBe("M5");
  });
  it("M2 single pack cue -> unverified pack_count_inferred", () => {
    expect(resolvePackCount(pack({ cues: [cue("pack_count", 4), cue("pack_count", 4)] }))).toMatchObject({
      ok: true, state: "unverified", value: 4, why: "text_parse", reason: "pack_count_inferred", rule: "M2",
    });
  });
  it("M2 tolerates a piece_count equal to the pack value", () => {
    expect(resolvePackCount(pack({ cues: [cue("pack_count", 12), cue("piece_count", 12)] }))).toMatchObject({ ok: true, rule: "M2" });
  });
  it("M3 pack_count vs different piece_count (E7 '12 Count (Pack of 2)') -> multipack_ambiguous", () => {
    expect(resolvePackCount(pack({ cues: [cue("piece_count", 12), cue("pack_count", 2)] }))).toEqual({
      ok: false, state: "ambiguous", ambiguity: "multiple_cues", unrankable: ["multipack_ambiguous"], rule: "M3",
    });
  });
  it("M3 two different pack cues", () => {
    expect(resolvePackCount(pack({ cues: [cue("pack_count", 2), cue("pack_count", 6)] }))).toMatchObject({ ok: false, unrankable: ["multipack_ambiguous"] });
  });
  it("M4 N x qty: unverified unless structured net agrees", () => {
    expect(resolvePackCount(pack({ cues: [cue("pack_count", 6)], multiplyForm: { structuredNetAgrees: false } }))).toMatchObject({ state: "unverified", value: 6, rule: "M4" });
    expect(resolvePackCount(pack({ cues: [cue("pack_count", 6)], multiplyForm: { structuredNetAgrees: true } }))).toMatchObject({ state: "verified", value: 6, rule: "M4" });
  });
  it("M5 default C = 1, unverified/assumed_default with NO public reason (single-unit exemption)", () => {
    expect(resolvePackCount(pack())).toMatchObject({ ok: true, state: "unverified", value: 1, why: "assumed_default", reason: null, rule: "M5" });
    expect(resolvePackCount(pack({ cues: [cue("piece_count", 12)] }))).toMatchObject({ value: 1, rule: "M5" });
  });
  it("M6 cue word without a number -> multipack_ambiguous", () => {
    expect(resolvePackCount(pack({ cueWordWithoutNumber: true }))).toMatchObject({ ok: false, unrankable: ["multipack_ambiguous"], rule: "M6" });
  });
  it("fractional / zero pack cues do not count as numbers", () => {
    expect(resolvePackCount(pack({ cues: [cue("pack_count", 0)] }))).toMatchObject({ rule: "M5" });
  });
});

const net = (o: Partial<Parameters<typeof resolveNetQuantity>[0]> = {}): ReturnType<typeof resolveNetQuantity> =>
  resolveNetQuantity({ packCount: 1, structuredUnit: null, structuredTotal: null, itemWeight: null, cues: [], ...o });

describe("net quantity Q1-Q9", () => {
  it("Q1 structured unit: verified, total = unit * C", () => {
    const r = net({ packCount: 4, structuredUnit: q(16, "oz") });
    expect(r).toMatchObject({ ok: true, state: "verified", rule: "Q1", value: { unit: q(16, "oz"), total: q(64, "oz") } });
  });
  it("Q1 structured total: unit = total / C", () => {
    const r = net({ packCount: 4, structuredTotal: q(64, "oz") });
    expect(r).toMatchObject({ ok: true, state: "verified", value: { unit: q(16, "oz"), total: q(64, "oz") } });
  });
  it("Q1 both given and consistent within 2 percent keep the stated total", () => {
    const r = net({ packCount: 4, structuredUnit: q(1, "lb"), structuredTotal: q(1800, "g") });
    expect(r).toMatchObject({ ok: true, state: "verified", value: { total: q(1800, "g") } }); // 4 lb = 1814.4 g, 0.8 percent
  });
  it("N_t rule: stated total and N_u*C differ by more than 2 percent -> ambiguous", () => {
    expect(net({ packCount: 4, structuredUnit: q(1, "lb"), structuredTotal: q(1700, "g") })).toMatchObject({ ok: false, state: "ambiguous", unrankable: ["net_quantity_ambiguous"] });
  });
  it("Q1 unit and total of different kinds -> ambiguous", () => {
    expect(net({ packCount: 2, structuredUnit: q(1, "kg"), structuredTotal: q(2, "l") })).toMatchObject({ ok: false, state: "ambiguous" });
  });
  it("Q2 item weight is never verified (unit_scope_unconfirmed)", () => {
    expect(net({ itemWeight: { quantity: q(2, "lb"), scope: "unit" } })).toMatchObject({
      ok: true, state: "unverified", why: "unconfirmed_unit_scope", reason: "unit_scope_unconfirmed", rule: "Q2",
    });
  });
  it("Q1 beats Q2 and cues", () => {
    expect(net({ structuredUnit: q(500, "g"), itemWeight: { quantity: q(2, "lb"), scope: "unit" }, cues: [cue("unit_net", 20, "oz")] })).toMatchObject({ rule: "Q1", state: "verified" });
  });
  it("Q3 one title cue -> unverified text_parse", () => {
    expect(net({ cues: [cue("unit_net", 16, "oz")] })).toMatchObject({ ok: true, state: "unverified", why: "text_parse", reason: "quantity_inferred", rule: "Q3" });
  });
  it("Q3 repeated identical cue is one cue", () => {
    expect(net({ cues: [cue("unit_net", 16, "oz"), cue("unit_net", 16, "oz")] })).toMatchObject({ ok: true, rule: "Q3" });
  });
  it("Q4 two different cues not explained by C -> net_quantity_ambiguous", () => {
    expect(net({ cues: [cue("unit_net", 16, "oz"), cue("unit_net", 20, "oz")] })).toMatchObject({ ok: false, ambiguity: "multiple_cues", unrankable: ["net_quantity_ambiguous"], rule: "Q4" });
    expect(net({ packCount: 4, cues: [cue("unit_net", 16, "oz"), cue("unit_net", 20, "oz")] })).toMatchObject({ ok: false, rule: "Q4" });
    expect(net({ cues: [cue("unit_net", 16, "oz"), cue("unit_net", 64, "oz")] })).toMatchObject({ ok: false, rule: "Q4" }); // C = 1 explains nothing
  });
  it("Q5-style: two cues explained by C are consistent (16 oz and 64 oz, C = 4)", () => {
    expect(net({ packCount: 4, cues: [cue("unit_net", 64, "oz"), cue("unit_net", 16, "oz")] })).toMatchObject({
      ok: true, state: "unverified", value: { unit: q(16, "oz"), total: q(64, "oz") },
    });
  });
  it("total_net cue is the total; must agree with unit_net * C", () => {
    expect(net({ packCount: 6, cues: [cue("total_net", 72, "oz")] })).toMatchObject({ ok: true, value: { unit: q(12, "oz"), total: q(72, "oz") } });
    expect(net({ packCount: 6, cues: [cue("unit_net", 12, "oz"), cue("total_net", 50, "oz")] })).toMatchObject({ ok: false, ambiguity: "conflicting_sources" });
  });
  it("Q6 range cue (E14 '400-500 g') -> net_quantity_ambiguous, never averaged", () => {
    expect(net({ cues: [cue("unit_net", 400, "g", { isRange: true })] })).toEqual({
      ok: false, state: "ambiguous", ambiguity: "range", unrankable: ["net_quantity_ambiguous"], rule: "Q6",
    });
  });
  it("Q7 approximate cue -> unverified quantity_approximate", () => {
    expect(net({ cues: [cue("unit_net", 500, "g", { approximate: true })] })).toMatchObject({
      ok: true, state: "unverified", why: "approximate", reason: "quantity_approximate", rule: "Q7", value: { total: q(500, "g") },
    });
  });
  it("Q8 only a piece quantity or an unrecognised unit -> unit_unsupported", () => {
    expect(net({ cues: [cue("unit_net", 12, "piece")] })).toMatchObject({ ok: false, unrankable: ["unit_unsupported"], rule: "Q8" });
    expect(net({ cues: [cue("unit_net", 12, null)] })).toMatchObject({ ok: false, unrankable: ["unit_unsupported"] });
  });
  it("Q9 nothing -> net_quantity_missing (E6)", () => {
    expect(net()).toEqual({ ok: false, state: "missing", ambiguity: null, unrankable: ["net_quantity_missing"], rule: "Q9" });
    expect(net({ cues: [cue("pack_count", 3)] })).toMatchObject({ ok: false, unrankable: ["net_quantity_missing"] });
  });
  it("invalid cue values (0, NaN, negative) are ignored", () => {
    for (const value of [0, Number.NaN, -3]) expect(net({ cues: [cue("unit_net", value, "g")] })).toMatchObject({ ok: false, rule: "Q9" });
  });
  it("invalid pack count is refused", () => {
    expect(net({ packCount: 0, structuredUnit: q(1, "kg") })).toMatchObject({ ok: false, unrankable: ["multipack_ambiguous"] });
    expect(net({ packCount: 1.5, structuredUnit: q(1, "kg") }).ok).toBe(false);
  });
});

describe("servings S1-S4", () => {
  const v = <T,>(value: T) => ({ value, level: "verified" as const });
  const serving31g = { quantity: q(31, "g"), householdText: null, piecesPerServing: null };
  it("S1 explicit (verified)", () => {
    expect(resolveServings({ explicit: 12, serving: null, netUnit: null, pieceCount: null })).toMatchObject({ ok: true, state: "verified", value: 12, rule: "S1" });
  });
  it("S1 + S2 cross-check passes (E10): 29 vs 29.26", () => {
    const r = resolveServings({ explicit: 29, serving: serving31g, netUnit: v(q(2, "lb")), pieceCount: null });
    expect(r).toMatchObject({ ok: true, value: 29, rule: "S1", notes: ["servings cross-checked (29 vs 29.26)"] });
  });
  it("S1 + S2 cross-check fails (E11): 60 vs 29.26 -> servings_count_conflict", () => {
    expect(resolveServings({ explicit: 60, serving: serving31g, netUnit: v(q(2, "lb")), pieceCount: null })).toEqual({
      ok: false, state: "ambiguous", ambiguity: "conflicting_sources", unrankable: ["servings_count_conflict"], rule: "S1",
    });
  });
  it("cross-check tolerance is max(1, 5 percent): 1.0 absolute on small S", () => {
    // derived 4.0 (4 kg... use 120 g / 30 g); explicit 5 differs by 1 -> passes, 5.1 fails
    const s = { quantity: q(30, "g"), householdText: null, piecesPerServing: null };
    expect(resolveServings({ explicit: 5, serving: s, netUnit: v(q(120, "g")), pieceCount: null }).ok).toBe(true);
    expect(resolveServings({ explicit: 5.1, serving: s, netUnit: v(q(120, "g")), pieceCount: null }).ok).toBe(false);
  });
  it("S2 derived from mass or volume; state = weakest of N_u and s", () => {
    const r = resolveServings({ explicit: null, serving: serving31g, netUnit: v(q(2, "lb")), pieceCount: null });
    expect(r).toMatchObject({ ok: true, state: "verified", rule: "S2" });
    expect(r.ok && r.value).toBeCloseTo(29.264, 3);
    const u = resolveServings({ explicit: null, serving: serving31g, netUnit: { value: q(2, "lb"), level: "unverified", why: "text_parse" }, pieceCount: null });
    expect(u).toMatchObject({ ok: true, state: "unverified", why: "text_parse", reason: "quantity_inferred" });
    const vol = resolveServings({ explicit: null, serving: { quantity: q(250, "ml"), householdText: null, piecesPerServing: null }, netUnit: v(q(1, "l")), pieceCount: null });
    expect(vol.ok && vol.value).toBe(4);
  });
  it("S2 never mixes mass and volume", () => {
    const r = resolveServings({ explicit: null, serving: { quantity: q(250, "ml"), householdText: null, piecesPerServing: null }, netUnit: v(q(1, "kg")), pieceCount: null });
    expect(r).toMatchObject({ ok: false, unrankable: ["servings_per_package_missing"] });
  });
  it("S3 piece path: S = m / p; title cue m is unverified servings_inferred (E1b)", () => {
    const serving = { quantity: null, householdText: "1 bar", piecesPerServing: 1 };
    expect(resolveServings({ explicit: null, serving, netUnit: null, pieceCount: v(12) })).toMatchObject({ ok: true, value: 12, state: "verified", rule: "S3" });
    expect(resolveServings({ explicit: null, serving, netUnit: null, pieceCount: { value: 12, level: "unverified", why: "text_parse" } })).toMatchObject({
      ok: true, value: 12, state: "unverified", reason: "servings_inferred",
    });
    expect(resolveServings({ explicit: null, serving: { ...serving, piecesPerServing: 2 }, netUnit: null, pieceCount: v(12) })).toMatchObject({ value: 6 });
  });
  it("S4 nothing -> servings_per_package_missing (+ serving_size_missing when s absent)", () => {
    const serving = { quantity: null, householdText: "1 bar", piecesPerServing: 1 };
    expect(resolveServings({ explicit: null, serving, netUnit: null, pieceCount: null })).toMatchObject({ ok: false, unrankable: ["servings_per_package_missing", "serving_size_missing"], rule: "S4" });
    expect(resolveServings({ explicit: null, serving: serving31g, netUnit: null, pieceCount: null })).toMatchObject({ ok: false, unrankable: ["servings_per_package_missing"] });
  });
  it("invalid explicit (0, NaN, negative) is not used", () => {
    for (const explicit of [0, Number.NaN, -3]) expect(resolveServings({ explicit, serving: null, netUnit: null, pieceCount: null }).ok).toBe(false);
  });
});

describe("reasonForWhy", () => {
  it("maps each why", () => {
    expect(reasonForWhy("text_parse")).toBe("quantity_inferred");
    expect(reasonForWhy("approximate")).toBe("quantity_approximate");
    expect(reasonForWhy("unconfirmed_unit_scope")).toBe("unit_scope_unconfirmed");
    expect(reasonForWhy("extracted_from_image")).toBe("label_extracted");
  });
});
