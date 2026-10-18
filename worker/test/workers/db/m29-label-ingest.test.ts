// M29: label bundle -> D1 (db/label-ingest.ts) on the local migrated D1. SYNTHETIC fixture bundle, no network.
import { beforeEach, describe, expect, it } from "vitest";
import { DbError } from "../../../src/db/core";
import { ingestLabelBundle, labelNutritionId, parseLabelBundle } from "../../../src/db/label-ingest";
import { readNutrientRows } from "../../../src/db/nutrient-rows";
import { rawDb } from "../http/http-fixtures";
import { addProduct, addProviderMatches, bundle, clock, counts, labelDump, LABEL_IDS, LEGACY, P, resetM29, USDA_ONLY } from "../http/m29-fixtures";

beforeEach(async () => {
  await resetM29();
  for (const id of [...LABEL_IDS, USDA_ONLY, LEGACY]) await addProduct(id, 1000, 500);
  await addProviderMatches();
});

const evidence = async (pid: string) =>
  rawDb.prepare("SELECT * FROM label_evidence WHERE product_id = ?1").bind(pid).first<Record<string, unknown>>();
const row = async (pid: string, key: string) =>
  rawDb.prepare("SELECT * FROM nutrition_nutrients WHERE nutrition_id = ?1 AND nutrient_key = ?2").bind(labelNutritionId(pid), key).first<Record<string, unknown>>();

describe("ingestLabelBundle: writes", () => {
  it("one evidence row per product; label records only with image + OCR; provider rows and matches untouched", async () => {
    const before = await rawDb.prepare("SELECT * FROM nutrition_records WHERE source <> 'label_extraction' ORDER BY nutrition_id").all();
    const beforeRows = await rawDb.prepare("SELECT * FROM nutrition_nutrients ORDER BY nutrition_id, nutrient_key").all();
    const beforeMatches = await rawDb.prepare("SELECT * FROM nutrition_matches ORDER BY product_id").all();
    const r = await ingestLabelBundle(rawDb, clock, bundle());
    expect(r).toMatchObject({ products: 9, written: 9, unchanged: 0 });
    expect(r.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await counts())["label_evidence"]).toBe(9);
    const recs = (await rawDb.prepare("SELECT nutrition_id FROM nutrition_records WHERE source = 'label_extraction' ORDER BY nutrition_id").all<{ nutrition_id: string }>()).results;
    expect(recs.map((x) => x.nutrition_id)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => labelNutritionId(P(n)))); // P8 no image, P9 no OCR
    expect((await rawDb.prepare("SELECT * FROM nutrition_records WHERE source <> 'label_extraction' ORDER BY nutrition_id").all()).results).toEqual(before.results);
    expect((await rawDb.prepare("SELECT * FROM nutrition_nutrients WHERE nutrition_id NOT LIKE 'label_extraction:%' ORDER BY nutrition_id, nutrient_key").all()).results).toEqual(beforeRows.results);
    expect((await rawDb.prepare("SELECT * FROM nutrition_matches ORDER BY product_id").all()).results).toEqual(beforeMatches.results);
  });

  it("label record provenance: OCR/ocr model/pipeline version, no image URL, unconfirmed, servings_per_package NULL, bundle hash", async () => {
    const r = await ingestLabelBundle(rawDb, clock, bundle());
    const rec = await rawDb.prepare("SELECT * FROM nutrition_records WHERE nutrition_id = ?1").bind(labelNutritionId(P(1))).first<Record<string, unknown>>();
    expect(rec).toMatchObject({
      source: "label_extraction", source_ref: P(1), basis_kind: "per_serving", basis_issue: null, serving_amount: 30, serving_unit: "g",
      serving_household_text: "1 scoop", servings_per_package: null, label_source_kind: "label_image_ocr", label_image_url: null,
      extraction_method: "ocr", extraction_model: "PP-OCRv4_mobile_det+PP-OCRv4_mobile_rec", extraction_version: "m29-synthetic-1",
      label_confirmation: "none", payload_hash: r.bundleHash, protein_g: 10, calories_kcal: 200, sodium_mg: 160, fiber_g: null, gtin: null,
    });
    const ev = await evidence(P(1));
    expect(ev).toMatchObject({
      nutrition_id: labelNutritionId(P(1)), state: "label_usable", reasons_json: "[]", warnings_json: '["variant_discrepancy:flavor"]',
      image_index: 1, crop_kind: "panel", crop_box_json: "[10,20,610,900]", ocr_engine: "paddle", ocr_reads: 2, bundle_hash: r.bundleHash,
      pipeline_version: "m29-synthetic-1",
    });
    expect(String(ev?.["image_sha256"])).toMatch(/^[0-9a-f]{64}$/);
    // OCR row flags, dv and the mapping decision survive in rows_json (label order)
    const meta = JSON.parse(String(ev?.["rows_json"])) as { name: string; key: string | null; flags: string[]; dv_percent: number | null; trusted: boolean }[];
    expect(meta.find((m) => m.name === "Iron")).toMatchObject({ key: "iron", trusted: false, flags: ["ocr_disagreement"] });
    expect(meta.find((m) => m.name === "Magnesium")).toMatchObject({ key: "magnesium", dv_percent: 19 });
    expect(meta.find((m) => m.name === "Vitamin A")?.key).toBe("unmapped:label_extraction:vitamin_a");
  });

  it("row mapping: trusted present (canonical units), trace for '<', untrusted unavailable, bare Vitamin A unmapped, IU invalid, hint mismatch unmapped, duplicates fail closed", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    expect(await row(P(1), "selenium")).toMatchObject({ state: "present", amount: 20, unit: "ug", original_name: "Selenium", original_value: 20, original_unit: "mcg" });
    expect(await row(P(1), "magnesium")).toMatchObject({ state: "present", amount: 80, unit: "mg" });
    expect(await row(P(1), "fiber")).toMatchObject({ state: "trace", amount: null, unit: null, original_value: 1, note: "label_upper_bound" });
    expect(await row(P(1), "iron")).toMatchObject({ state: "unavailable", amount: null, original_value: 2, original_unit: "mg", note: "label_withheld:disputed" });
    expect(await row(P(1), "vitamin_a")).toBeNull();
    expect(await row(P(1), "unmapped:label_extraction:vitamin_a")).toMatchObject({ state: "unmapped", original_name: "Vitamin A", original_value: 90, note: "label_unmapped" });
    expect(await row(P(3), "sodium")).toMatchObject({ state: "zero", amount: 0, unit: "mg" });
    expect(await row(P(4), "potassium")).toMatchObject({ state: "invalid", amount: null, original_unit: "IU", note: "unit_not_convertible:iu" });
    expect(await row(P(4), "copper")).toBeNull(); // Python hint 'manganese' disagrees with TS 'copper' => never trusted
    expect(await row(P(4), "manganese")).toBeNull();
    expect(await row(P(4), "unmapped:label_extraction:copper")).toMatchObject({ state: "unmapped", note: "label_hint_mismatch:manganese" });
    expect(await row(P(5), "magnesium")).toMatchObject({ state: "unavailable", amount: null, note: "label_duplicate" });
    expect(await row(P(2), "thiamin")).toMatchObject({ state: "present", amount: 0.3, unit: "mg" });
    // readers see table rows only for label records (legacy columns mirror them, never add)
    const read = await readNutrientRows(rawDb, labelNutritionId(P(1)));
    expect(read.stale).toBe(false);
    expect(read.rows.find((x) => x.nutrientKey === "fiber")?.state).toBe("trace");
  });

  it("eligibility: all-untrusted label_usable is stored label_unusable + no_safe_nutrients; other states kept with reasons", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    expect(await evidence(P(6))).toMatchObject({ state: "label_unusable", reasons_json: '["no_safe_nutrients"]' });
    expect(await evidence(P(7))).toMatchObject({ state: "label_unusable", reasons_json: '["panel_ambiguity"]', nutrition_id: labelNutritionId(P(7)) });
    expect(await evidence(P(8))).toMatchObject({ state: "no_label", nutrition_id: null, image_sha256: null, ocr_engine: null });
    expect(await evidence(P(9))).toMatchObject({ state: "extraction_unavailable", nutrition_id: null, ocr_engine: null, image_index: 9 });
    for (const n of [1, 2, 3, 4, 5]) expect((await evidence(P(n)))?.["state"]).toBe("label_usable");
  });
});

describe("ingestLabelBundle: exporter shapes", () => {
  it("dual-column labels: a per-container (basis null) column of the same nutrient does not make the per-serving value a duplicate", async () => {
    const b = bundle();
    const rows = b.products[1]!["rows"] as Record<string, unknown>[];
    rows.push({ ...rows[0], amount: 1000, basis: null }, { ...rows[3], amount: 1000, basis: null }); // Calories / Magnesium per container
    (b.products[1]!["image"] as Record<string, unknown>)["crop_kind"] = ""; // the exporter may emit an empty crop kind
    await ingestLabelBundle(rawDb, clock, b);
    expect(await row(P(2), "energy")).toMatchObject({ state: "present", amount: 100 });
    expect(await row(P(2), "magnesium")).toMatchObject({ state: "present", amount: 100 });
    const meta = JSON.parse(String((await evidence(P(2)))?.["rows_json"])) as { key: string | null; resolved: string | null; basis: string | null }[];
    expect(meta.filter((m) => m.basis === null).map((m) => [m.key, m.resolved])).toEqual([[null, "energy"], [null, "magnesium"]]);
    // two per-serving rows still fail closed (P5)
    expect(await row(P(5), "magnesium")).toMatchObject({ state: "unavailable", note: "label_duplicate" });
  });
});

describe("ingestLabelBundle: idempotence and replacement", () => {
  it("re-importing the identical bundle writes nothing (row counts and every stored value unchanged)", async () => {
    const first = await ingestLabelBundle(rawDb, { now: () => clock.now() }, bundle());
    const dump = await labelDump();
    const c = await counts();
    const again = await ingestLabelBundle(rawDb, { now: () => (clock.now() + 5000) as never }, bundle());
    expect(again).toEqual({ bundleHash: first.bundleHash, products: 9, written: 0, unchanged: 9 });
    expect(await counts()).toEqual(c);
    expect(await labelDump()).toEqual(dump); // ingested_at / fetched_at unchanged too
  });

  it("key order does not change the hash (canonical JSON)", async () => {
    const a = await ingestLabelBundle(rawDb, clock, bundle());
    const b = bundle();
    const reordered = Object.fromEntries(Object.entries(b).reverse());
    expect((await ingestLabelBundle(rawDb, clock, reordered)).written).toBe(0);
    expect(a.written).toBe(9);
  });

  it("a changed bundle replaces the product's label rows atomically; a product losing its image loses its label record", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    const b = bundle();
    const p2 = b.products[1] as { rows: { name: string; amount: number }[] };
    p2.rows = p2.rows.filter((x) => x.name !== "Thiamin");
    (p2.rows.find((x) => x.name === "Magnesium") as { amount: number }).amount = 120;
    const p1 = b.products[0] as Record<string, unknown>;
    Object.assign(p1, { state: "no_label", image: null, ocr: null, rows: [], warnings: [] });
    const r = await ingestLabelBundle(rawDb, { now: () => (clock.now() + 1000) as never }, b);
    expect(r.written).toBe(9); // the bundle hash changed for every product of the bundle
    expect(await row(P(2), "magnesium")).toMatchObject({ amount: 120 });
    expect(await row(P(2), "thiamin")).toBeNull();
    expect(await evidence(P(1))).toMatchObject({ state: "no_label", nutrition_id: null });
    expect(await rawDb.prepare("SELECT 1 FROM nutrition_records WHERE nutrition_id = ?1").bind(labelNutritionId(P(1))).first()).toBeNull();
    expect((await rawDb.prepare("SELECT COUNT(*) AS n FROM nutrition_nutrients WHERE nutrition_id = ?1").bind(labelNutritionId(P(1))).first<{ n: number }>())?.n).toBe(0);
    const read = await readNutrientRows(rawDb, labelNutritionId(P(2)));
    expect(read.stale).toBe(false);
  });
});

describe("ingestLabelBundle: rejection writes nothing", () => {
  const corrupt: [string, (b: ReturnType<typeof bundle>) => unknown][] = [
    ["unknown top-level key", (b) => ({ ...b, extra: 1 })],
    ["wrong schema", (b) => ({ ...b, schema: "valuescope.label_ingest.v2" })],
    ["verified true", (b) => { b.products[2]!["verified"] = true; return b; }],
    ["offer linked", (b) => { b.products[2]!["offer_link"] = "linked"; return b; }],
    ["unknown product key", (b) => { b.products[3]!["url"] = "https://x"; return b; }],
    ["unknown row key", (b) => { (b.products[0]!["rows"] as Record<string, unknown>[])[0]!["original_text"] = "Calories 200"; return b; }],
    ["negative amount", (b) => { (b.products[0]!["rows"] as Record<string, unknown>[])[0]!["amount"] = -1; return b; }],
    ["bad state", (b) => { b.products[0]!["state"] = "usable"; return b; }],
    ["bad sha", (b) => { (b.products[0]!["image"] as Record<string, unknown>)["image_sha256"] = "ABC"; return b; }],
    ["reads out of range", (b) => { (b.products[0]!["ocr"] as Record<string, unknown>)["reads"] = 5; return b; }],
    ["unsorted products", (b) => ({ ...b, products: [...b.products].reverse() })],
    ["duplicate product", (b) => ({ ...b, products: [b.products[0], b.products[0]] })],
    ["unsorted reasons", (b) => { b.products[6]!["reasons"] = ["z", "a"]; return b; }],
    ["too long name", (b) => { (b.products[0]!["rows"] as Record<string, unknown>[])[0]!["name"] = "x".repeat(201); return b; }],
    ["NaN serving", (b) => { (b.products[0]!["serving"] as Record<string, unknown>)["amount"] = Number.NaN; return b; }],
    ["not an object", () => "nope"],
    ["null", () => null],
  ];
  it.each(corrupt)("%s => invalid_input, nothing written", async (_name, mutate) => {
    const before = await labelDump();
    const err = await ingestLabelBundle(rawDb, clock, mutate(bundle())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbError);
    expect((err as DbError).code).toBe("invalid_input");
    expect(await labelDump()).toEqual(before);
  });

  it("an unknown product_id rejects the whole bundle (nothing written, also not for known products)", async () => {
    const b = bundle();
    const extra = JSON.parse(JSON.stringify(b.products[8])) as Record<string, unknown>;
    extra["product_id"] = "asin:US:B0ZZZZZZZZ";
    b.products.push(extra);
    const err = await ingestLabelBundle(rawDb, clock, b).catch((e: unknown) => e);
    expect((err as DbError).code).toBe("invalid_input");
    expect((await counts())["label_evidence"]).toBe(0);
  });

  it("a corrupt re-import after a good one leaves the good state byte-identical", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    const before = await labelDump();
    const b = bundle();
    (b.products[4]!["rows"] as Record<string, unknown>[])[0]!["comparator"] = "greater_than";
    await expect(ingestLabelBundle(rawDb, clock, b)).rejects.toBeInstanceOf(DbError);
    expect(await labelDump()).toEqual(before);
  });

  it("parseLabelBundle accepts the fixture as is", () => {
    expect(parseLabelBundle(bundle()).products).toHaveLength(9);
  });
});

describe("migration 0004 label_evidence CHECKs (second line of defence)", () => {
  const base = { product_id: P(8), nutrition_id: null, state: "no_label", reasons_json: "[]", warnings_json: "[]", image_sha256: null, image_index: null,
    crop_kind: null, crop_box_json: null, ocr_engine: null, ocr_models: null, ocr_reads: null, pipeline_version: "v1", bundle_hash: "a".repeat(64),
    rows_json: "[]", ingested_at: 1 } as Record<string, unknown>;
  const insert = async (over: Record<string, unknown>) => {
    const r = { ...base, ...over };
    const cols = Object.keys(r);
    return rawDb.prepare(`INSERT INTO label_evidence (${cols.join(", ")}) VALUES (${cols.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...cols.map((c) => r[c] ?? null)).run();
  };
  it("accepts a valid row and rejects label_usable without a record, a foreign record id, partial image groups and bad JSON", async () => {
    await expect(insert({})).resolves.toBeTruthy();
    await rawDb.prepare("DELETE FROM label_evidence").run();
    await expect(insert({ state: "label_usable" })).rejects.toThrow(/CHECK/);
    await expect(insert({ nutrition_id: "usda_fdc:900001" })).rejects.toThrow(/CHECK/);
    await expect(insert({ image_sha256: "b".repeat(64) })).rejects.toThrow(/CHECK/);
    await expect(insert({ reasons_json: "{}" })).rejects.toThrow(/CHECK/);
    await expect(insert({ ocr_engine: "tesseract", ocr_models: "m", ocr_reads: 1 })).rejects.toThrow(/CHECK/);
    await expect(insert({ bundle_hash: "XYZ" })).rejects.toThrow(/CHECK/);
    await expect(insert({ state: "usable" })).rejects.toThrow(/CHECK/);
  });
});
