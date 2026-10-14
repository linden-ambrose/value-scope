// M20: golden output of the local Python label-extraction CLI (SYNTHETIC OCR fixtures, no real label images) pushed through the
// EXISTING normalizeDatum and metric engine. Label-extracted data must never become 'verified'; %DV is never a mass; unknown
// names stay unmapped but present. No production code is involved beyond the existing domain functions.
import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import golden from "../../fixtures/m20-label-extraction.json";
import { amountForPackage, evaluateMetric, normalizeDatum, resolveNutrient } from "../../../src/domain/measures-index";
import type { MeasurementBasis, MetricSpec, NutrientDatum, RawDatum } from "../../../src/domain/measures-index";
import { pack, price } from "./helpers";

interface Row {
  index: number; name: string; status: "present" | "zero" | "less_than" | "dv_only" | "unparsed"; amount: number | null; amount_text: string | null;
  comparator: "<" | null; unit: string | null; dv_percent: number | null; basis: string; flags: string[]; source: string; verified: boolean; suggested_nutrient_id: string | null;
}
interface ContainerAmount {
  name: string; amount: number; unit: string; derived: boolean; approximate: boolean; flags: string[]; source: string; verified: boolean;
  derived_from: { servings_per_container: number; per_serving_amount: number } | null;
}
interface Panel {
  rows: Row[]; container_amounts: ContainerAmount[]; serving_size: { grams: number | null; ml: number | null } | null;
  servings_per_container: { value: number | null; approximate: boolean } | null;
}
interface Img { path: string; status: string; product_id: string | null; panel: Panel | null; classification: { label: string } | null; verification: { verified: boolean; offer_link: string; source: string } | null }

const images = golden.images as unknown as Img[];
const T = 1_760_000_000_000 as EpochMs;
const panelOf = (path: string): Panel => {
  const p = images.find((i) => i.path === path)?.panel;
  if (p === null || p === undefined) throw new Error(`no panel for ${path}`);
  return p;
};
const soup = panelOf("images/soup_single.png");
const cereal = panelOf("images/cereal_dual.png");

const basisOf = (row: Row, p: Panel): MeasurementBasis => {
  switch (row.basis) {
    case "per_serving": return { kind: "per_serving", servingG: p.serving_size?.grams ?? null, servingMl: p.serving_size?.ml ?? null, servingsPerPackage: null };
    case "per_container": return { kind: "per_package" };
    case "per_100g": return { kind: "per_100g" };
    case "per_100ml": return { kind: "per_100ml" };
    default: return { kind: "unknown" };
  }
};
/** What a consumer of the CLI output would build. The verification level comes from the row itself (always false). */
const toRaw = (row: Row, p: Panel): RawDatum => ({
  name: row.name,
  value: row.status === "present" || row.status === "zero" ? row.amount : row.status === "less_than" ? `<${row.amount_text}` : null,
  unit: row.unit,
  basis: basisOf(row, p), source: "label_extraction", observedAt: T, verification: row.verified ? "verified" : "unverified",
});
const containerRaw = (c: ContainerAmount): RawDatum => ({
  name: c.name, value: c.amount, unit: c.unit, basis: { kind: "per_package" }, source: "label_extraction", observedAt: T, verification: c.verified ? "verified" : "unverified",
});
const datumsOf = (p: Panel): { row: Row; datum: NutrientDatum | null }[] => p.rows.map((row) => ({ row, datum: normalizeDatum(toRaw(row, p)) }));
const containerDatum = (p: Panel, name: string): NutrientDatum => {
  const c = p.container_amounts.find((x) => x.name === name);
  if (c === undefined) throw new Error(`no container amount ${name}`);
  const d = normalizeDatum(containerRaw(c));
  if (d === null) throw new Error(`unmapped ${name}`);
  return d;
};

describe("golden file", () => {
  it("is labelled SYNTHETIC and covers a label, a dual-column label, a non-label, a duplicate and a corrupt image", () => {
    expect(String((golden as Record<string, unknown>)["_synthetic"])).toMatch(/^SYNTHETIC/);
    expect(images.map((i) => [i.path, i.status, i.classification?.label ?? null])).toEqual([
      ["images/cereal_dual.png", "ok", "likely_label"],
      ["images/corrupt.png", "error", null],
      ["images/front.png", "ok", "other"],
      ["images/soup_second.png", "ok", "likely_label"],
      ["images/soup_single.png", "ok", "likely_label"],
      ["images/soup_single_copy.png", "duplicate", null],
    ]);
  });
  it("every extracted row and container amount is label_extraction and verified=false; the gate says not_linked", () => {
    for (const i of images) {
      if (i.panel === null) { expect(i.verification).toBeNull(); continue; }
      expect(i.verification).toMatchObject({ source: "label_extraction", verified: false, offer_link: "not_linked" });
      for (const r of i.panel.rows) expect([r.source, r.verified]).toEqual(["label_extraction", false]);
      for (const c of i.panel.container_amounts) expect([c.source, c.verified]).toEqual(["label_extraction", false]);
    }
  });
  it("conflicting panels of one product stay separate and are flagged", () => {
    const g = golden.products.find((p) => p.product_id === "prod-soup");
    expect(g?.conflict).toBe(true);
    expect(g?.conflicts.map((c) => c.field)).toEqual(["nutrient:protein@per_serving", "servings_per_container"]);
    expect(g?.panel_sha256s).toHaveLength(2);
  });
});

describe("rows -> normalizeDatum", () => {
  const data = datumsOf(soup);
  const byName = (n: string) => data.find((d) => d.row.name === n);

  it("known label names resolve to registry ids and match the Python suggestion", () => {
    for (const [name, id] of [["Calories", "energy"], ["Total Fat", "fat"], ["Sodium", "sodium"], ["Dietary Fiber", "fiber"], ["Protein", "protein"],
      ["Vitamin D", "vitamin_d"], ["Magnesium", "magnesium"], ["Potassium", "potassium"], ["Vitamin C", "vitamin_c"]] as const) {
      expect(byName(name)?.datum?.nutrient).toBe(id);
      expect(byName(name)?.row.suggested_nutrient_id).toBe(id);
    }
  });
  it("unknown names stay unmapped but are not dropped from the rows", () => {
    const unmapped = data.filter((d) => d.datum === null).map((d) => d.row.name).sort();
    expect(unmapped).toEqual(["Omega-3", "Total Carb.", "Vitamin A"]); // 'Total Carb.' and bare 'Vitamin A' are not registry aliases (see NEEDS)
    expect(data).toHaveLength(soup.rows.length);
    for (const n of unmapped) expect(resolveNutrient(n)).toBeNull();
    expect(cereal.rows.some((r) => r.name === "Total Carbohydrate")).toBe(true);
    expect(resolveNutrient("Total Carbohydrate")).toBe("carbohydrate");
  });
  it("units are canonicalised: mcg -> ug, mg stays mg, g stays g, kcal stays kcal", () => {
    expect(byName("Vitamin D")?.datum).toMatchObject({ state: "present", value: 2, original: { value: 2, unit: "mcg" } });
    expect(byName("Sodium")?.datum).toMatchObject({ state: "present", value: 480, original: { unit: "mg" } });
    expect(byName("Protein")?.datum).toMatchObject({ state: "present", value: 6, original: { unit: "g" } });
    expect(byName("Calories")?.datum).toMatchObject({ state: "present", value: 90, original: { unit: "kcal" } });
    expect(datumsOf(cereal).find((d) => d.row.name === "Magnesium" && d.row.basis === "per_container")?.datum).toMatchObject({ value: 240, basis: { kind: "per_package" } });
  });
  it("zero is 'zero' (a value); a '<' amount is 'trace'; absent rows do not exist", () => {
    expect(byName("Trans Fat")?.datum).toMatchObject({ state: "zero", value: 0 });
    expect(soup.rows.some((r) => r.name === "Caffeine")).toBe(false);
    expect(normalizeDatum({ ...toRaw(byName("Omega-3")!.row, soup), nutrient: "fat" })?.state).toBe("trace");
  });
  it("%DV is never a mass: dv-only rows carry no value, and DV never replaces the amount", () => {
    const vc = byName("Vitamin C");
    expect(vc?.row).toMatchObject({ status: "dv_only", amount: null, unit: null, dv_percent: 20 });
    expect(vc?.datum).toMatchObject({ state: "missing", value: null });
    expect(byName("Sodium")?.row.dv_percent).toBe(21);
    expect(byName("Sodium")?.datum?.value).toBe(480);
    for (const { row, datum } of data) if (row.status === "dv_only") expect(datum?.value ?? null).toBeNull();
    for (const { row, datum } of data) if (datum !== null && row.dv_percent !== null && datum.value !== null) expect(datum.value).not.toBe(row.dv_percent);
  });
  it("OCR-corrected values keep their flag and are still unverified", () => {
    const m = byName("Magnesium");
    expect(m?.row.flags).toContain("ocr_numeric_fix");
    expect(m?.datum).toMatchObject({ value: 10, verification: "unverified", source: "label_extraction" });
  });
  it("no datum from label_extraction is ever 'verified'", () => {
    for (const p of [soup, cereal]) {
      for (const { datum } of datumsOf(p)) if (datum !== null) expect([datum.source, datum.verification]).toEqual(["label_extraction", "unverified"]);
      for (const c of p.container_amounts) {
        const d = normalizeDatum(containerRaw(c));
        if (d === null) expect(resolveNutrient(c.name)).toBeNull(); // unmapped (e.g. 'Total Carb.'), still listed in the JSON
        else expect(d.verification).toBe("unverified");
      }
    }
  });
});

describe("derived per-container amounts", () => {
  it("derived values keep derived/approximate flags, provenance and OCR flags", () => {
    expect(soup.servings_per_container).toMatchObject({ value: 2, approximate: true });
    for (const c of soup.container_amounts) {
      expect(c).toMatchObject({ derived: true, approximate: true });
      expect(c.flags).toContain("servings_approximate");
    }
    const protein = soup.container_amounts.find((c) => c.name === "Protein");
    expect(protein).toMatchObject({ amount: 12, unit: "g", derived_from: { servings_per_container: 2, per_serving_amount: 6 } });
    expect(soup.container_amounts.find((c) => c.name === "Magnesium")?.flags).toContain("ocr_numeric_fix");
    expect(soup.container_amounts.some((c) => c.name === "Vitamin C" || c.name === "Vitamin A")).toBe(false); // %DV is never converted
    expect(soup.container_amounts.some((c) => c.name === "Omega-3")).toBe(false); // '<1g' is never multiplied
    expect(containerDatum(soup, "Protein")).toMatchObject({ value: 12, basis: { kind: "per_package" }, verification: "unverified" });
  });
  it("explicit per-container column is used as printed, not derived, and not double counted", () => {
    expect(cereal.container_amounts.every((c) => !c.derived && c.derived_from === null)).toBe(true);
    expect(cereal.container_amounts.filter((c) => c.name === "Protein")).toHaveLength(1);
    expect(containerDatum(cereal, "Protein").value).toBe(24);
  });
  it("a per-serving datum is not a package total without package evidence", () => {
    const d = datumsOf(soup).find((x) => x.row.name === "Protein")?.datum as NutrientDatum;
    expect(d.basis.kind).toBe("per_serving");
    expect(amountForPackage(d, pack())).toMatchObject({ ok: false });
  });
});

describe("metric engine on label data", () => {
  const ratio: MetricSpec = {
    id: "protein_per_sodium", label: "Protein per sodium", numerator: { kind: "nutrient", nutrient: "protein" },
    denominator: { kind: "nutrient", nutrient: "sodium" }, direction: "higher_is_better",
  };
  const inputs = { data: [containerDatum(soup, "Protein"), containerDatum(soup, "Sodium")], packaging: pack(), price: null };

  it("computes from derived values but the result is 'unverified' with label_extraction provenance", () => {
    const o = evaluateMetric(ratio, inputs);
    expect(o).toMatchObject({ status: "computable", verification: "unverified" });
    if (o.status !== "computable") return;
    expect(o.value).toBeCloseTo(12 / 960, 12);
    expect(o.operands.map((t) => [t.source, t.verification])).toEqual([["label_extraction", "unverified"], ["label_extraction", "unverified"]]);
  });
  it("requireVerified refuses label data", () => {
    expect(evaluateMetric({ ...ratio, requireVerified: true }, inputs)).toMatchObject({ status: "unverifiable" });
  });
  it("price metric stays unverified even with a verified price and a single-unit pack", () => {
    const spec: MetricSpec = { id: "protein_per_dollar", label: "p/$", numerator: { kind: "nutrient", nutrient: "protein" }, denominator: { kind: "price" }, direction: "higher_is_better" };
    const o = evaluateMetric(spec, { data: [containerDatum(soup, "Protein")], packaging: pack(), price: price({ amountMinor: 600 }) });
    expect(o).toMatchObject({ status: "computable", verification: "unverified" });
    expect(evaluateMetric({ ...spec, requireVerified: true }, { data: [containerDatum(soup, "Protein")], packaging: pack(), price: price({ amountMinor: 600 }) })).toMatchObject({ status: "unverifiable" });
  });
  it("a consumer gate refuses per-package and per-price use for every not_linked panel: per-dollar is NOT computable", () => {
    // Test-side consumer gate (no production change): container amounts and rows are usable for per-package / per-price
    // metrics only when the panel's verification says the offer is independently linked. M20 never says so.
    const gated = (img: Img): RawDatum[] => (img.verification?.offer_link === "linked" && img.panel !== null
      ? [...img.panel.container_amounts.map(containerRaw), ...img.panel.rows.map((r) => toRaw(r, img.panel as Panel))]
      : []);
    const spec: MetricSpec = { id: "protein_per_dollar", label: "p/$", numerator: { kind: "nutrient", nutrient: "protein" }, denominator: { kind: "price" }, direction: "higher_is_better" };
    const labelled = images.filter((i) => i.panel !== null);
    expect(labelled.length).toBeGreaterThan(0);
    for (const img of labelled) {
      expect(img.verification?.offer_link).toBe("not_linked");
      const data = gated(img).map(normalizeDatum).filter((d): d is NutrientDatum => d !== null);
      expect(data).toHaveLength(0);
      const o = evaluateMetric(spec, { data, packaging: pack(), price: price({ amountMinor: 600 }) });
      expect(o.status).not.toBe("computable");
    }
  });
  it("a dv-only or unmapped row cannot feed a metric", () => {
    const vitC = datumsOf(soup).find((d) => d.row.name === "Vitamin C")?.datum as NutrientDatum;
    const o = evaluateMetric({ ...ratio, numerator: { kind: "nutrient", nutrient: "vitamin_c" } }, { data: [vitC, containerDatum(soup, "Sodium")], packaging: pack(), price: null });
    expect(o.status).not.toBe("computable");
  });
});
