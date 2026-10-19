// M30: product-by-product replacement on the local migrated D1 through the REAL importer and the REAL metrics route. SYNTHETIC
// bundle (test/fixtures/m29-label-bundle.json). A product that was eligible and is re-imported as label_unusable,
// extraction_unavailable or no_label keeps no readable eligible nutrition; omitted products keep theirs; an identical repeat
// changes nothing; a malformed bundle writes nothing. No network, no provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MetricItemResult, MetricRankingResponse } from "@valuescope/contracts";
import { DbError } from "../../../src/db/core";
import { ingestLabelBundle, labelNutritionId } from "../../../src/db/label-ingest";
import { harness, openPeriod, rawDb, seedSearch } from "./http-fixtures";
import { addProduct, addProviderMatches, addToSearch, bundle, clock, labelDump, LABEL_IDS, LEGACY, P, resetM29, USDA_ONLY } from "./m29-fixtures";

let SID = "";
let fetchSpy: ReturnType<typeof vi.spyOn>;
const ALL = [...LABEL_IDS, USDA_ONLY, LEGACY];

beforeEach(async () => {
  await resetM29();
  await openPeriod();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const id of ALL) await addProduct(id, 1000, 500);
  await addProviderMatches();
  SID = await seedSearch({ blob: false, status: "complete", query: "m30 replacement" });
  await addToSearch(SID, ALL);
  await ingestLabelBundle(rawDb, clock, bundle());
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const metrics = async (q: string): Promise<MetricRankingResponse> => {
  const r = await harness().call(`/api/searches/${SID}/metrics?${q}`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
const find = (b: MetricRankingResponse, id: string): MetricItemResult => [...b.ranked, ...b.unrankable].find((x) => x.productId === id) as MetricItemResult;
const ranked = (b: MetricRankingResponse): string[] => b.ranked.map((x) => x.productId);
const labelRows = async (pid: string) =>
  (await rawDb.prepare("SELECT nutrient_key, state, amount FROM nutrition_nutrients WHERE nutrition_id = ?1 ORDER BY nutrient_key").bind(labelNutritionId(pid)).all()).results;
const record = async (pid: string) => rawDb.prepare("SELECT nutrition_id FROM nutrition_records WHERE nutrition_id = ?1").bind(labelNutritionId(pid)).first();
const evidence = async (pid: string) =>
  rawDb.prepare("SELECT state, reasons_json, nutrition_id FROM label_evidence WHERE product_id = ?1").bind(pid).first<Record<string, unknown>>();

/** The fixture bundle with P(1) replaced by `patch` and P(2) unchanged (others dropped unless `keepOthers`). */
function replaced(patch: Record<string, unknown>, keepOthers = true): Record<string, unknown> & { products: Record<string, unknown>[] } {
  const b = bundle();
  Object.assign(b.products[0] as Record<string, unknown>, patch);
  if (!keepOthers) b.products = b.products.slice(0, 1);
  return b;
}

describe("M30 replacement: eligible -> not eligible removes readable label nutrition", () => {
  it("baseline: P1 and P2 rank on magnesium / sodium and potassium / energy", async () => {
    expect(ranked(await metrics("numerator=magnesium&denominator=sodium"))).toEqual(expect.arrayContaining([P(1), P(2)]));
    expect(ranked(await metrics("numerator=potassium&denominator=energy"))).toEqual(expect.arrayContaining([P(1), P(2)]));
  });

  it("eligible -> label_unusable (image + OCR kept): evidence blocks it, the new rows replace the old ones, nothing ranks", async () => {
    const b = replaced({ state: "label_unusable", reasons: ["panel_ambiguity"] });
    const p1 = b.products[0] as { rows: { name: string; amount: number }[] };
    (p1.rows.find((r) => r.name === "Magnesium") as { amount: number }).amount = 999;
    await ingestLabelBundle(rawDb, clock, b);
    expect(await evidence(P(1))).toMatchObject({ state: "label_unusable", reasons_json: '["panel_ambiguity"]' });
    expect((await labelRows(P(1))).find((r) => r["nutrient_key"] === "magnesium")).toMatchObject({ amount: 999 }); // no stale 80
    for (const q of ["numerator=magnesium&denominator=sodium", "numerator=potassium&denominator=energy"]) {
      const m = await metrics(q);
      expect(ranked(m)).not.toContain(P(1));
      expect(find(m, P(1)).reasons.map((r) => r.code)).toEqual(["no_nutrition_match"]);
      expect(ranked(m)).toContain(P(2));
    }
  });

  it("eligible -> label_unusable without image / OCR: record and rows deleted", async () => {
    await ingestLabelBundle(rawDb, clock, replaced({ state: "label_unusable", reasons: ["multiple_panels_unsupported", "panel_ambiguity"], image: null, ocr: null, serving: null, rows: [] }));
    expect(await evidence(P(1))).toMatchObject({ state: "label_unusable", nutrition_id: null });
    expect(await record(P(1))).toBeNull();
    expect(await labelRows(P(1))).toEqual([]);
    expect(ranked(await metrics("numerator=magnesium&denominator=sodium"))).not.toContain(P(1));
  });

  it("eligible -> extraction_unavailable (per-product timeout): record and rows deleted, no longer ranks", async () => {
    await ingestLabelBundle(rawDb, clock, replaced({ state: "extraction_unavailable", reasons: ["paddle_time_cap"], ocr: null, serving: null, rows: [] }));
    expect(await evidence(P(1))).toMatchObject({ state: "extraction_unavailable", nutrition_id: null });
    expect(await record(P(1))).toBeNull();
    expect(await labelRows(P(1))).toEqual([]);
    const m = await metrics("numerator=magnesium&denominator=sodium");
    expect(ranked(m)).not.toContain(P(1));
    expect(find(m, P(1)).reasons.map((r) => r.code)).toEqual(["no_nutrition_match"]);
  });

  it("eligible -> no_label: record and rows deleted; an omitted product keeps its evidence and still ranks", async () => {
    const p2Before = await labelRows(P(2));
    await ingestLabelBundle(rawDb, clock, replaced({ state: "no_label", reasons: ["no_label_evidence"], image: null, ocr: null, serving: null, rows: [], warnings: [] }, false));
    expect(await evidence(P(1))).toMatchObject({ state: "no_label", nutrition_id: null });
    expect(await record(P(1))).toBeNull();
    expect(await labelRows(P(1))).toEqual([]);
    expect(await labelRows(P(2))).toEqual(p2Before); // omitted from the later bundle: untouched
    expect(await evidence(P(2))).toMatchObject({ state: "label_usable" });
    const m = await metrics("numerator=magnesium&denominator=sodium");
    expect(ranked(m)).toContain(P(2));
    expect(ranked(m)).not.toContain(P(1));
    expect(ranked(m)).not.toContain(USDA_ONLY);
  });

  it("an identical repeat of the replacing bundle changes nothing; a malformed bundle afterwards writes nothing", async () => {
    const b = replaced({ state: "no_label", reasons: ["no_label_evidence"], image: null, ocr: null, serving: null, rows: [], warnings: [] });
    await ingestLabelBundle(rawDb, clock, b);
    const dump = await labelDump();
    expect((await ingestLabelBundle(rawDb, { now: () => (clock.now() + 9000) as never }, JSON.parse(JSON.stringify(b)))).written).toBe(0);
    expect(await labelDump()).toEqual(dump);
    const bad = bundle();
    (bad.products[1] as Record<string, unknown>)["verified"] = true; // P2 malformed, P1 would become usable again
    await expect(ingestLabelBundle(rawDb, clock, bad)).rejects.toBeInstanceOf(DbError);
    expect(await labelDump()).toEqual(dump);
  });
});
