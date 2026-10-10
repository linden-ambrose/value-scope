// Plan M2 acceptance: unit conversion round-trips within 1e-12 (relative), every mass and volume unit pair.
import { describe, expect, it } from "vitest";
import { UNIT_TABLE, convertQuantity } from "../../../src/domain/units";
import type { Unit } from "@valuescope/contracts";

const units = Object.keys(UNIT_TABLE) as Unit[];
const kinds = (k: string): Unit[] => units.filter((u) => UNIT_TABLE[u].kind === k);
const VALUES = [0.001, 0.5, 1, 2.5, 12, 907.18474, 123456.789];

describe("unit conversion round-trips", () => {
  for (const kind of ["mass", "volume"] as const) {
    it(`${kind}: a -> b -> a is identical within 1e-12 relative for every pair and value`, () => {
      const us = kinds(kind);
      expect(us.length).toBeGreaterThanOrEqual(4);
      for (const a of us) for (const b of us) for (const v of VALUES) {
        const there = convertQuantity({ value: v, unit: a }, b);
        expect(there.ok).toBe(true);
        if (!there.ok) continue;
        const back = convertQuantity(there.quantity, a);
        expect(back.ok).toBe(true);
        if (!back.ok) continue;
        expect(Math.abs(back.quantity.value - v) / v).toBeLessThan(1e-12);
        expect(back.quantity.unit).toBe(a);
      }
    });
  }
  it("mass and volume are never converted into each other, and count never converts", () => {
    expect(convertQuantity({ value: 1, unit: "g" }, "ml")).toEqual({ ok: false, reason: "volume_density_required" });
    expect(convertQuantity({ value: 1, unit: "ml" }, "g")).toEqual({ ok: false, reason: "volume_density_required" });
    expect(convertQuantity({ value: 1, unit: "piece" }, "g")).toEqual({ ok: false, reason: "unit_unsupported" });
  });
});
