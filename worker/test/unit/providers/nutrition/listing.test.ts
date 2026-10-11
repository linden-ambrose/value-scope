import { describe, expect, it } from "vitest";
import type { NutritionFacts, NutritionId } from "@valuescope/contracts";
import { createListingProvider, extractListingPanel } from "../../../../src/providers/nutrition/listing";
import type { ListingNutritionRow } from "../../../../src/providers/nutrition/listing";
import { createCallBudget } from "../../../../src/providers/nutrition/call-budget";
import { G_WHEY, NOT_ABORTED, query } from "./helpers";

const lookup = (row: ListingNutritionRow | null | "throw") =>
  createListingProvider({
    now: () => 1_700_000_000_000,
    reader: { read: () => (row === "throw" ? Promise.reject(new Error("db secret")) : Promise.resolve(row)) },
  }).lookup(query([G_WHEY]), createCallBudget(0), NOT_ABORTED);

describe("listing text extraction (unit-anchored, second numeric token rejects)", () => {
  it.each([
    ["Protein per 100g: 21.5g"],
    ["Calories 200, Protein per 100g 21.5g, Fat 5 g"],
    ["Calories 200, Protein 1 lb 4 oz, Fat 5 g"],
    ["Calories 200, Protein 5 to 10 g, Fat 5 g"],
    ["Calories 200, Fat 5 g, Protein Was $10.00 now $8.00"],
    ["Calories 200 Protein 20 g Fat 5 g"], // flattened: several macros in one segment
    ["Calories 200, Protein 20 g, Protein 22 g, Fat 5 g"], // conflicting statements
    ["Calories 200, Protein 20"], // protein number without a mass unit: not anchored => <2 useful
    ["Protein 20 g"], // only one macro
    ["Calories 200, Protein 50000 g"], // absurd
  ])("rejects %s", (text) => {
    expect(extractListingPanel(text)).toBeNull();
  });

  it("a macro without a mass unit is missing, never the bare number", () => {
    expect(extractListingPanel("Calories 200, Protein 20, Fat 5 g")?.amounts.proteinG).toBeNull();
  });

  it("extracts anchored values with units converted within mass, percent DV ignored", () => {
    const p = extractListingPanel("Nutrition Facts; Serving size 30 g; Amount per serving; Calories 120; Protein 20 g 40%; Total Fat 2,500 mg; Sodium 0.3 g; Servings per container: 12");
    expect(p).not.toBeNull();
    expect(p?.amounts).toMatchObject({ proteinG: 20, caloriesKcal: 120, fatG: 2.5, sodiumMg: 300 });
    expect(p?.basis).toEqual({ kind: "per_serving", serving: { quantity: { value: 30, unit: "g" }, householdText: "30 g", piecesPerServing: null } });
    expect(p?.servingsPerPackage).toBe(12);
  });

  it("percent-only is missing, comma decimals, group-looking commas, unit-less energy", () => {
    expect(extractListingPanel("Calories 200; Protein 42%; Fat 5 g")?.amounts.proteinG).toBeNull();
    expect(extractListingPanel("Calories 200; Protein 21,5 g; Fat 5 g")?.amounts.proteinG).toBe(21.5);
    expect(extractListingPanel("Calories 200; Protein 21,500 g; Fat 5 g")).toBeNull();
    expect(extractListingPanel("Energy 200; Protein 20 g; Fat 5 g")?.amounts.caloriesKcal).toBeNull();
    expect(extractListingPanel("Energy 200 kJ; Protein 20 g; Fat 5 g")?.amounts.caloriesKcal).toBeNull();
    expect(extractListingPanel("Energy 200 kcal; Protein 20 g; Fat 5 g")?.amounts.caloriesKcal).toBe(200);
    expect(extractListingPanel("Calories 200; Protein 20 g")?.amounts.caloriesKcal).toBe(200);
  });

  it("per 100 g/ml panels drop values above 1000 g but per-package panels keep large totals", () => {
    expect(extractListingPanel("Per 100 g; Calories 300; Protein 1500 g")).toBeNull();
    expect(extractListingPanel("Per 100 ml; Calories 300; Protein 1500 g")).toBeNull();
    expect(extractListingPanel("Per container; Calories 3000; Protein 1500 g")?.amounts.proteinG).toBe(1500);
  });

  it("basis phrases: per 100 g, per package, none => unknown, two different => mixed", () => {
    expect(extractListingPanel("Per 100 g; Protein 20 g; Calories 300")?.basis).toEqual({ kind: "per_100g" });
    expect(extractListingPanel("Per container; Protein 20 g; Calories 300")?.basis).toEqual({ kind: "per_package" });
    const none = extractListingPanel("Protein 20 g; Calories 300");
    expect(none?.basis).toBeNull();
    expect(none?.basisIssue).toBe("unknown");
    const mixed = extractListingPanel("Per 100 g; Per serving; Protein 20 g; Calories 300");
    expect(mixed?.basisIssue).toBe("mixed");
    expect(mixed?.basis).toBeNull();
  });

  it("household serving text without a single anchored quantity leaves quantity null", () => {
    const p = extractListingPanel("Amount per serving; Serving size 1 scoop (31 g); Protein 24 g; Calories 120");
    expect(p?.basis).toMatchObject({ kind: "per_serving", serving: { quantity: null, householdText: "1 scoop (31 g)" } });
    const q = extractListingPanel("Amount per serving; Serving size 1 lb 4 oz; Protein 24 g; Calories 120");
    expect(q?.basis).toMatchObject({ kind: "per_serving", serving: { quantity: null } });
  });

  it("saturated fat / added sugars / calories-from-fat are not mistaken for totals", () => {
    const p = extractListingPanel("Calories 100; Calories from Fat 20; Saturated Fat 3 g; Includes 5 g Added Sugars; Total Fat 8 g; Protein 6 g");
    expect(p?.amounts.fatG).toBe(8);
    expect(p?.amounts.sugarG).toBeNull();
    expect(p?.amounts.caloriesKcal).toBe(100);
  });
});

describe("listing_embedded provider", () => {
  it("is never verified or a barcode match: gtinMatch false, gtin null even if the stored row has one", async () => {
    const stored: NutritionFacts = {
      nutritionId: "listing_embedded:other" as NutritionId, source: "listing_embedded", sourceRef: "other", basisIssue: null,
      basis: { kind: "per_package" }, amounts: { proteinG: 24, caloriesKcal: 0, fatG: null, carbsG: Number.NaN, fiberG: null, sugarG: null, sodiumMg: null },
      servingsPerPackage: -1, name: "N", brand: "B", gtin: G_WHEY, fetchedAt: 1 as never, expiresAt: 2 as never,
    };
    const r = await lookup({ facts: stored, panelText: null });
    if (!r.ok) throw new Error("expected ok");
    const c = r.value[0];
    expect(c?.gtinMatch).toBe(false);
    expect(c?.facts.gtin).toBeNull();
    expect(c?.facts.nutritionId).toBe("listing_embedded:prod_1");
    expect(c?.facts.amounts).toMatchObject({ proteinG: 24, caloriesKcal: 0, carbsG: null });
    expect(c?.facts.servingsPerPackage).toBeNull();
  });

  it("a stored row from another source or with no amounts yields nothing; a reader failure is transient without leaking its message", async () => {
    const base = { basisIssue: null, basis: { kind: "per_100g" }, servingsPerPackage: null, name: null, brand: null, gtin: null, fetchedAt: 1, expiresAt: 2, nutritionId: "x", sourceRef: "x" };
    const empty = { ...base, source: "listing_embedded", amounts: { proteinG: null, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null } };
    const other = { ...base, source: "usda_fdc", amounts: { proteinG: 5, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null } };
    expect(await lookup({ facts: empty as never, panelText: null })).toEqual({ ok: true, value: [] });
    expect(await lookup({ facts: other as never, panelText: null })).toEqual({ ok: true, value: [] });
    const t = await lookup("throw");
    expect(t.ok === false && t.error.kind).toBe("transient");
    expect(JSON.stringify(t)).not.toContain("secret");
  });

  it("ambiguous panel text yields no candidate", async () => {
    expect(await lookup({ facts: null, panelText: "Calories 200, Protein per 100g: 21.5g" })).toEqual({ ok: true, value: [] });
  });
});
