// M33 (additive, read-only) on the local migrated D1: GET /api/searches/{id}/nutrients and GET /api/products/{id} `label`.
// SYNTHETIC bundles (m29 / m31 fixtures) -> ingestLabelBundle -> real HTTP. No network, no provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GetProductResponse, SearchNutrientsResponse } from "@valuescope/contracts";
import { ingestLabelBundle } from "../../../src/db/label-ingest";
import { harness, openPeriod, rawDb, seedSearch } from "./http-fixtures";
import { addProduct, addProviderMatches, addToSearch, BARE, bundle, clock, LABEL_IDS, LEGACY, P, resetM29, USDA_ONLY } from "./m29-fixtures";
import { C, COUNT_IDS, countBundle } from "./m31-fixtures";

let SID = "";
let fetchSpy: ReturnType<typeof vi.spyOn>;
const ALL = [...LABEL_IDS, USDA_ONLY, LEGACY, BARE, ...COUNT_IDS];

beforeEach(async () => {
  await resetM29();
  await openPeriod();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const id of ALL) await addProduct(id, 1000, 500);
  await addProviderMatches();
  SID = await seedSearch({ blob: false, status: "complete", query: "m33 nutrients" });
  await addToSearch(SID, ALL);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const nutrients = async (id = SID, h = harness()): Promise<SearchNutrientsResponse> => {
  const r = await h.call(`/api/searches/${id}/nutrients`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as SearchNutrientsResponse;
};
const product = async (id: string): Promise<GetProductResponse> => (await (await harness().call(`/api/products/${id}`, {})).json()) as GetProductResponse;

/** Independent expectation straight from the tables: present/zero rows of label records of label_usable products. */
async function expectedCounts(skip: readonly string[] = []): Promise<Record<string, number>> {
  const r = await rawDb.prepare(`SELECT n.nutrient_key AS k, le.product_id AS pid FROM label_evidence le
    JOIN nutrition_nutrients n ON n.nutrition_id = le.nutrition_id
    WHERE le.state = 'label_usable' AND ((n.state = 'present' AND n.amount > 0) OR (n.state = 'zero' AND n.amount = 0))`).all<{ k: string; pid: string }>();
  const out: Record<string, number> = {};
  for (const x of r.results) if (!skip.includes(x.pid)) out[x.k] = (out[x.k] ?? 0) + 1;
  return out;
}

describe("GET /api/searches/{id}/nutrients", () => {
  it("before any label evidence: nothing is eligible, USDA / legacy nutrients never count", async () => {
    const b = await nutrients();
    expect(b).toEqual({ searchId: SID, totalProducts: ALL.length, eligibleProducts: 0, consideredProducts: ALL.length, truncated: false, nutrients: [] });
  });

  it("counts label-eligible products only; sorted by products desc then key asc; ineligible and USDA-only excluded", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    const h = harness();
    const b = await nutrients(SID, h);
    expect(h.lastCount).toBeLessThanOrEqual(4);
    expect(b.totalProducts).toBe(ALL.length);
    expect(b.eligibleProducts).toBe(5); // P1..P5 label_usable; P6 no_safe_nutrients, P7 unusable, P8 no_label, P9 unavailable, USDA / legacy / bare no row
    const exp = await expectedCounts();
    expect(Object.fromEntries(b.nutrients.map((n) => [n.key, n.products]))).toEqual(exp);
    expect(b.nutrients.length).toBeGreaterThan(0);
    for (const n of b.nutrients) expect(n.products).toBeGreaterThan(0);
    const sorted = [...b.nutrients].sort((x, y) => y.products - x.products || (x.key < y.key ? -1 : 1));
    expect(b.nutrients).toEqual(sorted);
    // USDA-only record carries magnesium 300 / potassium 500 / selenium 30: counts equal the label-only expectation exactly
    expect(new Set(b.nutrients.map((n) => n.key)).has("selenium")).toBe("selenium" in exp);
  });

  it("an ineligible product's stored values never count (flipping P1 to label_unusable lowers its nutrients)", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    const before = Object.fromEntries((await nutrients()).nutrients.map((n) => [n.key, n.products]));
    await rawDb.prepare(`UPDATE label_evidence SET state = 'label_unusable' WHERE product_id = ?1`).bind(P(1)).run();
    const b = await nutrients();
    expect(b.eligibleProducts).toBe(4);
    const after = Object.fromEntries(b.nutrients.map((n) => [n.key, n.products]));
    expect(after["magnesium"]).toBe((before["magnesium"] as number) - 1); // P1 carries magnesium 80
    expect(after).toEqual(Object.fromEntries(Object.entries(await expectedCounts([P(1)])).filter(([k]) => k in after)));
  });

  it("count servings without a count identity (2-3 tablets, two tablets) do not count; others do", async () => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    const b = await nutrients();
    expect(b.eligibleProducts).toBe(7);
    const exp = await expectedCounts([C(4), C(6)]);
    expect(Object.fromEntries(b.nutrients.map((n) => [n.key, n.products]))).toEqual(exp);
    expect(exp["vitamin_d"]).toBeGreaterThan(0);
  });

  it("404 for an unknown or malformed search, 405 for non-GET, 304 on matching ETag", async () => {
    const h = harness();
    expect((await h.call("/api/searches/srch_aaaaaaaaaaaaaaaaaaaaaa/nutrients", {})).status).toBe(404);
    expect((await h.call("/api/searches/not-an-id/nutrients", {})).status).toBe(404);
    expect((await h.call(`/api/searches/${SID}/nutrients`, { method: "POST" })).status).toBe(405);
    const r = await h.call(`/api/searches/${SID}/nutrients`, {});
    const etag = r.headers.get("ETag") as string;
    expect(etag).toMatch(/^"/);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect((await h.call(`/api/searches/${SID}/nutrients`, { headers: { "If-None-Match": etag } })).status).toBe(304);
  });
});

describe("GET /api/products/{id} label (additive)", () => {
  it("absent when the product has no label_evidence row (USDA-only, legacy, before ingest); other fields unchanged", async () => {
    const before = await product(USDA_ONLY);
    expect("label" in before).toBe(false);
    await ingestLabelBundle(rawDb, clock, bundle());
    const after = await product(USDA_ONLY);
    expect(after).toEqual(before);
    expect("label" in (await product(BARE))).toBe(false);
  });

  it("present for a usable label: state, warnings, serving, basis, nutrients; never verified, never linked", async () => {
    const without = await product(P(1));
    await ingestLabelBundle(rawDb, clock, bundle());
    const b = await product(P(1));
    const { label, ...rest } = b;
    expect(rest).toEqual(without); // every existing field exactly as before (label-only product: nutrition null, no nutrients)
    expect(label).toMatchObject({
      state: "label_usable", eligible: true, reasons: [], warnings: ["variant_discrepancy:flavor"], verified: false, offerLink: "not_linked",
      serving: { amount: 30, unit: "g", householdText: "1 scoop", servingsPerContainer: null }, basis: "per_serving",
    });
    expect(label?.nutrients.length).toBeGreaterThan(0);
    for (const n of label?.nutrients ?? []) expect(Object.keys(n).sort()).toEqual(["amount", "approximate", "key", "originalName", "originalUnit", "originalValue", "reason", "state", "unit"]);
    expect(JSON.stringify(b)).not.toMatch(/label_extraction|nutrition_id|nutritionId/);
    expect(label?.nutrients.map((n) => n.key)).toContain("unmapped:vitamin_a");
  });

  it("ineligible rows: shown with their state and reasons, eligible false, no record means no serving or nutrients", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    const unusable = (await product(P(7))).label;
    expect(unusable).toMatchObject({ state: "label_unusable", eligible: false, reasons: ["panel_ambiguity"], verified: false, offerLink: "not_linked" });
    const none = (await product(P(8))).label;
    expect(none).toMatchObject({ state: "no_label", eligible: false, serving: null, basis: null, nutrients: [] });
    const na = (await product(P(9))).label;
    expect(na).toMatchObject({ state: "extraction_unavailable", eligible: false, reasons: ["paddle_unavailable"], nutrients: [] });
  });

  it("count serving keeps unit piece and its household text", async () => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    const l = (await product(C(1))).label;
    expect(l).toMatchObject({ state: "label_usable", eligible: true, basis: "per_serving", serving: { amount: 2, unit: "piece", householdText: "2 Capsules", servingsPerContainer: null } });
  });

  it("a malformed stored row fails closed: eligible false, never fabricated", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    await rawDb.prepare(`UPDATE label_evidence SET reasons_json = '[]', state = 'label_usable' WHERE product_id = ?1`).bind(P(1)).run();
    // reasons_json is CHECK-constrained to a JSON array, so a corrupt value cannot be stored: emulate with the pure mapper
    const { toProductLabelView } = await import("../../../src/http/label-view");
    const v = toProductLabelView({ state: "label_usable", reasons: "not-an-array", warnings: null, facts: null, rows: null });
    expect(v).toMatchObject({ state: "label_usable", eligible: false, reasons: [], warnings: [], serving: null, basis: null, nutrients: [] });
    const w = toProductLabelView({ state: "bogus", reasons: [], warnings: [], facts: null, rows: null });
    expect(w).toMatchObject({ state: "label_unusable", eligible: false });
  });
});
