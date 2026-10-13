// M14 nutrition_nutrients repository against the local D1 (all migrations applied by the workers setup).
import { describe, expect, it } from "vitest";
import { nutrientRowStatements, readNutrientRows, writeNutrientRows, MAX_NUTRIENT_ROWS } from "../../../src/db/nutrient-rows";
import type { NutrientRow } from "../../../src/internal/nutrient-rows";
import evidence from "../../fixtures/m14-provider-evidence.json";
import { mapUsdaNutrients, rowsToDatums } from "../../../src/providers/nutrition/nutrient-map";
import { ENGINE_BUILT_INS, evaluate } from "../../../src/domain/metric-engine";
import { countingDb } from "../../../src/stages/statements";
import { count, db, insert, nutritionRecordRow, uid, NOW, type Row } from "./schema-helpers";

const row = (nid: string, o: Partial<NutrientRow> = {}): NutrientRow => ({
  nutritionId: nid, nutrientKey: "protein", state: "present", amount: 20, unit: "g", sourceNutrientId: "1003",
  originalName: "Protein", originalValue: 20, originalUnit: "g", qualifier: null, note: null, ...o,
});
async function record(cols: Row = {}): Promise<string> {
  const nid = uid("usda_fdc:n");
  await insert("nutrition_records", { ...nutritionRecordRow({ nid } as never), ...cols });
  return nid;
}
const dump = async (nid: string) =>
  (await db.prepare("SELECT * FROM nutrition_nutrients WHERE nutrition_id = ?1 ORDER BY nutrient_key").bind(nid).all()).results;

describe("writeNutrientRows / readNutrientRows", () => {
  it("writes several nutrients, reads them back from the table, in 1 batch and 1 read", async () => {
    const nid = await record({ protein_g: 99 }); // table row wins per key over the legacy column
    const rows = [
      row(nid),
      row(nid, { nutrientKey: "fat", state: "zero", amount: 0, originalValue: 0 }),
      row(nid, { nutrientKey: "sodium", state: "trace", amount: null, unit: null, originalValue: null }),
      row(nid, { nutrientKey: "unmapped:usda_fdc:1180", state: "unmapped", amount: null, unit: null, sourceNutrientId: "1180", originalName: "Choline", originalValue: 40, originalUnit: "mg", qualifier: "approximate" }),
    ];
    const c = countingDb(db);
    expect(await writeNutrientRows(c.db, nid, rows)).toEqual({ written: 4 });
    const w = c.count();
    expect(w).toBe(2); // 1 DELETE + 1 INSERT (4 rows)
    const r = await readNutrientRows(c.db, nid);
    expect(c.count() - w).toBe(1);
    expect(r.source).toBe("table");
    expect(r.rows.map((x) => x.nutrientKey)).toEqual(["fat", "protein", "sodium", "unmapped:usda_fdc:1180"]);
    expect(r.rows.find((x) => x.nutrientKey === "protein")).toEqual(rows[0]);
    expect(r.rows.find((x) => x.nutrientKey === "unmapped:usda_fdc:1180")).toEqual(rows[3]);
  });

  it("is idempotent and replaces the full set", async () => {
    const nid = await record();
    await writeNutrientRows(db, nid, [row(nid), row(nid, { nutrientKey: "fat" , amount: 3, originalValue: 3 })]);
    const first = await dump(nid);
    await writeNutrientRows(db, nid, [row(nid), row(nid, { nutrientKey: "fat", amount: 3, originalValue: 3 })]);
    expect(await dump(nid)).toEqual(first);
    await writeNutrientRows(db, nid, [row(nid, { nutrientKey: "fiber", amount: 2, originalValue: 2 })]);
    expect((await dump(nid)).map((r) => r["nutrient_key"])).toEqual(["fiber"]);
    expect(await writeNutrientRows(db, nid, [])).toEqual({ written: 0 });
    expect(await count("nutrition_nutrients", "nutrition_id = ?1", nid)).toBe(0);
  });

  it("does not touch other nutrition_ids", async () => {
    const a = await record();
    const b = await record();
    await writeNutrientRows(db, a, [row(a)]);
    await writeNutrientRows(db, b, [row(b)]);
    await writeNutrientRows(db, a, []);
    expect(await count("nutrition_nutrients", "nutrition_id = ?1", b)).toBe(1);
  });

  it("writes 64 rows in at most 1 DELETE + 8 INSERT statements within the parameter limit; rejects 65", async () => {
    const nid = await record();
    const keys = Array.from({ length: MAX_NUTRIENT_ROWS }, (_, i) => `unmapped:off:n${i}`);
    const rows = keys.map((k) => row(nid, { nutrientKey: k as never, state: "unmapped", amount: null, unit: null }));
    let batched = 0;
    const spy = new Proxy(db, { get: (t, p) => p === "batch" ? (s: unknown[]) => { batched = s.length; return t.batch(s as never); } : (t as never)[p] });
    await writeNutrientRows(spy, nid, rows);
    expect(batched).toBe(9);
    expect(await count("nutrition_nutrients", "nutrition_id = ?1", nid)).toBe(64);
    await expect(writeNutrientRows(db, nid, [...rows, row(nid, { nutrientKey: "unmapped:off:x" as never, state: "unmapped", amount: null, unit: null })]))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(await count("nutrition_nutrients", "nutrition_id = ?1", nid)).toBe(64);
  });

  it("validates before sending anything and leaves existing rows intact", async () => {
    const nid = await record();
    await writeNutrientRows(db, nid, [row(nid)]);
    const before = await dump(nid);
    const other = await record();
    const bads: NutrientRow[][] = [
      [row(other)], // nutritionId differs
      [row(nid), row(nid)], // duplicate key
      [row(nid, { amount: 0 })], // present with 0
      [row(nid, { amount: -1 })],
      [row(nid, { unit: "mg" })], // unit mismatch for protein (canonical g)
      [row(nid, { state: "zero", amount: 1 })],
      [row(nid, { state: "trace", amount: 1 })],
      [row(nid, { state: "unavailable", unit: "g", amount: null })],
      [row(nid, { nutrientKey: "not_a_nutrient" as never })],
      [row(nid, { nutrientKey: "unmapped:a:1", state: "present" })],
      [row(nid, { state: "unmapped" })],
      [row(nid, { originalValue: -1 })],
      [row(nid, { note: "x".repeat(201) })],
      [row(nid, { nutrientKey: "Protein" as never })],
    ];
    for (const b of bads) await expect(writeNutrientRows(db, nid, b)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await dump(nid)).toEqual(before);
  });

  it("rejects non-finite, huge and empty-suffix unmapped input before sending", async () => {
    const nid = await record();
    for (const b of [
      [row(nid, { amount: Number.POSITIVE_INFINITY })], [row(nid, { amount: Number.NaN })], [row(nid, { amount: 1e300 })],
      [row(nid, { originalValue: Number.NaN })],
      [row(nid, { nutrientKey: "unmapped:" as never, state: "unmapped", amount: null, unit: null })],
    ]) await expect(writeNutrientRows(db, nid, b)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("partial table set merges with the legacy columns (table wins per key)", async () => {
    const nid = await record({ protein_g: 10, fat_g: 4 });
    await writeNutrientRows(db, nid, [
      row(nid, { nutrientKey: "potassium", amount: 300, unit: "mg", originalValue: 300 }),
      row(nid, { nutrientKey: "fat", amount: 5, originalValue: 5 }),
    ]);
    const r = await readNutrientRows(db, nid);
    expect(r.source).toBe("merged");
    expect(r.stale).toBe(false);
    expect(r.rows.map((x) => [x.nutrientKey, x.amount])).toEqual([["fat", 5], ["potassium", 300], ["protein", 10]]);
    const onlyTable = await record();
    await writeNutrientRows(db, onlyTable, [row(onlyTable)]);
    expect((await readNutrientRows(db, onlyTable)).source).toBe("table");
  });

  it("table rows go stale when the parent record is refreshed in place: legacy values are returned", async () => {
    const nid = await record({ protein_g: 10 });
    await writeNutrientRows(db, nid, [row(nid, { amount: 99, originalValue: 99 })]);
    expect((await readNutrientRows(db, nid)).rows[0]?.amount).toBe(99);
    await db.prepare("UPDATE nutrition_records SET protein_g = 7, fetched_at = ?2 WHERE nutrition_id = ?1").bind(nid, NOW + 100).run();
    const r = await readNutrientRows(db, nid);
    expect(r.source).toBe("legacy_columns");
    expect(r.stale).toBe(true);
    expect(r.rows.map((x) => [x.nutrientKey, x.amount])).toEqual([["protein", 7]]);
    // rewriting against the refreshed parent makes the set fresh again
    await writeNutrientRows(db, nid, [row(nid, { amount: 8, originalValue: 8 })]);
    expect(await readNutrientRows(db, nid)).toMatchObject({ source: "table", stale: false });
  });

  it("nutrientRowStatements can share a batch with the record upsert", async () => {
    const nid = await record({ protein_g: 1 });
    await db.batch([
      db.prepare("UPDATE nutrition_records SET fetched_at = ?2 WHERE nutrition_id = ?1").bind(nid, NOW + 5),
      ...nutrientRowStatements(db, nid, [row(nid, { amount: 12, originalValue: 12 })]),
    ]);
    expect(await readNutrientRows(db, nid)).toMatchObject({ source: "table", stale: false, rows: [{ amount: 12 }] });
  });

  it("an invalid state may carry a negative original value", async () => {
    const nid = await record();
    await writeNutrientRows(db, nid, [row(nid, { state: "invalid", amount: null, unit: null, originalValue: -2, note: "negative" })]);
    expect((await readNutrientRows(db, nid)).rows[0]).toMatchObject({ state: "invalid", originalValue: -2, amount: null });
  });

  it("a missing parent record fails with a permanent constraint error and writes nothing", async () => {
    const ghost = uid("usda_fdc:ghost");
    await expect(writeNutrientRows(db, ghost, [row(ghost)])).rejects.toMatchObject({ name: "DbError", code: "constraint" });
    expect(await count("nutrition_nutrients", "nutrition_id = ?1", ghost)).toBe(0);
  });

  it("falls back to the legacy columns when no table rows exist (NULL = no row, 0 = zero)", async () => {
    const nid = await record({ protein_g: 25, calories_kcal: 0, fat_g: 3.5, sodium_mg: 140, sugar_g: 0 });
    const r = await readNutrientRows(db, nid);
    expect(r.source).toBe("legacy_columns");
    expect(r.stale).toBe(false);
    expect(r.rows.map((x) => [x.nutrientKey, x.state, x.amount, x.unit])).toEqual([
      ["protein", "present", 25, "g"], ["energy", "zero", 0, "kcal"], ["fat", "present", 3.5, "g"], ["sugar", "zero", 0, "g"],
      ["sodium", "present", 140, "mg"],
    ]);
    expect(r.rows.every((x) => x.nutritionId === nid && x.originalName === null && x.note === null)).toBe(true);
    const empty = await record();
    expect(await readNutrientRows(db, empty)).toEqual({ source: "legacy_columns", rows: [], stale: false });
    expect(await readNutrientRows(db, uid("usda_fdc:none"))).toEqual({ source: "legacy_columns", rows: [], stale: false });
  });

  it("legacy compat when 0003 data is added next to an old record: legacy columns are left unchanged", async () => {
    const nid = await record({ protein_g: 10 });
    await writeNutrientRows(db, nid, [row(nid, { nutrientKey: "potassium", amount: 300, unit: "mg", originalValue: 300 })]);
    const rec = await db.prepare("SELECT protein_g, fetched_at FROM nutrition_records WHERE nutrition_id=?1").bind(nid).first();
    expect(rec).toEqual({ protein_g: 10, fetched_at: NOW });
  });
});

describe("integration: provider payload -> mapper -> D1 -> reader -> datums -> metric engine", () => {
  const packaging = { netMassG: null, netVolumeMl: null, netVerification: "unverified", packCount: null, packCountVerified: false, perPackageScope: "unknown" } as const;
  it("Foundation spinach: magnesium/sodium and potassium/calorie survive the round trip", async () => {
    const food = evidence.usda.find((f) => f.dataType === "Foundation");
    if (food === undefined) throw new Error("fixture missing");
    const nid = await record();
    const mapped = mapUsdaNutrients(food.foodNutrients, { nutritionId: nid });
    await writeNutrientRows(db, nid, mapped);
    const read = await readNutrientRows(db, nid);
    expect(read.stale).toBe(false);
    const datums = rowsToDatums(read.rows, { kind: "per_100g" }, "usda_fdc", NOW as never, "verified");
    const item = { id: nid, data: datums, packaging, price: null };
    const mgNa = evaluate(ENGINE_BUILT_INS.magnesium_per_sodium, item);
    expect(mgNa.status).toBe("computable");
    if (mgNa.status === "computable") expect(mgNa.value).toBeCloseTo(92.9 / 111, 10);
    const kCal = evaluate(ENGINE_BUILT_INS.potassium_per_calorie, item);
    expect(kCal.status).toBe("computable");
    if (kCal.status === "computable") expect(kCal.value).toBeCloseTo(582 / 26.6, 10);
    // folate total (1177) is unmapped, so folate is NOT available to a metric
    expect(evaluate({ ...ENGINE_BUILT_INS.magnesium_per_sodium, id: "folate_per_sodium", numerator: { op: "nutrient", id: "folate" } }, item).status).toBe("insufficient_data");
  });
  it("the same record refreshed after the table write reads as stale and the engine falls back to legacy columns only", async () => {
    const nid = await record({ protein_g: 10, calories_kcal: 100, fetched_at: NOW });
    await writeNutrientRows(db, nid, [row(nid, { nutrientKey: "magnesium", amount: 50, unit: "mg", originalUnit: "mg" })]);
    await db.prepare("UPDATE nutrition_records SET fetched_at = ?1 WHERE nutrition_id = ?2").bind(NOW + 1000, nid).run();
    const read = await readNutrientRows(db, nid);
    expect(read.stale).toBe(true);
    expect(read.rows.some((r) => r.nutrientKey === "magnesium")).toBe(false);
  });
});
