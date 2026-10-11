// End-to-end delivery classification through the REAL writers: ledger.reserve -> recordPartsTotal -> ingestPart ->
// finalizeListing -> ledger.reconcile -> budget_ledger.reason. No hand-seeded snapshot counters, no hand-built evidence.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { failListing, finalizeListing, ingestPart, readDeliveryEvidence, recordPartsTotal } from "../../../src/db/ingest";
import { autoTrip, holdUncertain, reconcile, reserve, type LedgerCtx } from "../../../src/db/ledger";
import { MIN, SimClock, at, cleanup, db, entry, openReady, restoreFlags } from "./ledger-helpers";
import { fixedClock, freshAsin, rec, seed, snapshotRow, type Seed } from "./ingest-fixtures";

const P = "fake" as const;
const KEY = "2031-03";
const T0 = at("2031-03-10T12:00:00Z");
const FRESH = { searchListFreshMs: 7 * 86_400_000, emptyPageFreshMs: 86_400_000 };

let clock: SimClock;
let ctx: LedgerCtx;

beforeEach(async () => {
  await cleanup(P);
  clock = new SimClock(T0);
  ctx = { db, clock };
  await openReady(ctx, P);
});
afterAll(async () => {
  await cleanup(P);
  await restoreFlags();
});

const ek = (s: Seed) => ({ provider: P, periodKey: KEY, entryId: s.snapshotId as string });

async function reservedSnapshot(pages: number, units: number): Promise<Seed> {
  const s = await seed({ pages });
  const r = await reserve(ctx, { provider: P, snapshotId: s.snapshotId, searchId: s.searchId, units, queryClass: "curated", configEnabled: true });
  expect(r.ok).toBe(true);
  return s;
}

/** The real consumer sequence for a zero-record download. */
async function emptyDownload(s: Seed, proof?: number[]): Promise<void> {
  expect(await recordPartsTotal(db, s.snapshotId, 1)).toBe(true);
  const r = await ingestPart(db, {
    searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 0, records: [], isFinalPart: true,
    ...(proof === undefined ? {} : { provenEmptyPages: proof }),
  });
  expect(r.outcome).toBe("ingested");
  await finalize(s, 0);
}

async function recordsDownload(s: Seed, n: number, dup = false): Promise<void> {
  expect(await recordPartsTotal(db, s.snapshotId, 1)).toBe(true);
  const asin = freshAsin();
  const records = Array.from({ length: n }, (_, i) => rec({ ordinal: i, ...(dup && i < 2 ? { asin } : {}), price: 100 + i, single: true }));
  const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: n, records });
  expect(r.outcome).toBe("ingested");
  await finalize(s, n);
}

async function finalize(s: Seed, expected: number): Promise<void> {
  const f = await finalizeListing(db, fixedClock(T0), { searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: expected, ...FRESH });
  expect(f.outcome).toBe("finalized");
}

async function reconcileFromEvidence(s: Seed): Promise<{ reason: string | null; consumed: number; state: string }> {
  const ev = await readDeliveryEvidence(db, s.snapshotId);
  expect(ev).not.toBeNull();
  clock.advance(MIN);
  const r = await reconcile(ctx, ek(s), ev?.deliveredUnits ?? -1);
  expect(r.changed).toBe(true);
  const e = await entry(P, KEY, s.snapshotId);
  return { reason: e?.reason ?? null, consumed: e?.units_consumed ?? -1, state: e?.state ?? "" };
}

describe("real writers => persisted delivery class", () => {
  it("single page, zero records: dc:legit_empty, consumed 0, reconciled", async () => {
    const s = await reservedSnapshot(1, 70);
    await emptyDownload(s);
    expect(await reconcileFromEvidence(s)).toEqual({ reason: "dc:legit_empty", consumed: 0, state: "reconciled" });
  });

  it("multi-page zero records WITH persisted proof: dc:legit_empty; WITHOUT proof: dc:ambiguous_empty", async () => {
    const proven = await reservedSnapshot(3, 70);
    await emptyDownload(proven, [1, 2, 3]);
    expect(await reconcileFromEvidence(proven)).toEqual({ reason: "dc:legit_empty", consumed: 0, state: "reconciled" });
    const unproven = await reservedSnapshot(3, 70);
    await emptyDownload(unproven);
    expect(await reconcileFromEvidence(unproven)).toEqual({ reason: "dc:ambiguous_empty", consumed: 0, state: "reconciled" });
  });

  it("delivered records: dc:delivered with consumed = delivered; duplicate ASINs are incomplete (documented)", async () => {
    const s = await reservedSnapshot(1, 3);
    await recordsDownload(s, 3);
    expect(await reconcileFromEvidence(s)).toEqual({ reason: "dc:delivered", consumed: 3, state: "reconciled" });
    const d = await reservedSnapshot(1, 3);
    await recordsDownload(d, 3, true);
    expect(await reconcileFromEvidence(d)).toEqual({ reason: "dc:incomplete", consumed: 3, state: "reconciled" });
  });

  it("failListing snapshot is provider_failure, and a held entry is never legit_empty", async () => {
    const failed = await reservedSnapshot(1, 70);
    await failListing(db, fixedClock(T0), { searchId: failed.searchId, snapshotId: failed.snapshotId, failureCode: "upstream_failed" });
    expect((await snapshotRow(failed.snapshotId))["status"]).toBe("failed");
    expect(await reconcileFromEvidence(failed)).toMatchObject({ reason: "dc:provider_failure", consumed: 0 });
    const held = await reservedSnapshot(1, 70);
    await failListing(db, fixedClock(T0), { searchId: held.searchId, snapshotId: held.snapshotId, failureCode: "upstream_timeout" });
    expect(await holdUncertain(ctx, ek(held), "snapshot_failed")).toBe(true);
    const e = await entry(P, KEY, held.snapshotId);
    expect(e?.state).toBe("uncertain_held");
    expect(e?.reason).not.toBe("dc:legit_empty");
  });
});

describe("autoTrip over real classified entries", () => {
  it("five legit empties trip empty_streak", async () => {
    for (let i = 0; i < 5; i++) {
      const s = await reservedSnapshot(1, 70);
      await emptyDownload(s);
      expect((await reconcileFromEvidence(s)).reason).toBe("dc:legit_empty");
    }
    const d = await autoTrip(ctx, P, KEY);
    expect(d.trip).toBe(true);
    expect(d.reasons).toContain("empty_streak");
  });

  it("four delivered + one legit empty does not trip", async () => {
    for (let i = 0; i < 4; i++) {
      const s = await reservedSnapshot(1, 3);
      await recordsDownload(s, 3);
      expect((await reconcileFromEvidence(s)).reason).toBe("dc:delivered");
    }
    const e = await reservedSnapshot(1, 70);
    await emptyDownload(e);
    expect((await reconcileFromEvidence(e)).reason).toBe("dc:legit_empty");
    const d = await autoTrip(ctx, P, KEY);
    expect(d.trip).toBe(false);
    expect(d.reasons).toEqual([]);
  });
});
