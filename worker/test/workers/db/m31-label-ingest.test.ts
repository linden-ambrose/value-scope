// M31: bundle v1 / v2 (source_key), count servings and readLabelSourceKeys on the local migrated D1. SYNTHETIC fixtures, no network.
import { beforeEach, describe, expect, it } from "vitest";
import { DbError } from "../../../src/db/core";
import { readLabelSourceKeys } from "../../../src/db/label-evidence";
import { ingestLabelBundle, labelNutritionId, LABEL_BUNDLE_SCHEMA_V2, parseLabelBundle, planLabelProduct } from "../../../src/db/label-ingest";
import type { BundleProduct } from "../../../src/db/label-ingest";
import { rawDb } from "../http/http-fixtures";
import { addProduct, clock, labelDump, P, resetM29 } from "../http/m29-fixtures";
import { C, COUNT_IDS, countBundle, KEY, v2 } from "../http/m31-fixtures";

beforeEach(async () => {
  await resetM29();
  for (const id of COUNT_IDS) await addProduct(id, 1000, null);
});

const rec = async (pid: string) =>
  rawDb.prepare("SELECT serving_amount, serving_unit, serving_household_text, pieces_per_serving, servings_per_package, basis_kind FROM nutrition_records WHERE nutrition_id = ?1")
    .bind(labelNutritionId(pid)).first<Record<string, unknown>>();
const keyOf = async (pid: string) => (await rawDb.prepare("SELECT source_key FROM label_evidence WHERE product_id = ?1").bind(pid).first<{ source_key: string | null }>())?.source_key;

describe("count servings (TS ingest)", () => {
  it("'<n> <form>' with no amount => serving_amount n, unit 'piece', household text kept; anything else unchanged", async () => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    const base = { pieces_per_serving: null, servings_per_package: null, basis_kind: "per_serving" };
    expect(await rec(C(1))).toEqual({ ...base, serving_amount: 2, serving_unit: "piece", serving_household_text: "2 Capsules" });
    expect(await rec(C(2))).toEqual({ ...base, serving_amount: 1, serving_unit: "piece", serving_household_text: "1 tablet" });
    expect(await rec(C(3))).toEqual({ ...base, serving_amount: 1, serving_unit: "piece", serving_household_text: "1 Softgel" });
    expect(await rec(C(4))).toEqual({ ...base, serving_amount: null, serving_unit: null, serving_household_text: "2-3 tablets" });
    expect(await rec(C(5))).toEqual({ ...base, serving_amount: 1.2, serving_unit: "g", serving_household_text: "2 capsules (1.2 g)" });
    expect(await rec(C(6))).toEqual({ ...base, serving_amount: null, serving_unit: null, serving_household_text: "two tablets" });
    expect(await rec(C(7))).toEqual({ ...base, serving_amount: 3, serving_unit: "piece", serving_household_text: "3 gummies" });
  });

  const plan = (serving: BundleProduct["serving"]) => {
    const p = countBundle().products[0] as unknown as BundleProduct;
    return planLabelProduct(parseLabelBundle({ ...countBundle(), products: [{ ...p, serving }] }).products[0] as BundleProduct).record;
  };
  it.each<[string, number | null, string | null, number | null, string | null]>([
    ["2 capsules", null, null, 2, "piece"],
    ["1 Softgel", null, null, 1, "piece"],
    ["3 gummies", null, null, 3, "piece"],
    ["1 scoop", null, null, null, null],
    ["2 capsules (1.2 g)", null, null, null, null],
    ["2 capsules (1.2 g)", 1.2, "g", 1.2, "g"], // existing g path
    ["2 capsules", 1.2, "g", 1.2, "g"], // a stated amount always wins
    ["2 capsules", 3, "bogus", null, null], // amount with an unknown unit: unchanged (no count fallback)
    ["two tablets", null, null, null, null],
    ["0 capsules", null, null, null, null],
    ["2-3 tablets", null, null, null, null],
  ])("%j amount=%j unit=%j => %j %j", (hh, amount, unit, wantAmount, wantUnit) => {
    const r = plan({ amount, unit, household_text: hh, servings_per_container: null });
    expect(r).toMatchObject({ basisKind: "per_serving", servingAmount: wantAmount, servingUnit: wantUnit, householdText: hh });
  });
});

describe("bundle v1 / v2 source_key", () => {
  it("v1 stores source_key NULL; v2 stores the per-product key", async () => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    for (const id of COUNT_IDS) expect(await keyOf(id)).toBeNull();
    const r = await ingestLabelBundle(rawDb, clock, v2());
    expect(r).toMatchObject({ products: COUNT_IDS.length, written: COUNT_IDS.length, unchanged: 0 });
    for (const [i, id] of COUNT_IDS.entries()) expect(await keyOf(id)).toBe(KEY(i + 1));
    expect(parseLabelBundle(v2()).schema).toBe(LABEL_BUNDLE_SCHEMA_V2);
  });

  it("identical v2 bundle: no writes; a changed key is stored", async () => {
    await ingestLabelBundle(rawDb, clock, v2());
    const before = await labelDump();
    expect(await ingestLabelBundle(rawDb, clock, v2())).toMatchObject({ written: 0, unchanged: COUNT_IDS.length });
    expect(await labelDump()).toEqual(before);
    const b = v2();
    b.products[1]!["source_key"] = "f".repeat(64);
    // whole-bundle hash changes, so every product is rewritten with the new hash; values are identical except C2's key
    await ingestLabelBundle(rawDb, clock, b);
    expect(await keyOf(C(2))).toBe("f".repeat(64));
    expect(await keyOf(C(1))).toBe(KEY(1));
  });

  it.each<[string, (b: ReturnType<typeof v2>) => void]>([
    ["missing source_key in v2", (b) => { delete b.products[0]!["source_key"]; }],
    ["null source_key", (b) => { b.products[0]!["source_key"] = null; }],
    ["uppercase hex", (b) => { b.products[0]!["source_key"] = "A".repeat(64); }],
    ["63 chars", (b) => { b.products[0]!["source_key"] = "a".repeat(63); }],
    ["65 chars", (b) => { b.products[0]!["source_key"] = "a".repeat(65); }],
    ["non-hex", (b) => { b.products[0]!["source_key"] = "g".repeat(64); }],
    ["number", (b) => { b.products[0]!["source_key"] = 1; }],
    ["v1 schema with a source_key", (b) => { b["schema"] = "valuescope.label_ingest.v1"; }],
    ["unknown schema v3", (b) => { b["schema"] = "valuescope.label_ingest.v3"; }],
  ])("rejects %s; nothing written", async (_n, mutate) => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    const before = await labelDump();
    const b = v2();
    mutate(b);
    await expect(ingestLabelBundle(rawDb, clock, b)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await labelDump()).toEqual(before);
  });
});

describe("readLabelSourceKeys", () => {
  it("returns key + state for ids with evidence; absent ids are absent; duplicates ok; > chunk size ids", async () => {
    await ingestLabelBundle(rawDb, clock, v2());
    const ids = [...Array.from({ length: 150 }, (_, i) => `asin:US:NOPE${i}`), ...COUNT_IDS, C(1)];
    const m = await readLabelSourceKeys(rawDb, ids);
    expect([...m.keys()].sort()).toEqual([...COUNT_IDS].sort());
    expect(m.get(C(1))).toEqual({ sourceKey: KEY(1), state: "label_usable" });
    expect(m.has("asin:US:NOPE0")).toBe(false);
    expect((await readLabelSourceKeys(rawDb, [])).size).toBe(0);
  });

  it("v1 rows read as sourceKey null; state is the stored state", async () => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    await rawDb.prepare("UPDATE label_evidence SET state = 'label_unusable' WHERE product_id = ?1").bind(C(2)).run();
    const m = await readLabelSourceKeys(rawDb, [C(1), C(2), P(1)]);
    expect(m.get(C(1))).toEqual({ sourceKey: null, state: "label_usable" });
    expect(m.get(C(2))).toEqual({ sourceKey: null, state: "label_unusable" });
    expect(m.has(P(1))).toBe(false);
  });

  it("is read-only and rejects invalid input", async () => {
    await ingestLabelBundle(rawDb, clock, v2());
    const before = await labelDump();
    await readLabelSourceKeys(rawDb, COUNT_IDS);
    expect(await labelDump()).toEqual(before);
    await expect(readLabelSourceKeys(rawDb, [""])).rejects.toBeInstanceOf(DbError);
    await expect(readLabelSourceKeys(rawDb, [1 as unknown as string])).rejects.toMatchObject({ code: "invalid_input" });
    await expect(readLabelSourceKeys(rawDb, "x" as unknown as string[])).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("migration 0005 source_key CHECK", () => {
  it("accepts NULL / 64 lowercase hex, rejects anything else", async () => {
    await ingestLabelBundle(rawDb, clock, countBundle());
    const set = (v: unknown) => rawDb.prepare("UPDATE label_evidence SET source_key = ?1 WHERE product_id = ?2").bind(v, C(1)).run();
    await expect(set("a".repeat(64))).resolves.toBeTruthy();
    await expect(set(null)).resolves.toBeTruthy();
    for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "z".repeat(64), ""]) await expect(set(bad)).rejects.toThrow(/CHECK/);
  });
});
