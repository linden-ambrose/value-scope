// L5: preview availability equals the production nutrients-route rules. The REAL worker functions (worker/src/http/label-view.ts)
// are loaded at runtime (a variable specifier keeps tsc from type-following their D1-typed imports) and compared.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { previewLabelEligible, previewNutrients, previewTrustedKeys } from "../../src/preview/client";
import { PREVIEW_PRODUCTS, type PreviewProduct } from "../../src/preview/data";

const LABEL_VIEW = join(import.meta.dirname, "../../../worker/src/http/label-view.ts");
type Prod = { labelEligible(e: unknown): boolean; trustedNutrientKeys(f: unknown, r: unknown): Set<string> };
const prod = async (): Promise<Prod> => (await import(/* @vite-ignore */ LABEL_VIEW)) as Prod;

const serving = (grams: number) => ({ kind: "per_serving", serving: { quantity: { value: grams, unit: "g" }, householdText: "1 scoop", piecesPerServing: null } }) as const;
const IMPLAUSIBLE: PreviewProduct[] = [
  // 150 g of protein per 100 g and 2,000 mg magnesium in a 1.4 g serving: both implausible -> never "available".
  { code: "TESTIMPL01", title: "Synthetic sample: implausible per 100 g", label: { kind: "usable", basis: { kind: "per_100g" }, rows: { protein: 150, sodium: 20 } } },
  { code: "TESTIMPL02", title: "Synthetic sample: implausible per serving", label: { kind: "usable", basis: serving(1.4), rows: { magnesium: 2000, sodium: 5 } } },
  { code: "TESTOK0001", title: "Synthetic sample: plausible", label: { kind: "usable", basis: serving(30), rows: { protein: 24, magnesium: 50 } } },
];

describe("L5 preview availability uses the production rules", () => {
  it("excludes implausible values exactly as the worker's trustedNutrientKeys does", async () => {
    const a = previewNutrients(IMPLAUSIBLE, Date.parse("2026-06-01T12:00:00Z"));
    expect(a.eligibleProducts).toBe(3);
    expect(a.nutrients).toEqual([{ key: "sodium", products: 2 }, { key: "magnesium", products: 1 }, { key: "protein", products: 1 }]);
    expect(a).toMatchObject({ totalProducts: 3, consideredProducts: 3, truncated: false });
  });

  it("matches the real worker functions product by product (synthetic catalogue + implausible cases)", async () => {
    const p = await prod();
    expect(typeof p.trustedNutrientKeys).toBe("function");
    for (const set of [PREVIEW_PRODUCTS, IMPLAUSIBLE]) {
      // Same inputs through the preview helpers and the real worker functions.
      for (const prodItem of set) {
        if (prodItem.label.kind !== "usable") {
          const elig = prodItem.label.kind === "unusable" ? { state: "label_unusable", reasons: [...prodItem.label.reasons] } : undefined;
          expect(previewLabelEligible(elig)).toBe(p.labelEligible(elig));
          continue;
        }
        const nid = `label_extraction:${prodItem.code}`;
        const facts = {
          nutritionId: nid, source: "label_extraction", sourceRef: `asin:US:${prodItem.code}`, basisIssue: null, basis: prodItem.label.basis,
          amounts: { proteinG: null, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null },
          fetchedAt: 1, expiresAt: 2, name: null, brand: null, gtin: null, servingsPerPackage: null,
        };
        const rows = Object.entries(prodItem.label.rows).map(([key, v]) => ({
          nutritionId: nid, nutrientKey: key, state: typeof v === "number" ? (v === 0 ? "zero" : "present") : v,
          amount: typeof v === "number" ? v : null, unit: typeof v === "number" ? (key === "energy" ? "kcal" : ["protein", "fat", "carbohydrate", "sugar", "fiber"].includes(key) ? "g" : ["vitamin_d", "vitamin_k"].includes(key) ? "ug" : "mg") : null,
          sourceNutrientId: null, originalName: null, originalValue: typeof v === "number" ? v : null, originalUnit: null, qualifier: null, note: null,
        }));
        const elig = { state: "label_usable", reasons: [] };
        expect(previewLabelEligible(elig)).toBe(p.labelEligible(elig));
        const mine = [...previewTrustedKeys(facts as never, rows as never)].sort();
        const theirs = [...p.trustedNutrientKeys(facts, { source: "table", rows, stale: false })].sort();
        expect(mine, prodItem.code).toEqual(theirs);
      }
    }
    // The implausible values are indeed dropped by the production function.
    const f = { nutritionId: "label_extraction:X", source: "label_extraction", sourceRef: "asin:US:X", basisIssue: null, basis: { kind: "per_100g" },
      amounts: { proteinG: null, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null }, fetchedAt: 1, expiresAt: 2, name: null, brand: null, gtin: null, servingsPerPackage: null };
    const row = { nutritionId: "label_extraction:X", nutrientKey: "protein", state: "present", amount: 150, unit: "g", sourceNutrientId: null, originalName: null, originalValue: 150, originalUnit: "g", qualifier: null, note: null };
    expect([...p.trustedNutrientKeys(f, { source: "table", rows: [row], stale: false })]).toEqual([]);
    expect([...previewTrustedKeys(f as never, [row] as never)]).toEqual([]);
  });

  it("the default synthetic availability is unchanged by the switch (no implausible synthetic values)", () => {
    const a = previewNutrients();
    expect(a.nutrients.find((n) => n.key === "protein")?.products).toBe(3);
    expect(a.nutrients.find((n) => n.key === "magnesium")?.products).toBe(4);
    expect(a.truncated).toBe(false);
    expect(a.consideredProducts).toBe(PREVIEW_PRODUCTS.length);
  });
});
