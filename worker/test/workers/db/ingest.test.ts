// H8 ingest one part against real local D1 (migrations applied by test/workers/setup.ts).
// Note: workerd prints stderr noise for intentional constraint rejections; real failures still surface as test failures.
import { describe, expect, it } from "vitest";
import type { NutritionFacts } from "@valuescope/contracts";
import { DbError } from "../../../src/db/core";
import { ingestPart } from "../../../src/db/ingest";
import { count, db, insert, uid } from "./schema-helpers";
import { freshAsin, rec, row, rows, seed, snapshotRow, T0 } from "./ingest-fixtures";

const recs = (n: number, from = 0, o: { single?: boolean } = { single: true }) =>
  Array.from({ length: n }, (_, i) => rec({ ordinal: from + i, price: 1000 + i, ...o }));

describe("H8 ingestPart", () => {
  it("persists products, observations, membership and the checkpoint", async () => {
    const s = await seed();
    const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 3, records: recs(3) });
    expect(r).toMatchObject({ outcome: "ingested", recordsIngested: 3, deliveredUnits: 3, entriesConsumed: 3, productsWritten: 3, checkpointAdvanced: true });
    const snap = await snapshotRow(s.snapshotId);
    expect(snap).toMatchObject({ records_ingested: 3, delivered_units: 3, parts_done: 1, status: "ready" });
    const members = await rows<{ position: number; page: number; attribution: string; snapshot_id: string }>(
      "SELECT position, page, attribution, snapshot_id FROM search_products WHERE search_id = ? ORDER BY position", s.searchId);
    expect(members.map((m) => m.position)).toEqual([1, 2, 3]);
    expect(members.every((m) => m.page === 1 && m.attribution === "single_page_request" && m.snapshot_id === s.snapshotId)).toBe(true);
    const p = await row<Record<string, unknown>>(
      "SELECT p.* FROM products p JOIN search_products m ON m.product_id = p.product_id WHERE m.search_id = ? AND m.position = 2", s.searchId);
    expect(p).toMatchObject({
      latest_price_minor: 1001, latest_currency: "USD", latest_price_state: "verified", latest_availability: "in_stock",
      latest_observed_at: T0, latest_snapshot_id: s.snapshotId, first_seen_at: T0, metadata_fetched_at: T0, identity_kind: "asin",
    });
    expect(await count("price_observations", "snapshot_id = ?", s.snapshotId)).toBe(3);
  });

  it("attributes by provider page field only on multi-page requests", async () => {
    const s = await seed({ pages: 3 });
    const records = [
      rec({ ordinal: 0, page: 2, pos: 4, price: 100 }),
      rec({ ordinal: 1, page: null, price: 100 }),
      rec({ ordinal: 2, page: 9, price: 100 }), // out of range: stored unattributed even if an adapter forwarded it
      rec({ ordinal: 3, single: true, price: 100 }), // a stray single_page_request hint is not accepted for 3 pages
    ];
    records[2] = { ...records[2]!, pageHint: { page: 9, positionOnPage: null, evidence: "provider_page_field" } };
    await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 4, records });
    const m = await rows<{ page: number | null; attribution: string; position_on_page: number | null }>(
      "SELECT page, attribution, position_on_page FROM search_products WHERE search_id = ? ORDER BY position", s.searchId);
    expect(m).toEqual([
      { page: 2, attribution: "provider_page_field", position_on_page: 4 },
      { page: null, attribution: "none", position_on_page: null },
      { page: null, attribution: "none", position_on_page: null },
      { page: null, attribution: "none", position_on_page: null },
    ]);
  });

  it("is idempotent: identical replays leave identical row counts and counters", async () => {
    const s = await seed();
    const input = { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 4, records: recs(4) };
    await ingestPart(db, input);
    const before = [
      await count("products"), await count("price_observations", "snapshot_id = ?", s.snapshotId),
      await count("search_products", "search_id = ?", s.searchId), await count("product_identifiers"),
    ];
    const snapBefore = await snapshotRow(s.snapshotId);
    for (let i = 0; i < 3; i++) {
      const r = await ingestPart(db, input);
      expect(r).toMatchObject({ outcome: "replayed", entriesConsumed: 0, checkpointAdvanced: false, recordsIngested: 4, deliveredUnits: 4 });
    }
    expect([
      await count("products"), await count("price_observations", "snapshot_id = ?", s.snapshotId),
      await count("search_products", "search_id = ?", s.searchId), await count("product_identifiers"),
    ]).toEqual(before);
    expect(await snapshotRow(s.snapshotId)).toEqual(snapBefore);
  });

  it("re-running the data statements after a lost checkpoint is harmless (crash between batch and CAS)", async () => {
    const s = await seed();
    const input = { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 3, records: recs(3) };
    // Simulate the crash: data written, checkpoint missing. Replaying the part from the same offset writes the same rows.
    await ingestPart(db, input);
    await db.prepare("UPDATE fetch_snapshots SET records_ingested = 0, delivered_units = 0, parts_done = 0 WHERE snapshot_id = ?").bind(s.snapshotId).run();
    const r = await ingestPart(db, input);
    expect(r).toMatchObject({ outcome: "ingested", recordsIngested: 3, deliveredUnits: 3, checkpointAdvanced: true });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(3);
    expect(await count("price_observations", "snapshot_id = ?", s.snapshotId)).toBe(3);
  });

  it("racing consumers: exactly one checkpoint advance, totals correct", async () => {
    const s = await seed();
    const input = { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 5, records: recs(5) };
    const [a, b] = await Promise.all([ingestPart(db, input), ingestPart(db, input)]);
    expect([a.checkpointAdvanced, b.checkpointAdvanced].filter(Boolean).length).toBe(1);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ records_ingested: 5, delivered_units: 5, parts_done: 1 });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(5);
  });

  it("strict > guards: an older snapshot never overwrites newer product fields; equal timestamps are no-ops", async () => {
    const asin = freshAsin();
    const newer = await seed({ fetchedAt: T0 + 2000 });
    await ingestPart(db, {
      searchId: newer.searchId, snapshotId: newer.snapshotId, startOffset: 0, entryCount: 1,
      records: [rec({ ordinal: 0, asin, price: 500, list: 700, title: "Newer", single: true, availability: "limited", priceState: "unverified" })],
    });
    const older = await seed({ fetchedAt: T0 + 1000 });
    await ingestPart(db, {
      searchId: older.searchId, snapshotId: older.snapshotId, startOffset: 0, entryCount: 1,
      records: [rec({ ordinal: 0, asin, price: 100, title: "Older", single: true, availability: "out_of_stock" })],
    });
    const equal = await seed({ fetchedAt: T0 + 2000 });
    await ingestPart(db, {
      searchId: equal.searchId, snapshotId: equal.snapshotId, startOffset: 0, entryCount: 1,
      records: [rec({ ordinal: 0, asin, price: 999, title: "Equal", single: true })],
    });
    const p = await row<Record<string, unknown>>("SELECT * FROM products WHERE product_id = ?", `asin:US:${asin}`);
    expect(p).toMatchObject({
      title: "Newer", latest_price_minor: 500, latest_list_price_minor: 700, latest_availability: "limited",
      latest_price_state: "unverified", latest_observed_at: T0 + 2000, latest_snapshot_id: newer.snapshotId,
      metadata_fetched_at: T0 + 2000, last_seen_at: T0 + 2000, first_seen_at: T0 + 1000,
    });
    // History keeps every distinct (observed_at, snapshot) observation.
    expect(await count("price_observations", "product_id = ?", `asin:US:${asin}`)).toBe(3);
    // A genuinely newer snapshot wins.
    const newest = await seed({ fetchedAt: T0 + 3000 });
    await ingestPart(db, {
      searchId: newest.searchId, snapshotId: newest.snapshotId, startOffset: 0, entryCount: 1,
      records: [rec({ ordinal: 0, asin, price: 450, title: "Newest", single: true })],
    });
    expect(await row("SELECT title, latest_price_minor, latest_snapshot_id FROM products WHERE product_id = ?", `asin:US:${asin}`))
      .toEqual({ title: "Newest", latest_price_minor: 450, latest_snapshot_id: newest.snapshotId });
  });

  it("a newer listing without a price records a missing observation and does not keep the stale price as latest", async () => {
    const asin = freshAsin();
    const a = await seed({ fetchedAt: T0 + 10 });
    await ingestPart(db, { searchId: a.searchId, snapshotId: a.snapshotId, startOffset: 0, entryCount: 1, records: [rec({ ordinal: 0, asin, price: 500, single: true })] });
    const b = await seed({ fetchedAt: T0 + 20 });
    await ingestPart(db, { searchId: b.searchId, snapshotId: b.snapshotId, startOffset: 0, entryCount: 1, records: [rec({ ordinal: 0, asin, price: null, single: true })] });
    expect(await row("SELECT latest_price_minor, latest_currency, latest_price_state, latest_observed_at FROM products WHERE product_id = ?", `asin:US:${asin}`))
      .toEqual({ latest_price_minor: null, latest_currency: null, latest_price_state: "missing", latest_observed_at: T0 + 20 });
  });

  it("resumes from the record offset when the part size changes", async () => {
    const s = await seed();
    const all = recs(10);
    const base = { searchId: s.searchId, snapshotId: s.snapshotId };
    await ingestPart(db, { ...base, startOffset: 0, entryCount: 4, records: all.slice(0, 4) });
    // Next part is larger and overlaps what is already persisted (entries 2..7): only 4..7 are new.
    const r2 = await ingestPart(db, { ...base, startOffset: 2, entryCount: 6, records: all.slice(2, 8) });
    expect(r2).toMatchObject({ outcome: "ingested", entriesConsumed: 4, recordsIngested: 8, deliveredUnits: 8, productsWritten: 4 });
    // A part that begins beyond the offset is refused, nothing written.
    const gap = await ingestPart(db, { ...base, startOffset: 9, entryCount: 1, records: all.slice(9) });
    expect(gap).toMatchObject({ outcome: "gap", recordsIngested: 8, entriesConsumed: 0 });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(8);
    const r3 = await ingestPart(db, { ...base, startOffset: 8, entryCount: 2, records: all.slice(8) });
    expect(r3).toMatchObject({ recordsIngested: 10, deliveredUnits: 10 });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(10);
    const positions = await rows<{ position: number }>("SELECT position FROM search_products WHERE search_id = ? ORDER BY position", s.searchId);
    expect(positions.map((p) => p.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("counts non-object array entries as delivered units and offset", async () => {
    const s = await seed();
    // 6 array entries; only ordinals 0, 2 and 5 were objects that normalised into records.
    const records = [rec({ ordinal: 0, price: 100, single: true }), rec({ ordinal: 2, price: 100, single: true }), rec({ ordinal: 5, price: 100, single: true })];
    const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 6, records });
    expect(r).toMatchObject({ recordsIngested: 6, deliveredUnits: 6, productsWritten: 3 });
    const snap = await snapshotRow(s.snapshotId);
    expect(snap).toMatchObject({ records_ingested: 6, delivered_units: 6 });
    const positions = await rows<{ position: number }>("SELECT position FROM search_products WHERE search_id = ? ORDER BY position", s.searchId);
    expect(positions.map((p) => p.position)).toEqual([1, 3, 6]);
    // An all-non-object part still advances the checkpoint.
    const r2 = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 6, entryCount: 2, records: [] });
    expect(r2).toMatchObject({ outcome: "ingested", recordsIngested: 8, deliveredUnits: 8, productsWritten: 0 });
  });

  it("dedupes by ProductId: first position wins within and across parts", async () => {
    const s = await seed();
    const asin = freshAsin();
    const part1 = [
      rec({ ordinal: 0, asin, price: 111, title: "First", single: true }),
      rec({ ordinal: 1, asin, price: 222, title: "Dup in part", single: true }),
      rec({ ordinal: 2, price: 333, single: true }),
    ];
    const r1 = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 3, records: part1 });
    expect(r1).toMatchObject({ productsWritten: 2, duplicatesDropped: 1, deliveredUnits: 3 });
    const r2 = await ingestPart(db, {
      searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 3, entryCount: 1,
      records: [rec({ ordinal: 3, asin, price: 444, title: "Dup across parts", single: true })],
    });
    expect(r2).toMatchObject({ outcome: "ingested", deliveredUnits: 4 });
    const m = await rows<{ position: number }>("SELECT position FROM search_products WHERE search_id = ? AND product_id = ?", s.searchId, `asin:US:${asin}`);
    expect(m).toEqual([{ position: 1 }]);
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(2);
    // price_observations and products.latest_* come from the same (first) record.
    expect(await rows("SELECT price_minor FROM price_observations WHERE product_id = ?", `asin:US:${asin}`)).toEqual([{ price_minor: 111 }]);
    expect(await row("SELECT title, latest_price_minor FROM products WHERE product_id = ?", `asin:US:${asin}`)).toEqual({ title: "First", latest_price_minor: 111 });
  });

  it("splits large parts into batches of <= 50 statements and writes everything", async () => {
    const s = await seed({ pages: 1 });
    const records = Array.from({ length: 130 }, (_, i) => rec({ ordinal: i, price: 100 + i, single: true, gtins: i % 2 === 0 ? [`0000000${String(i).padStart(7, "0")}`] : [] }));
    const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 130, records });
    expect(r).toMatchObject({ productsWritten: 130, deliveredUnits: 130 });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(130);
    expect(await count("price_observations", "snapshot_id = ?", s.snapshotId)).toBe(130);
    expect(await count("product_identifiers", "kind = 'gtin' AND first_seen_at = ? AND product_id IN (SELECT product_id FROM search_products WHERE search_id = ?)", T0, s.searchId)).toBe(65);
  });

  it("stores gtin and url_hash identifiers only, and keeps the best gtin on the product", async () => {
    const s = await seed();
    const hash = "a".repeat(64);
    await ingestPart(db, {
      searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 2,
      records: [
        rec({ ordinal: 0, kind: "url", urlHash: hash, price: 100, single: true }),
        rec({ ordinal: 1, gtins: ["00012345678905", "00036000291452"], price: 100, single: true }),
      ],
    });
    expect(await rows("SELECT kind, value FROM product_identifiers WHERE product_id = ? ORDER BY kind", `url:US:${hash}`)).toEqual([{ kind: "url_hash", value: hash }]);
    const withGtin = await row<{ product_id: string; gtin: string }>(
      "SELECT p.product_id, p.gtin FROM products p JOIN search_products m ON m.product_id = p.product_id WHERE m.search_id = ? AND m.position = 2", s.searchId);
    expect(withGtin?.gtin).toBe("00012345678905");
    expect(await count("product_identifiers", "product_id = ? AND kind = 'gtin'", withGtin?.product_id ?? "")).toBe(2);
    expect(await count("product_identifiers", "kind = 'asin' AND product_id = ?", withGtin?.product_id ?? "")).toBe(0);
  });

  it("writes unit and list prices only when their currency matches the offer price", async () => {
    const s = await seed();
    const a = rec({ ordinal: 0, price: 1000, list: 1200, unit: { minor: 50, value: 16, unit: "oz" }, single: true });
    const base = rec({ ordinal: 1, price: 1000, currency: "EUR", single: true });
    const eur = { ...base, offer: { ...base.offer, listPrice: rec({ ordinal: 1, price: 1200, single: true }).offer.price } };
    await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 2, records: [a, eur] });
    const o = await rows<Record<string, unknown>>(
      "SELECT o.currency, o.price_minor, o.list_price_minor, o.unit_price_minor, o.unit_price_per_value, o.unit_price_per_unit FROM price_observations o JOIN search_products m ON m.product_id = o.product_id AND m.snapshot_id = o.snapshot_id WHERE m.search_id = ? ORDER BY m.position", s.searchId);
    expect(o[0]).toEqual({ currency: "USD", price_minor: 1000, list_price_minor: 1200, unit_price_minor: 50, unit_price_per_value: 16, unit_price_per_unit: "oz" });
    expect(o[1]).toMatchObject({ currency: "EUR", price_minor: 1000, list_price_minor: null, unit_price_minor: null });
  });

  it("keeps packaging_json within 4 KB by dropping cues, and never stores an oversized blob", async () => {
    const s = await seed();
    await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 2, records: [
      rec({ ordinal: 0, price: 100, single: true, cues: 2 }), rec({ ordinal: 1, price: 100, single: true, cues: 40 }),
    ] });
    const p = await rows<{ position: number; len: number; cues: string }>(
      "SELECT m.position AS position, length(p.packaging_json) AS len, json_extract(p.packaging_json, '$.cues') AS cues FROM products p JOIN search_products m ON m.product_id = p.product_id WHERE m.search_id = ? ORDER BY m.position", s.searchId);
    expect(p[0]!.len).toBeLessThanOrEqual(4096);
    expect(JSON.parse(p[0]!.cues)).toHaveLength(2);
    expect(p[1]!.len).toBeLessThanOrEqual(4096);
    expect(JSON.parse(p[1]!.cues)).toHaveLength(0);
  });

  it("persists R6 proof from the final part (canonicalised, first writer wins)", async () => {
    const s = await seed({ pages: 3 });
    const base = { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 1, records: [rec({ ordinal: 0, page: 1, price: 100 })] };
    await ingestPart(db, { ...base, provenEmptyPages: [3, 2, 3], isFinalPart: true });
    expect((await snapshotRow(s.snapshotId))["proven_empty_pages"]).toBe("[2,3]");
    await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 1, entryCount: 1, records: [], provenEmptyPages: [], isFinalPart: true });
    // A later part cannot clear or replace the persisted proof.
    expect((await snapshotRow(s.snapshotId))["proven_empty_pages"]).toBe("[2,3]");
    await expect(ingestPart(db, { ...base, startOffset: 2, provenEmptyPages: [4], isFinalPart: true })).rejects.toMatchObject({ code: "invalid_input" });
    // Proof on a non-final part is refused.
    await expect(ingestPart(db, { ...base, startOffset: 2, provenEmptyPages: [2] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(ingestPart(db, { ...base, startOffset: 2, provenEmptyPages: [2], isFinalPart: false })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("R6 proof is first-writer-wins on data parts: replay same = replayed, different = proof_conflict, non-final invalid", async () => {
    const s = await seed({ pages: 3 });
    const base = { searchId: s.searchId, snapshotId: s.snapshotId };
    // Two data parts: only the final one carries the proof.
    const p1 = await ingestPart(db, { ...base, startOffset: 0, entryCount: 1, records: [rec({ ordinal: 0, page: 1, price: 100 })] });
    expect(p1.outcome).toBe("ingested");
    expect((await snapshotRow(s.snapshotId))["proven_empty_pages"]).toBeNull();
    const final = { ...base, startOffset: 1, entryCount: 1, records: [rec({ ordinal: 1, page: 2, price: 100 })], provenEmptyPages: [3], isFinalPart: true };
    expect((await ingestPart(db, final)).outcome).toBe("ingested");
    expect((await snapshotRow(s.snapshotId))["proven_empty_pages"]).toBe("[3]");
    expect((await ingestPart(db, final)).outcome).toBe("replayed");
    const conflict = await ingestPart(db, { ...final, provenEmptyPages: [2, 3] });
    expect(conflict.outcome).toBe("proof_conflict");
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ proven_empty_pages: "[3]", records_ingested: 2, parts_done: 2 });
    // A different proof on a part that would add new rows writes nothing and does not advance the checkpoint.
    const resized = await ingestPart(db, {
      ...base, startOffset: 2, entryCount: 1, records: [rec({ ordinal: 2, page: 1, price: 100 })], provenEmptyPages: [1], isFinalPart: true,
    });
    expect(resized.outcome).toBe("proof_conflict");
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ proven_empty_pages: "[3]", records_ingested: 2 });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(2);
    // Non-final part with proof stays invalid.
    await expect(ingestPart(db, { ...base, startOffset: 2, entryCount: 1, records: [], provenEmptyPages: [3] })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses snapshots that are not ready and finalized ones, without writing", async () => {
    const triggered = await seed({ status: "triggered", extra: { provider_ref: uid("ref") } });
    const r = await ingestPart(db, { searchId: triggered.searchId, snapshotId: triggered.snapshotId, startOffset: 0, entryCount: 1, records: recs(1) });
    expect(r.outcome).toBe("snapshot_not_ready");
    expect(await count("search_products", "search_id = ?", triggered.searchId)).toBe(0);
    const done = await seed({ status: "ingested" });
    const r2 = await ingestPart(db, { searchId: done.searchId, snapshotId: done.snapshotId, startOffset: 0, entryCount: 1, records: recs(1) });
    expect(r2.outcome).toBe("already_ingested");
    expect(await count("search_products", "search_id = ?", done.searchId)).toBe(0);
  });

  it("rejects malformed input before touching the database", async () => {
    const s = await seed();
    const base = { searchId: s.searchId, snapshotId: s.snapshotId };
    const bad = [
      { ...base, startOffset: -1, entryCount: 1, records: [] },
      { ...base, startOffset: 0, entryCount: 1, records: recs(2) },
      { ...base, startOffset: 0, entryCount: 3, records: [rec({ ordinal: 1, single: true }), rec({ ordinal: 1, single: true })] },
      { ...base, startOffset: 4, entryCount: 2, records: [rec({ ordinal: 3, single: true })] },
      { ...base, startOffset: 0, entryCount: 1, records: [rec({ ordinal: 0, price: 0, single: true })] },
      { ...base, startOffset: 0, entryCount: 1, records: [rec({ ordinal: 0, price: 1.5, single: true })] },
    ];
    for (const input of bad) await expect(ingestPart(db, input)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await count("products", "product_id IN (SELECT product_id FROM search_products WHERE search_id = ?)", s.searchId)).toBe(0);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ records_ingested: 0, delivered_units: 0, parts_done: 0 });
  });

  it("surfaces database constraint violations as DbError(constraint) and does not move the checkpoint", async () => {
    const s = await seed();
    const broken = rec({ ordinal: 0, price: 100, single: true });
    // identity_kind 'asin' without an asin violates products CHECK ((identity_kind='asin') = (asin IS NOT NULL)).
    const bad = { ...broken, identity: { ...broken.identity, asin: null } };
    const err = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 1, records: [bad] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbError);
    expect((err as DbError).code).toBe("constraint");
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ records_ingested: 0, delivered_units: 0 });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(0);
  });

  it("is consistent with enforced foreign keys", async () => {
    const s = await seed();
    await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 3, records: recs(3) });
    const fk = await db.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
    const orphan = db.prepare(
      "INSERT INTO search_products (search_id, position, product_id, page, attribution, snapshot_id) VALUES (?, 1, ?, NULL, 'none', ?)",
    ).bind(uid("no-such-search"), "asin:US:NOPE", s.snapshotId).run();
    await expect(orphan).rejects.toThrow();
  });

  it("fails closed with corrupt_state on a missing snapshot, a search mismatch and corrupt counters", async () => {
    const s = await seed();
    const other = await seed();
    const rec1 = recs(1);
    await expect(ingestPart(db, { searchId: s.searchId, snapshotId: "snap-nope" as never, startOffset: 0, entryCount: 1, records: rec1 }))
      .rejects.toMatchObject({ code: "corrupt_state" });
    await expect(ingestPart(db, { searchId: other.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 1, records: rec1 }))
      .rejects.toMatchObject({ code: "corrupt_state" });
    await db.prepare("UPDATE fetch_snapshots SET records_ingested = -5 WHERE snapshot_id = ?").bind(s.snapshotId).run();
    await expect(ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 1, records: rec1 }))
      .rejects.toMatchObject({ code: "corrupt_state" });
    await db.prepare("UPDATE fetch_snapshots SET records_ingested = 0, proven_empty_pages = 'not json' WHERE snapshot_id = ?").bind(s.snapshotId).run();
    await expect(ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 1, records: rec1 }))
      .rejects.toMatchObject({ code: "corrupt_state" });
  });

  describe("embedded nutrition panels", () => {
    const panel = (productId: string, o: Record<string, unknown> = {}, fetchedAt = T0): NutritionFacts => ({
      nutritionId: `listing_embedded:${productId}`, source: "listing_embedded", sourceRef: productId, basisIssue: null,
      basis: { kind: "per_serving", serving: { quantity: { value: 30, unit: "g" }, householdText: "1 bar", piecesPerServing: 1 } },
      amounts: { proteinG: 20, caloriesKcal: 200, fatG: null, carbsG: null, fiberG: null, sugarG: 5, sodiumMg: 100 },
      servingsPerPackage: 12, name: "Bar", brand: "Brand", gtin: null, fetchedAt, expiresAt: fetchedAt + 1_000_000, ...o,
    }) as NutritionFacts;
    const withPanel = (ordinal: number, asin: string, f: (id: string) => NutritionFacts) => ({
      ...rec({ ordinal, asin, price: 100, single: true }), embeddedNutrition: f(`asin:US:${asin}`),
    });

    it("writes a listing_embedded record, replays as no-op, and an older snapshot cannot overwrite a newer panel", async () => {
      const asin = freshAsin();
      const id = `listing_embedded:asin:US:${asin}`;
      const newer = await seed({ fetchedAt: T0 + 2000 });
      const r = await ingestPart(db, {
        searchId: newer.searchId, snapshotId: newer.snapshotId, startOffset: 0, entryCount: 1,
        records: [withPanel(0, asin, (pid) => panel(pid, { amounts: { proteinG: 21, caloriesKcal: 210, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null } }, T0 + 2000))],
      });
      expect(r).toMatchObject({ panelsWritten: 1, panelsDropped: 0 });
      const first = await row<Record<string, unknown>>("SELECT * FROM nutrition_records WHERE nutrition_id = ?", id);
      expect(first).toMatchObject({
        source: "listing_embedded", source_ref: `asin:US:${asin}`, basis_kind: "per_serving", basis_issue: null, serving_amount: 30,
        serving_unit: "g", serving_household_text: "1 bar", pieces_per_serving: 1, servings_per_package: 12, protein_g: 21,
        calories_kcal: 210, fetched_at: T0 + 2000, label_source_kind: null, label_confirmation: null, payload_hash: null,
      });
      // Replay of the same part: no-op.
      await ingestPart(db, {
        searchId: newer.searchId, snapshotId: newer.snapshotId, startOffset: 0, entryCount: 1,
        records: [withPanel(0, asin, (pid) => panel(pid, {}, T0 + 2000))],
      });
      expect(await row("SELECT * FROM nutrition_records WHERE nutrition_id = ?", id)).toEqual(first);
      // Older snapshot (and an equal-timestamp one) cannot overwrite.
      for (const at of [T0 + 1000, T0 + 2000]) {
        const o = await seed({ fetchedAt: at });
        await ingestPart(db, {
          searchId: o.searchId, snapshotId: o.snapshotId, startOffset: 0, entryCount: 1,
          records: [withPanel(0, asin, (pid) => panel(pid, { name: "Older" }, at))],
        });
      }
      expect(await row("SELECT * FROM nutrition_records WHERE nutrition_id = ?", id)).toEqual(first);
      expect(await count("nutrition_records", "nutrition_id = ?", id)).toBe(1);
      // A newer snapshot replaces it.
      const n = await seed({ fetchedAt: T0 + 3000 });
      await ingestPart(db, {
        searchId: n.searchId, snapshotId: n.snapshotId, startOffset: 0, entryCount: 1,
        records: [withPanel(0, asin, (pid) => panel(pid, { name: "Newest" }, T0 + 3000))],
      });
      expect(await row("SELECT name, fetched_at FROM nutrition_records WHERE nutrition_id = ?", id)).toEqual({ name: "Newest", fetched_at: T0 + 3000 });
    });

    it("drops panels that fail the basis/threshold/consistency rules and counts them", async () => {
      const s = await seed();
      const macros1 = { proteinG: 20, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: 3, sodiumMg: 10 };
      const asins = Array.from({ length: 6 }, () => freshAsin());
      const records = [
        withPanel(0, asins[0]!, (pid) => panel(pid, { amounts: macros1 })), // only 1 macro
        withPanel(1, asins[1]!, (pid) => panel(pid, { basis: null, basisIssue: null })), // basis unknown but not flagged
        withPanel(2, asins[2]!, (pid) => panel(pid, { amounts: { ...panel(pid).amounts, proteinG: -1 } })), // negative
        withPanel(3, asins[3]!, (pid) => panel(pid, { nutritionId: "usda_fdc:1" })), // wrong id
        withPanel(4, asins[4]!, (pid) => panel(pid, { basis: null, basisIssue: "mixed" })), // stored with basis_issue, no basis
        withPanel(5, asins[5]!, (pid) => panel(pid)), // valid
      ];
      const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 6, records });
      expect(r).toMatchObject({ panelsWritten: 2, panelsDropped: 4, productsWritten: 6 });
      for (const i of [0, 1, 2, 3]) expect(await count("nutrition_records", "source_ref = ?", `asin:US:${asins[i]}`)).toBe(0);
      expect(await row("SELECT basis_kind, basis_issue FROM nutrition_records WHERE source_ref = ?", `asin:US:${asins[4]}`)).toEqual({ basis_kind: null, basis_issue: "mixed" });
      expect(await count("nutrition_records", "source_ref = ?", `asin:US:${asins[5]}`)).toBe(1);
    });

    it("never produces a verified match: ingest writes records only, no nutrition_matches", async () => {
      const s = await seed();
      const asin = freshAsin();
      await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 1, records: [withPanel(0, asin, (pid) => panel(pid))] });
      expect(await count("nutrition_matches", "product_id = ?", `asin:US:${asin}`)).toBe(0);
      expect(await count("nutrition_records", "source = 'listing_embedded' AND source_ref = ? AND label_confirmation IS NULL", `asin:US:${asin}`)).toBe(1);
    });

    it("handles many panels per part within parameter limits", async () => {
      const s = await seed();
      const records = Array.from({ length: 30 }, (_, i) => withPanel(i, freshAsin(), (pid) => panel(pid)));
      const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 30, records });
      expect(r).toMatchObject({ panelsWritten: 30, panelsDropped: 0 });
    });
  });
});
