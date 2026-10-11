// D1 statement budget per delivery (QA D1): every delivery of a large snapshot stays <= 45 statements (batch members counted
// by an independent test meter), the work is resumed from persisted state, and the end state equals a one-shot ingest.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchId, SnapshotId } from "@valuescope/contracts";
import { finalizeListing, ingestPart, readDeliveryEvidence, recordPartsTotal } from "../../../src/db/ingest";
import { reconcile } from "../../../src/db/ledger";
import { createD1RunStore } from "../../../src/stages/run-store";
import { runIngestStage, type IngestStageResult } from "../../../src/stages/ingest";
import { DEFAULT_PART_SIZE, PART_STATEMENT_BUDGET, STATEMENT_HARD_LIMIT, TRIGGER_WORST_STATEMENTS, countingDb, worstPartStatements } from "../../../src/stages/statements";
import { runTriggerStage } from "../../../src/stages/trigger";
import { entry, restoreFlags } from "../db/ledger-helpers";
import {
  FRESH, KEY, P, claim, db, deps, ingestInput, meter, mkJob, panelBody, reclaim, recording, resetWorld, snap, triggerInput, type Job, type Recording, type World,
} from "./stage-fixtures";

let w: World;
const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(async () => {
  w = await resetWorld();
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());
afterAll(restoreFlags);

describe("sizing", () => {
  it("default part size keeps a worst-case part (all panels, 4 identifiers each) within the part budget", () => {
    expect(DEFAULT_PART_SIZE).toBe(20);
    expect(worstPartStatements(DEFAULT_PART_SIZE)).toBeLessThanOrEqual(PART_STATEMENT_BUDGET);
    expect(worstPartStatements(DEFAULT_PART_SIZE + 1)).toBeGreaterThan(PART_STATEMENT_BUDGET);
  });

  it("the stage counter counts batch members", async () => {
    const c = countingDb(db);
    await c.db.prepare("SELECT 1").first();
    await c.db.batch([c.db.prepare("SELECT 1"), c.db.prepare("SELECT 2"), c.db.prepare("SELECT 3")]);
    expect(c.count()).toBe(4);
  });
});

/** Drives a triggered job through every delivery, metering each one. */
async function drive(prov: Recording, j: Job, m: ReturnType<typeof meter>): Promise<IngestStageResult[]> {
  const out: IngestStageResult[] = [];
  for (let i = 0; i < 60; i++) {
    const c = await reclaim(w, j, 61_000);
    const r = await runIngestStage(deps(w, prov, { db: m.db }), ingestInput(c));
    const measured = m.cut();
    expect(r.statements).toBe(measured);
    out.push(r);
    if (r.kind !== "poll_again" && r.kind !== "ingest_continue") break;
  }
  return out;
}

/** The same snapshot ingested in ONE unbudgeted go through the repositories (reference end state). */
async function oneShot(bodies: unknown[], pages: 1 | 5): Promise<Job> {
  const prov = recording({ bodies });
  const j = await mkJob(w, pages);
  expect((await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)))).kind).toBe("triggered");
  const c = await reclaim(w, j, 61_000);
  const store = createD1RunStore(db, w.clock);
  const b = await store.readRunBinding(j.jobId, { attempts: c.attempts });
  if (!b.ok) throw new Error("binding");
  expect(await store.markReady(b.binding)).toBe(true);
  const all = await prov.inner.fetchPart({ run: { provider: P, ref: b.binding.providerRef }, offset: 0, limit: null }, new AbortController().signal);
  if (!all.ok) throw new Error("fetch");
  expect(await recordPartsTotal(db, j.snapshotId, 1)).toBe(true);
  await ingestPart(db, { searchId: j.searchId as SearchId, snapshotId: j.snapshotId as SnapshotId, startOffset: 0, entryCount: all.value.rawCount, records: all.value.records, isFinalPart: true });
  const f = await finalizeListing(db, w.clock, { searchId: j.searchId as SearchId, snapshotId: j.snapshotId as SnapshotId, jobId: j.jobId, expectedRecordsIngested: all.value.rawCount, ...FRESH });
  expect(f.outcome).toBe("finalized");
  const ev = await readDeliveryEvidence(db, j.snapshotId);
  await reconcile(w.ctx, { provider: P, periodKey: KEY, entryId: j.snapshotId }, ev?.deliveredUnits ?? -1);
  return j;
}

async function endState(j: Job): Promise<unknown> {
  const s = await db.prepare("SELECT status, products_total, page_coverage, listing_stage, nutrition_stage FROM searches WHERE search_id = ?1").bind(j.searchId).first();
  const pages = (await db.prepare("SELECT page, state, record_count, evidence_kind FROM page_fetch_state WHERE search_id = ?1 ORDER BY page").bind(j.searchId).all()).results;
  const members = (await db.prepare("SELECT page, COUNT(*) AS n FROM search_products WHERE search_id = ?1 GROUP BY page ORDER BY page").bind(j.searchId).all()).results;
  const sn = await snap(j.snapshotId);
  const e = await entry(P, KEY, j.snapshotId);
  return { s, pages, members, delivered: sn?.delivered_units, records: sn?.records_ingested, status: sn?.status, ledger: { state: e?.state, consumed: e?.units_consumed, reason: e?.reason } };
}

describe("every delivery <= 45 statements, resumable, same end state as one shot", () => {
  it.each([
    ["1 page, 65 records with panels and GTINs", 1 as const, Array.from({ length: 65 }, (_, i) => panelBody(i + 1))],
    ["5 pages, 300 records", 5 as const, Array.from({ length: 300 }, (_, i) => panelBody(i + 1, { page_number: (i % 5) + 1 }))],
  ])("%s", async (_n, pages, bodies) => {
    const m = meter();
    const prov = recording({ bodies, pollsUntilReady: 1 });
    const j = await mkJob(w, pages);
    const t = await runTriggerStage(deps(w, prov, { db: m.db }), triggerInput(j, await claim(w, j)));
    expect(t.kind).toBe("triggered");
    m.cut();
    const results = await drive(prov, j, m);
    const last = results[results.length - 1];
    expect(last).toMatchObject({ kind: "completed", deliveredUnits: bodies.length, reconciled: true });
    expect(Math.max(...m.perDelivery)).toBeLessThanOrEqual(STATEMENT_HARD_LIMIT);
    expect(results.some((r) => r.kind === "ingest_continue")).toBe(true); // the work really was split
    const got = await endState(j);
    const ref = await oneShot(bodies, pages);
    expect(got).toEqual(await endState(ref));
    expect((await snap(j.snapshotId))?.parts_done).toBe((await snap(j.snapshotId))?.parts_total);
  });

  it("a failure in a busy delivery still stays under the hard limit (failure reserve)", async () => {
    const m = meter();
    const bodies = Array.from({ length: 65 }, (_, i) => panelBody(i + 1));
    const prov = recording({ bodies });
    const j = await mkJob(w, 1);
    await runTriggerStage(deps(w, prov, { db: m.db }), triggerInput(j, await claim(w, j)));
    m.cut();
    prov.override.fetchPart = async (req, s) => {
      if (req.offset >= 25) throw new Error("connection reset");
      return prov.inner.fetchPart(req, s);
    };
    let r: IngestStageResult | null = null;
    for (let i = 0; i < 20; i++) {
      const c = await reclaim(w, j, 61_000);
      r = await runIngestStage(deps(w, prov, { db: m.db }), ingestInput(c, { maxPartsPerInvocation: 5, partSize: 5 }));
      expect(m.cut()).toBeLessThanOrEqual(STATEMENT_HARD_LIMIT);
      if (r.kind === "failed") break;
    }
    expect(r).toMatchObject({ kind: "failed", code: "download_failed", effects: { held: true, seenUnits: 25, listingFailed: true, jobFailed: true } });
    expect(Math.max(...m.perDelivery)).toBeLessThanOrEqual(STATEMENT_HARD_LIMIT);
  });
});

describe("trigger stage worst case", () => {
  it("lazy shadow pass + 4 failing ref-storage attempts + unknown hold stays <= TRIGGER_WORST_STATEMENTS <= 45", async () => {
    await db.prepare("UPDATE budget_periods SET shadows_done = 0 WHERE provider = ?1 AND period_key = ?2").bind(P, KEY).run();
    const m = meter();
    const failing = new Proxy(m.db, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            if (!sql.includes("SET provider_ref")) return t.prepare(sql);
            const st = { bind: () => st, run: async () => { m.count++; throw new Error("D1_ERROR: unavailable"); } };
            return st;
          };
        }
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const prov = recording();
    const j = await mkJob(w);
    const r = await runTriggerStage(deps(w, prov, { db: failing, recordTriggeredOptions: { retryDelaysMs: [0, 0, 0] } }), triggerInput(j, await claim(w, j)));
    expect(r).toMatchObject({ kind: "outcome_unknown", cause: "ref_storage_failed", held: true });
    const n = m.cut();
    expect(n).toBeGreaterThan(20); // the worst path really ran (shadow pass + retries)
    expect(n).toBeLessThanOrEqual(TRIGGER_WORST_STATEMENTS);
    expect(TRIGGER_WORST_STATEMENTS).toBeLessThanOrEqual(STATEMENT_HARD_LIMIT);
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });
});
