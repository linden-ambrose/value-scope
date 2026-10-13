// M15: nutrient rows wired into persistLookupOutcomes (second compensating batch), readNutrientRowsMany, readMetricInputs.
import { describe, expect, it } from "vitest";
import type { EpochMs, Gtin14, NutrientObservation, NutritionFacts, NutritionId, ProductId } from "@valuescope/contracts";
import { MAX_NUTRIENT_ROWS_PER_RECORD, nutrientRowsBatchStatements, observationsToNutrientRows, planNutrientRowsBatch, readNutrientRows, readNutrientRowsMany } from "../../../src/db/nutrient-rows";
import { persistLookupOutcomes, readNutritionFacts } from "../../../src/db/nutrition";
import type { LookupOutcome, MatchWrite } from "../../../src/db/nutrition";
import { readMetricInputs } from "../../../src/db/metric-read";
import { countingDb } from "../../../src/stages/statements";
import { count, db, insert, NOW, nutritionRecordRow, uid } from "./schema-helpers";
import type { Db } from "../../../src/db/core";

const clock = { now: () => NOW as EpochMs };
const DAY = 86_400_000;

async function product(): Promise<ProductId> {
  const id = uid("asin:US:P") as ProductId;
  await insert("products", {
    product_id: id, marketplace: "US", identity_kind: "asin", identity_confidence: "high", asin: "B0ABC12345", asin_source: "record_field",
    title: "Whey", brand: "Acme", first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW, latest_price_minor: 1000,
    latest_currency: "USD", latest_availability: "in_stock", latest_price_state: "verified", latest_observed_at: NOW, gtin: "00012345678905",
  });
  await insert("nutrition_lookups", { product_id: id, updated_at: NOW, round: 1, attempts: 1, status: "in_progress", lease_until: NOW + 3_600_000, wake_at: NOW + 3_600_000 });
  return id;
}
const obs = (key: string, o: Partial<NutrientObservation> = {}): NutrientObservation => ({
  nutrientKey: key, state: "present", amount: 5, unit: "mg", sourceNutrientId: "1090", originalName: "Magnesium", originalValue: 5,
  originalUnit: "mg", qualifier: null, note: null, ...o,
});
const unmapped = (i: number): NutrientObservation =>
  obs(`unmapped:usda_fdc:${i}`, { state: "unmapped", amount: null, unit: null, sourceNutrientId: String(i), originalValue: i, note: "no_registry_id" });
const facts = (nutrients?: readonly NutrientObservation[], over: Partial<NutritionFacts> = {}): NutritionFacts => {
  const ref = uid("fdc");
  return {
    nutritionId: `usda_fdc:${ref}` as NutritionId, source: "usda_fdc", sourceRef: ref, basisIssue: null, basis: { kind: "per_100g" },
    amounts: { proteinG: 50, caloriesKcal: 400, fatG: 5, carbsG: 10, fiberG: 1, sugarG: 2, sodiumMg: 100 },
    servingsPerPackage: null, name: "Whey", brand: "Acme", gtin: "00012345678905" as Gtin14, fetchedAt: NOW as EpochMs,
    expiresAt: (NOW + 90 * DAY) as EpochMs, ...(nutrients === undefined ? {} : { nutrients }), ...over,
  };
};
const matchFor = (productId: ProductId, f: NutritionFacts): MatchWrite => ({
  productId, nutritionId: f.nutritionId, source: f.source, method: "barcode_exact", score: 100, confidence: "verified",
  matchedName: f.name, matchedBrand: f.brand, matchedAt: NOW as EpochMs, expiresAt: (NOW + 30 * DAY) as EpochMs,
});
const matched = (productId: ProductId, f: NutritionFacts | null, m: MatchWrite): LookupOutcome =>
  ({ kind: "matched", productId, facts: f, match: m, noMatchNextAttemptAt: (NOW + 7 * DAY) as EpochMs });
const nrows = (nid: string) => count("nutrition_nutrients", "nutrition_id = ?1", nid);

/** Fails the n-th db.batch call (1-based) with a transient error. */
function failingBatch(n: number): { db: Db; sizes: number[] } {
  let calls = 0;
  const sizes: number[] = [];
  const d = new Proxy(db, {
    get: (t, p) => p === "batch"
      ? async (s: unknown[]) => { calls += 1; sizes.push(s.length); if (calls === n) throw new Error("D1_ERROR: network lost"); return t.batch(s as never); }
      : (t as never)[p],
  });
  return { db: d as Db, sizes };
}

describe("persistLookupOutcomes nutrient rows", () => {
  it("persists rows and the legacy columns; replay is idempotent", async () => {
    const p = await product();
    const f = facts([obs("magnesium"), obs("protein", { amount: 51, unit: "g", originalValue: 51, originalUnit: "g" }), unmapped(1180)]);
    const res = await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
    expect(res[0]).toMatchObject({ status: "matched", matchWritten: true, nutrientsWritten: true });
    expect(await nrows(f.nutritionId)).toBe(3);
    const legacy = await readNutritionFacts(db, [f.nutritionId]);
    expect(legacy.get(f.nutritionId)?.amounts.proteinG).toBe(50);
    const read = await readNutrientRows(db, f.nutritionId);
    expect(read.stale).toBe(false);
    expect(read.rows.find((r) => r.nutrientKey === "protein")?.amount).toBe(51);
    expect(read.rows.map((r) => r.nutrientKey)).toContain("magnesium");
    const snap = (await db.prepare("SELECT * FROM nutrition_nutrients WHERE nutrition_id = ?1 ORDER BY nutrient_key").bind(f.nutritionId).all()).results;
    await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
    expect((await db.prepare("SELECT * FROM nutrition_nutrients WHERE nutrition_id = ?1 ORDER BY nutrient_key").bind(f.nutritionId).all()).results).toEqual(snap);
  });

  it("a failing second batch keeps record + match and the legacy read; stale rows from a refresh are ignored", async () => {
    const p = await product();
    const f = facts([obs("magnesium")]);
    await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
    const f2 = facts([obs("magnesium", { amount: 9 })], { nutritionId: f.nutritionId, sourceRef: f.sourceRef, fetchedAt: (NOW + 1000) as EpochMs });
    const w = failingBatch(2);
    const res = await persistLookupOutcomes(w.db, clock, [matched(p, f2, matchFor(p, f2))]);
    expect(res[0]).toMatchObject({ status: "matched", matchWritten: true, nutrientsWritten: false });
    expect(w.sizes).toHaveLength(2);
    expect(await count("nutrition_matches", "product_id = ?1", p)).toBe(1);
    const rec = await db.prepare("SELECT fetched_at FROM nutrition_records WHERE nutrition_id = ?1").bind(f.nutritionId).first<{ fetched_at: number }>();
    expect(rec?.fetched_at).toBe(NOW + 1000);
    const read = await readNutrientRows(db, f.nutritionId);
    expect(read.stale).toBe(true);
    expect(read.source).toBe("legacy_columns");
    expect(read.rows.map((r) => r.nutrientKey)).not.toContain("magnesium");
  });

  it("a record without nutrients (or an empty list) writes no rows (second batch is one DELETE-only statement)", async () => {
    const a = await product();
    const b = await product();
    const fa = facts();
    const fb = facts([]);
    const w = failingBatch(99);
    const res = await persistLookupOutcomes(w.db, clock, [matched(a, fa, matchFor(a, fa)), matched(b, fb, matchFor(b, fb))]);
    expect(res.map((r) => r.nutrientsWritten)).toEqual([false, false]);
    expect(w.sizes).toHaveLength(2);
    expect(w.sizes[1]).toBe(1);
    expect(await nrows(fa.nutritionId)).toBe(0);
    const r = await readNutrientRows(db, fa.nutritionId);
    expect(r.source).toBe("legacy_columns");
    expect(r.rows).toHaveLength(7);
  });

  it("the reuse path (facts null) writes nothing", async () => {
    const p1 = await product();
    const p2 = await product();
    const f = facts([obs("magnesium")]);
    await persistLookupOutcomes(db, clock, [matched(p1, f, matchFor(p1, f))]);
    const before = await count("nutrition_nutrients");
    const w = failingBatch(99);
    const res = await persistLookupOutcomes(w.db, clock, [matched(p2, null, matchFor(p2, f))]);
    expect(res[0]).toMatchObject({ status: "matched", matchWritten: true, nutrientsWritten: false });
    expect(w.sizes).toHaveLength(1);
    expect(await count("nutrition_nutrients")).toBe(before);
  });

  it("caps at 32 rows per record, registry-mapped first, then unmapped, order stable", async () => {
    const p = await product();
    const nutrients = [...Array.from({ length: 30 }, (_, i) => unmapped(i)), obs("magnesium"), obs("zinc"), obs("iron"), obs("calcium")];
    const f = facts(nutrients);
    const res = await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
    expect(res[0]?.nutrientsWritten).toBe(true);
    const keys = (await db.prepare("SELECT nutrient_key FROM nutrition_nutrients WHERE nutrition_id = ?1").bind(f.nutritionId).all<{ nutrient_key: string }>()).results.map((r) => r.nutrient_key);
    expect(keys).toHaveLength(MAX_NUTRIENT_ROWS_PER_RECORD);
    for (const k of ["magnesium", "zinc", "iron", "calcium"]) expect(keys).toContain(k);
    expect(keys).toContain("unmapped:usda_fdc:27");
    expect(keys).not.toContain("unmapped:usda_fdc:28");
    expect(observationsToNutrientRows(f.nutritionId, nutrients).map((r) => r.nutrientKey).slice(0, 5))
      .toEqual(["magnesium", "zinc", "iron", "calcium", "unmapped:usda_fdc:0"]);
  });

  it("5 outcomes x 32 rows: one main batch (15) then one nutrient batch of exactly 2 statements", async () => {
    const outs: LookupOutcome[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await product();
      const f = facts(Array.from({ length: 40 }, (_, k) => unmapped(k)));
      outs.push(matched(p, f, matchFor(p, f)));
    }
    const w = failingBatch(99);
    const res = await persistLookupOutcomes(w.db, clock, outs);
    expect(w.sizes).toEqual([15, 2]);
    expect(await count("nutrition_nutrients")).toBeGreaterThanOrEqual(160);
    expect(res.every((r) => r.nutrientsWritten)).toBe(true);
    const c = countingDb(db);
    await persistLookupOutcomes(c.db, clock, outs); // lookups no longer in_progress: still idempotent
    expect(c.count()).toBe(1 + 15 + 2); // product check + main + nutrient batch (<= 2 nutrient statements)
  });

  it("nutrientRowsBatchStatements: exactly 2 statements for 5 x 32 rows, 0 for none, typed JSON values keep the CHECKs", async () => {
    expect(nutrientRowsBatchStatements(db, [])).toHaveLength(0);
    const groups = Array.from({ length: 5 }, () => {
      const f = facts();
      return { nutritionId: f.nutritionId as string, rows: observationsToNutrientRows(f.nutritionId, [
        obs("magnesium", { amount: 0.25, originalValue: 0.25, qualifier: "approximate", note: "n" }),
        obs("zinc", { state: "zero", amount: 0, originalValue: 0 }),
        obs("iron", { state: "unavailable", amount: null, unit: null, originalValue: null, sourceNutrientId: null, originalName: null, originalUnit: null }),
        ...Array.from({ length: 40 }, (_, k) => unmapped(k)),
      ]) };
    });
    expect(groups.every((g) => g.rows.length === 32)).toBe(true);
    expect(nutrientRowsBatchStatements(db, groups)).toHaveLength(2);
    for (const g of groups) {
      await insert("nutrition_records", nutritionRecordRow({ nid: g.nutritionId } as never));
    }
    const r = await db.batch(nutrientRowsBatchStatements(db, groups));
    expect(r[1]?.meta.changes).toBe(160);
    const row = await db.prepare("SELECT typeof(amount) a, typeof(original_value) v, qualifier, note FROM nutrition_nutrients WHERE nutrition_id = ?1 AND nutrient_key = 'magnesium'")
      .bind(groups[0]?.nutritionId).first<{ a: string; v: string; qualifier: string; note: string }>();
    expect(row).toEqual({ a: "real", v: "real", qualifier: "approximate", note: "n" });
    expect(() => nutrientRowsBatchStatements(db, [groups[0] as (typeof groups)[0], groups[0] as (typeof groups)[0]])).toThrow(/duplicate nutritionId/);
  });

  it("invalid observations drop only that record's nutrients; record + match persist", async () => {
    const p = await product();
    const f = facts([obs("magnesium"), obs("magnesium")]);
    const r1 = await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
    expect(r1[0]).toMatchObject({ status: "matched", matchWritten: true, nutrientsWritten: false });
    expect(await count("nutrition_records", "nutrition_id = ?1", f.nutritionId)).toBe(1);
    expect(await nrows(f.nutritionId)).toBe(0);
    const p2 = await product();
    const g = facts([{ ...obs("magnesium"), nutritionId: "usda_fdc:other" } as NutrientObservation]);
    const r2 = await persistLookupOutcomes(db, clock, [matched(p2, g, matchFor(p2, g))]);
    expect(r2[0]).toMatchObject({ matchWritten: true, nutrientsWritten: false });
    expect(await count("nutrition_records", "nutrition_id = ?1", g.nutritionId)).toBe(1);
    // a sibling with valid nutrients in the same call still writes its rows
    const p3 = await product();
    const p4 = await product();
    const bad = facts([obs("magnesium"), obs("magnesium")]);
    const good = facts([obs("magnesium")]);
    const r3 = await persistLookupOutcomes(db, clock, [matched(p3, bad, matchFor(p3, bad)), matched(p4, good, matchFor(p4, good))]);
    expect(r3.map((r) => r.nutrientsWritten)).toEqual([false, true]);
    expect(await nrows(good.nutritionId)).toBe(1);
  });

  it("N1: valid A then invalid/empty B sharing one nutritionId leaves no rows; both nutrientsWritten false; record persisted", async () => {
    for (const lastNutrients of [[obs("magnesium"), obs("magnesium")], []] as NutrientObservation[][]) {
      const p1 = await product();
      const p2 = await product();
      const a = facts([obs("magnesium"), obs("zinc", { amount: 2 })]);
      const b = { ...a, nutrients: lastNutrients, fetchedAt: (NOW + 5) as EpochMs } as NutritionFacts;
      const res = await persistLookupOutcomes(db, clock, [matched(p1, a, matchFor(p1, a)), matched(p2, b, matchFor(p2, b))]);
      expect(res.map((r) => r.nutrientsWritten)).toEqual([false, false]);
      expect(res.map((r) => r.matchWritten)).toEqual([true, true]);
      expect(await nrows(a.nutritionId)).toBe(0);
      expect(await count("nutrition_records", "nutrition_id = ?1", a.nutritionId)).toBe(1);
    }
  });

  it("N2: over the byte budget after shrinking, whole rows are dropped (unmapped first, highest key) and counted", () => {
    const groups = Array.from({ length: 50 }, (_, g) => {
      const nid = `usda_fdc:big${g}`;
      return { nutritionId: nid, rows: [
        { nutritionId: nid, nutrientKey: "magnesium", state: "present", amount: 1, unit: "mg", sourceNutrientId: "x", originalName: null, originalValue: 1, originalUnit: null, qualifier: null, note: null },
        ...Array.from({ length: 63 }, (_, k) => ({ nutritionId: nid, nutrientKey: `unmapped:usda_fdc:${String(k).padStart(2, "0")}`, state: "unmapped", amount: null, unit: null,
          sourceNutrientId: "\u{1F600}".repeat(40), originalName: null, originalValue: k, originalUnit: null, qualifier: null, note: null })),
      ] } as never;
    });
    const plan = planNutrientRowsBatch(db, groups);
    expect(plan.statements).toHaveLength(2);
    expect(plan.truncatedRows).toBeGreaterThan(0);
    expect(plan.plannedRows + plan.truncatedRows).toBe(3200);
    expect(plan.keptByNutritionId.get("usda_fdc:big0")).toBeGreaterThanOrEqual(1); // mapped rows are dropped last
  });

  it("N2: 5 records x 32 maximum-length multi-byte rows stay within 2 statements, numeric fields and keys intact", async () => {
    const long = (c: string, n: number) => c.repeat(n);
    const ids: string[] = [];
    const groups = Array.from({ length: 5 }, () => {
      const f = facts();
      ids.push(f.nutritionId as string);
      const rows = observationsToNutrientRows(f.nutritionId, [
        obs("magnesium", { amount: 0.25, originalValue: 0.25, originalName: long("\u00e9", 200), note: long("\u6f22", 200), sourceNutrientId: long("\u6f22", 80), originalUnit: long("\u00fc", 40) }),
        ...Array.from({ length: 31 }, (_, k) => ({ ...unmapped(k), originalName: long("\u6f22", 200), note: long("\u6f22", 200), sourceNutrientId: long("\u{1F600}", 40), originalUnit: long("\u6f22", 40) })),
      ]);
      return { nutritionId: f.nutritionId as string, rows };
    });
    const plan = planNutrientRowsBatch(db, groups);
    expect(plan.statements).toHaveLength(2);
    expect(plan.truncatedRows).toBe(0);
    expect(plan.plannedRows).toBe(160);
    for (const id of ids) await insert("nutrition_records", nutritionRecordRow({ nid: id } as never));
    const r = await db.batch(plan.statements);
    expect(r[1]?.meta.changes).toBe(160);
    expect(await nrows(ids[0] as string)).toBe(32);
    const m = await db.prepare("SELECT amount, original_value, unit, state, source_nutrient_id, note FROM nutrition_nutrients WHERE nutrition_id = ?1 AND nutrient_key = 'magnesium'")
      .bind(ids[0]).first<{ amount: number; original_value: number; unit: string; state: string; source_nutrient_id: string | null; note: string | null }>();
    expect(m).toMatchObject({ amount: 0.25, original_value: 0.25, unit: "mg", state: "present", note: null });
    expect(m?.source_nutrient_id).not.toBeNull(); // sourceNutrientId survives (at most clipped to 40 code points)
  });

  it("two outcomes sharing one nutritionId persist in one call; rows written once, both nutrientsWritten", async () => {
    const p1 = await product();
    const p2 = await product();
    const f = facts([obs("magnesium"), obs("protein", { amount: 51, unit: "g", originalValue: 51, originalUnit: "g" })]);
    const f2 = { ...f, nutrients: [obs("magnesium", { amount: 9 })] } as NutritionFacts;
    const w = failingBatch(99);
    const res = await persistLookupOutcomes(w.db, clock, [matched(p1, f, matchFor(p1, f)), matched(p2, f2, matchFor(p2, f2))]);
    expect(w.sizes).toHaveLength(2);
    expect(res.map((r) => r.nutrientsWritten)).toEqual([true, true]);
    expect(res.map((r) => r.matchWritten)).toEqual([true, true]);
    expect(await nrows(f.nutritionId)).toBe(1);
    const read = await readNutrientRows(db, f.nutritionId);
    expect(read.rows.find((r) => r.nutrientKey === "magnesium")?.amount).toBe(9);
  });
});

describe("readNutrientRowsMany", () => {
  it("merges, detects stale, falls back to legacy and chunks at 50", async () => {
    const p1 = await product();
    const p2 = await product();
    const p3 = await product();
    const fa = facts([obs("magnesium")]);
    const fb = facts([obs("zinc")]);
    const fc = facts();
    await persistLookupOutcomes(db, clock, [matched(p1, fa, matchFor(p1, fa)), matched(p2, fb, matchFor(p2, fb)), matched(p3, fc, matchFor(p3, fc))]);
    await db.prepare("UPDATE nutrition_records SET fetched_at = fetched_at + 5 WHERE nutrition_id = ?1").bind(fb.nutritionId).run();
    const ids = [fa.nutritionId, fb.nutritionId, fc.nutritionId, "usda_fdc:missing" as NutritionId];
    const c = countingDb(db);
    const many = await readNutrientRowsMany(c.db, ids);
    expect(c.count()).toBe(1);
    for (const id of ids) expect(many.get(id)).toEqual(await readNutrientRows(db, id));
    expect(many.get(fa.nutritionId)?.source).toBe("merged");
    expect(many.get(fb.nutritionId)).toMatchObject({ stale: true, source: "legacy_columns" });
    expect(many.get(fc.nutritionId)?.source).toBe("legacy_columns");
    expect(many.get("usda_fdc:missing" as NutritionId)).toEqual({ source: "legacy_columns", rows: [], stale: false });
    const c2 = countingDb(db);
    const big = Array.from({ length: 120 }, (_, i) => `usda_fdc:none${i}`);
    expect((await readNutrientRowsMany(c2.db, big)).size).toBe(120);
    expect(c2.count()).toBe(3);
    expect((await readNutrientRowsMany(db, [])).size).toBe(0);
  });
});

describe("readMetricInputs", () => {
  async function searchWith(status: string, n: number): Promise<{ sid: string; nids: NutritionId[] }> {
    const sid = uid("search");
    await insert("searches", {
      search_id: sid, search_key: uid("US|whey|1"), marketplace: "US", query_normalized: "whey", query_display: "whey", pages_requested: 1,
      status, listing_stage: "done", nutrition_stage: "running", requested_at: NOW, updated_at: NOW, page_coverage: "full", as_of: NOW, products_total: n, ...(status === "failed" ? { failure_code: "internal_error" } : {}),
    });
    const nids: NutritionId[] = [];
    for (let i = 0; i < n; i++) {
      const p = await product();
      await insert("search_products", { search_id: sid, position: i + 1, product_id: p, page: 1, position_on_page: i + 1, attribution: "single_page_request", snapshot_id: "s" });
      if (i % 2 === 0) {
        const f = facts(i === 0 ? [obs("magnesium")] : undefined);
        await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
        nids.push(f.nutritionId);
      }
    }
    return { sid, nids };
  }

  it("returns items, version, asOf and rows for matched records; null for unknown/queued/failed", async () => {
    const { sid, nids } = await searchWith("enriching", 6);
    const r = await readMetricInputs(db, sid);
    expect(r).not.toBeNull();
    expect(r?.asOf).toBe(NOW);
    expect(typeof r?.searchVersion).toBe("number");
    expect(r?.items.map((i) => i.membership.position)).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...(r?.rows.keys() ?? [])].sort()).toEqual([...nids].sort());
    expect(r?.rows.get(nids[0]!)?.rows.map((x) => x.nutrientKey)).toContain("magnesium");
    expect(await readMetricInputs(db, "search:nope")).toBeNull();
    for (const st of ["queued", "fetching", "failed"]) {
      const s = await searchWith(st, 0);
      expect(await readMetricInputs(db, s.sid)).toBeNull();
    }
  });

  it("truncated is false at exactly 100 products, true at 101 (items capped at 100)", async () => {
    const a = await searchWith("partial", 100);
    const r100 = await readMetricInputs(db, a.sid);
    expect(r100?.items).toHaveLength(100);
    expect(r100?.truncated).toBe(false);
    const b = await searchWith("partial", 101);
    const c = countingDb(db);
    const r101 = await readMetricInputs(c.db, b.sid);
    expect(r101?.items).toHaveLength(100);
    expect(r101?.truncated).toBe(true);
    expect(c.count()).toBeLessThanOrEqual(4);
  }, 15_000); // seeds 201 products (~2.3 s alone); exceeded the 5 s default under full-suite load

  it("uses <= 4 statements for 100 products and writes nothing", async () => {
    const { sid } = await searchWith("partial", 100);
    const before = await count("nutrition_nutrients");
    const c = countingDb(db);
    const r = await readMetricInputs(c.db, sid);
    expect(r?.items).toHaveLength(100);
    expect(r?.rows.size).toBe(50);
    expect(c.count()).toBeLessThanOrEqual(4);
    expect(await count("nutrition_nutrients")).toBe(before);
  });
});
