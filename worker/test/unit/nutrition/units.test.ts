import { describe, expect, it } from "vitest";
import { MASS_UNITS, UNITS, VOLUME_UNITS } from "@valuescope/contracts";
import type { Unit } from "@valuescope/contracts";
import { UNIT_TABLE, convertQuantity, gramsOf, isMassUnit, isVolumeUnit, millilitresOf, parseUnit, toBase } from "../../../src/domain/units";

describe("unit table (section 3, exact factors)", () => {
  it("covers every contract Unit with the right kind", () => {
    for (const u of UNITS) expect(UNIT_TABLE[u]).toBeDefined();
    for (const u of MASS_UNITS) expect(UNIT_TABLE[u].kind).toBe("mass");
    for (const u of VOLUME_UNITS) expect(UNIT_TABLE[u].kind).toBe("volume");
    expect(UNIT_TABLE.piece.kind).toBe("count");
    expect(isMassUnit("lb")).toBe(true);
    expect(isVolumeUnit("lb")).toBe(false);
  });
  it("factors equal the documented definitions", () => {
    expect(UNIT_TABLE.oz.factor).toBeCloseTo(453.59237 / 16, 12);
    expect(UNIT_TABLE.lb.factor).toBe(453.59237);
    expect(UNIT_TABLE.fl_oz.factor).toBeCloseTo(3785.411784 / 128, 10);
    expect(UNIT_TABLE.cup.factor).toBeCloseTo(3785.411784 / 16, 10);
    expect(UNIT_TABLE.tbsp.factor).toBeCloseTo(UNIT_TABLE.fl_oz.factor / 2, 10);
    expect(UNIT_TABLE.tsp.factor).toBeCloseTo(UNIT_TABLE.tbsp.factor / 3, 10);
    expect(UNIT_TABLE.pt.factor).toBeCloseTo(3785.411784 / 8, 9);
    expect(UNIT_TABLE.qt.factor).toBeCloseTo(3785.411784 / 4, 9);
    expect(UNIT_TABLE.gal.factor).toBe(3785.411784);
    expect(UNIT_TABLE.mg.factor).toBe(0.001);
    expect(UNIT_TABLE.kg.factor).toBe(1000);
    expect(UNIT_TABLE.l.factor).toBe(1000);
  });
});

describe("toBase / conversions", () => {
  it("mass, volume, count", () => {
    expect(toBase({ value: 2, unit: "lb" })).toEqual({ kind: "mass", g: 907.18474 });
    expect(toBase({ value: 11, unit: "fl_oz" })).toEqual({ kind: "volume", ml: 11 * 29.5735295625 });
    expect(toBase({ value: 3, unit: "piece" })).toEqual({ kind: "count", n: 3 });
    expect(gramsOf({ value: 1, unit: "kg" })).toBe(1000);
    expect(gramsOf({ value: 1, unit: "l" })).toBeNull();
    expect(millilitresOf({ value: 1, unit: "l" })).toBe(1000);
    expect(millilitresOf({ value: 1, unit: "g" })).toBeNull();
  });
  it("invalid quantities (zero, negative, NaN, Infinity, overflow) give null", () => {
    for (const value of [0, -1, Number.NaN, Infinity, -Infinity]) expect(toBase({ value, unit: "g" })).toBeNull();
    expect(toBase({ value: Number.MAX_VALUE, unit: "kg" })).toBeNull();
  });
  it("converts within a kind", () => {
    const r = convertQuantity({ value: 16, unit: "oz" }, "lb");
    expect(r.ok && r.quantity.value).toBeCloseTo(1, 12);
    const g = convertQuantity({ value: 1, unit: "gal" }, "qt");
    expect(g.ok && g.quantity.value).toBeCloseTo(4, 12);
    const c = convertQuantity({ value: 8, unit: "fl_oz" }, "cup");
    expect(c.ok && c.quantity.value).toBeCloseTo(1, 12);
  });
  it("never converts mass <-> volume (I5)", () => {
    expect(convertQuantity({ value: 330, unit: "ml" }, "g")).toEqual({ ok: false, reason: "volume_density_required" });
    expect(convertQuantity({ value: 1, unit: "kg" }, "fl_oz")).toEqual({ ok: false, reason: "volume_density_required" });
  });
  it("pieces are never converted", () => {
    expect(convertQuantity({ value: 2, unit: "piece" }, "g")).toEqual({ ok: false, reason: "unit_unsupported" });
    expect(convertQuantity({ value: 2, unit: "g" }, "piece")).toEqual({ ok: false, reason: "unit_unsupported" });
    expect(convertQuantity({ value: 2, unit: "piece" }, "piece").ok).toBe(true);
    expect(convertQuantity({ value: 0, unit: "g" }, "kg")).toEqual({ ok: false, reason: "unit_unsupported" });
  });
});

describe("parseUnit", () => {
  const cases: [string, Unit | null][] = [
    ["g", "g"], ["Grams", "g"], ["KG", "kg"], ["mg", "mg"], ["oz", "oz"], ["Oz.", "oz"], ["ounces", "oz"],
    ["lb", "lb"], ["lbs", "lb"], ["LBS.", "lb"], ["pound", "lb"], ["Pounds", "lb"],
    ["ml", "ml"], ["mL", "ml"], ["milliliters", "ml"], ["litre", "l"], ["L", "l"], ["liters", "l"],
    ["fl oz", "fl_oz"], ["FL. OZ.", "fl_oz"], ["fl.oz", "fl_oz"], ["fluid ounce", "fl_oz"], ["Fluid Ounces", "fl_oz"], ["fl_oz", "fl_oz"],
    ["cup", "cup"], ["cups", "cup"], ["tbsp", "tbsp"], ["tablespoons", "tbsp"], ["tsp", "tsp"], ["teaspoon", "tsp"],
    ["pt", "pt"], ["pints", "pt"], ["qt", "qt"], ["quarts", "qt"], ["gal", "gal"], ["gallons", "gal"],
    ["piece", "piece"], ["pcs", "piece"],
    ["count", null], ["ct", null], ["imperial pint", null], ["", null], ["  ", null], ["constructor", null], ["__proto__", null],
  ];
  for (const [text, expected] of cases) {
    it(`${JSON.stringify(text)} -> ${expected}`, () => {
      expect(parseUnit(text)).toBe(expected);
    });
  }
});
