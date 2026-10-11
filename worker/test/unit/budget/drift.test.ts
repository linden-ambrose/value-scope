import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET_CONFIG } from "../../../src/domain/budget";
import {
  classifyDelivery,
  decodeDeliveryClass,
  DELIVERY_CLASSES,
  DRIFT_ANOMALY_TRIP_COUNT,
  encodeDeliveryClass,
  evaluateDriftTrip,
} from "../../../src/domain/drift";
import type { DeliveryEvidence } from "../../../src/domain/drift";
import type { ReconciledSample } from "../../../src/domain/drift";

const base: DeliveryEvidence = {
  snapshotStatus: "ingested", providerReportedReady: true, deliveredUnits: 0, estimatedUnits: 80, pagesRequested: 1,
  evidenceKind: "single_page_request", unattributedCount: 0, recordCount: 0, partsTotal: 1, partsDone: 1, recordsIngested: 0,
  payloadInvalid: false, nonObjectEntries: 0, page1State: "fetched_empty", provenEmptyPages: [],
};
const ev = (o: Partial<DeliveryEvidence>): DeliveryEvidence => ({ ...base, ...o });

describe("classifyDelivery goldens", () => {
  const nan = Number.NaN;
  const table: Array<[string, DeliveryEvidence, string]> = [
    ["legit zero result R2", base, "legit_empty"],
    ["unattributed", ev({ unattributedCount: 1 }), "ambiguous_empty"],
    ["nonObject entries dropped", ev({ nonObjectEntries: 2 }), "ambiguous_empty"],
    ["partial ingest", ev({ partsDone: 0, partsTotal: 2 }), "incomplete"],
    ["not ready", ev({ providerReportedReady: false }), "incomplete"],
    ["status ready only", ev({ snapshotStatus: "ready" }), "incomplete"],
    ["page1 not fetched_empty", ev({ page1State: "incomplete" }), "ambiguous_empty"],
    ["evidence none", ev({ evidenceKind: "none" }), "ambiguous_empty"],
    ["evidence missing", ev({ evidenceKind: null }), "ambiguous_empty"],
    ["NaN delivered", ev({ deliveredUnits: nan }), "ambiguous_empty"],
    ["NaN record count", ev({ recordCount: nan }), "ambiguous_empty"],
    ["negative parts", ev({ partsTotal: -1 }), "ambiguous_empty"],
    ["estimate 0", ev({ estimatedUnits: 0 }), "ambiguous_empty"],
    ["null estimate", ev({ estimatedUnits: null }), "ambiguous_empty"],
    ["multi-page empty without R6", ev({ pagesRequested: 3, evidenceKind: "none", page1State: "incomplete" }), "ambiguous_empty"],
    ["multi-page, provider field, no proof", ev({ pagesRequested: 3, evidenceKind: "provider_page_field", provenEmptyPages: [] }), "ambiguous_empty"],
    ["multi-page, partial R6", ev({ pagesRequested: 3, evidenceKind: "provider_page_field", provenEmptyPages: [1, 2] }), "ambiguous_empty"],
    ["multi-page, full R6", ev({ pagesRequested: 3, evidenceKind: "provider_page_field", provenEmptyPages: [3, 1, 2], page1State: "fetched_empty" }), "legit_empty"],
    ["delivered", ev({ deliveredUnits: 60, recordCount: 60, recordsIngested: 60, page1State: "fetched_with_results" }), "delivered"],
    ["delivered count mismatch", ev({ deliveredUnits: 60, recordCount: 50 }), "incomplete"],
    ["delivered with fetched_empty", ev({ deliveredUnits: 60, recordCount: 60 }), "incomplete"],
    ["delivered partial", ev({ deliveredUnits: 60, recordCount: 60, partsTotal: 2, partsDone: 1, page1State: "fetched_with_results" }), "incomplete"],
    ["failed", ev({ snapshotStatus: "failed" }), "provider_failure"],
    ["canceled", ev({ snapshotStatus: "canceled" }), "provider_failure"],
    ["payload invalid", ev({ payloadInvalid: true }), "provider_failure"],
    ["empty with records", ev({ recordCount: 3 }), "incomplete"],
  ];
  it.each(table)("%s", (_n, e, want) => {
    expect(classifyDelivery(e)).toBe(want);
    expect(DELIVERY_CLASSES).toContain(classifyDelivery(e));
  });
  it("never throws on garbage and never yields legit_empty", () => {
    for (const g of [null, undefined, 5, "x", [], {}] as unknown[]) {
      expect(classifyDelivery(g as DeliveryEvidence)).not.toBe("legit_empty");
    }
  });
});

// Rows are built newest first: each new row gets an OLDER updated_at than the previous one.
let n = 0;
let t = 1_000_000;
const row = (consumed: number, estimated: number, reason: string | null): ReconciledSample =>
  ({ entryId: `e${String(n++).padStart(4, "0")}`, unitsEstimated: estimated, unitsConsumed: consumed, reason, updatedAt: t-- });
const good = (c = 72, e = 80): ReconciledSample => row(c, e, "dc:delivered");
const bad = (): ReconciledSample => row(40, 80, "dc:delivered"); // 50% > 25
const le = (): ReconciledSample => row(0, 80, "dc:legit_empty");
const amb = (): ReconciledSample => row(0, 80, "dc:ambiguous_empty");

describe("delivery class encoding", () => {
  it("round-trips every class and decodes only exact dc:<class>", () => {
    for (const c of DELIVERY_CLASSES) expect(decodeDeliveryClass(encodeDeliveryClass(c))).toBe(c);
    for (const v of [null, undefined, 5, "", "legit_empty", "DC:legit_empty", "dc:", "dc:LEGIT_EMPTY", "x:legit_empty", "dc:legit_empty ", " dc:legit_empty", "dc:dc:legit_empty"]) {
      expect(decodeDeliveryClass(v)).toBeNull();
    }
    expect(() => encodeDeliveryClass("weird" as never)).toThrow();
  });
});

describe("evaluateDriftTrip (4-of-5 anomalous + 5 legit-empty streak)", () => {
  it("result shape is stable", () => {
    expect(evaluateDriftTrip([good(), good(), good(), good(), good()])).toEqual({
      trip: false, reasons: [], anomalous: 0, evaluable: 5, legitEmptySkipped: 0, window: "ok",
    });
    expect(DRIFT_ANOMALY_TRIP_COUNT).toBe(4);
    expect(DEFAULT_BUDGET_CONFIG.driftTripPct).toBe(25);
  });
  it("69 vs 80 (13.75%) is not anomalous; 40 vs 80 (50%) is; exactly 25% is not (strict)", () => {
    expect(evaluateDriftTrip([good(69, 80), good(69, 80), good(69, 80), good(69, 80), good(69, 80)]).anomalous).toBe(0);
    expect(evaluateDriftTrip([good(40, 80), good(40, 80), good(40, 80), good(40, 80), good(40, 80)]).anomalous).toBe(5);
    expect(evaluateDriftTrip([good(60, 80), good(100, 80), good(60, 80), good(60, 80), good(60, 80)]).anomalous).toBe(0);
    expect(evaluateDriftTrip([good(101, 80), good(59, 80), good(60, 80), good(60, 80), good(60, 80)]).anomalous).toBe(2);
  });
  it("exactly 3 anomalous of 5 does not trip; 4 of 5 trips drift_ratio", () => {
    const three = evaluateDriftTrip([bad(), good(), bad(), good(), bad()]);
    expect(three).toMatchObject({ trip: false, anomalous: 3, evaluable: 5, window: "ok" });
    const four = evaluateDriftTrip([bad(), amb(), good(), bad(), bad()]);
    expect(four).toMatchObject({ trip: true, reasons: ["drift_ratio"], anomalous: 4, evaluable: 5 });
  });
  it("only the 5 newest evaluable count (older anomalies are outside the window)", () => {
    expect(evaluateDriftTrip([good(), good(), good(), good(), bad(), bad(), bad(), bad(), bad()])).toMatchObject({ trip: false, anomalous: 1 });
  });
  it("interspersed good/empty/anomalous: legit empties are skipped and never in the denominator", () => {
    const r = evaluateDriftTrip([le(), bad(), le(), good(), bad(), le(), le(), bad(), bad(), good()]);
    expect(r).toMatchObject({ trip: true, reasons: ["drift_ratio"], anomalous: 4, evaluable: 5, legitEmptySkipped: 4 });
    const r2 = evaluateDriftTrip([le(), good(), le(), good(), le(), good(), good(), le(), bad()]);
    expect(r2).toMatchObject({ trip: false, anomalous: 1, evaluable: 5, legitEmptySkipped: 4 });
  });
  it("5 legit empties trip the streak", () => {
    expect(evaluateDriftTrip([le(), le(), le(), le(), le()])).toEqual({
      trip: true, reasons: ["empty_streak"], anomalous: 0, evaluable: 0, legitEmptySkipped: 5, window: "insufficient_samples",
    });
  });
  it("4 legit empties + 1 delivered: no streak and insufficient_samples (1 evaluable), in every position", () => {
    for (let pos = 0; pos < 5; pos++) {
      const set = [le(), le(), le(), le()];
      set.splice(pos, 0, good());
      // re-stamp newest first in array order
      const stamped = set.map((x, i) => ({ ...x, updatedAt: 500 - i }));
      expect(evaluateDriftTrip(stamped)).toEqual({
        trip: false, reasons: [], anomalous: 0, evaluable: 1, legitEmptySkipped: 4, window: "insufficient_samples",
      });
    }
  });
  it("a streak is broken by an ambiguous empty (or any non-legit class) in the newest 5", () => {
    for (const breaker of [amb, good, bad, () => row(0, 80, "dc:incomplete"), () => row(0, 80, "dc:provider_failure"), () => row(0, 80, null), () => row(0, 80, "legit_empty")]) {
      const r = evaluateDriftTrip([le(), le(), breaker(), le(), le(), le(), le()]);
      expect(r.reasons).not.toContain("empty_streak");
      expect(r.window).toBe("insufficient_samples");
      expect(r.trip).toBe(false);
    }
  });
  it("streak and ratio are independent and can fire together", () => {
    const r = evaluateDriftTrip([le(), le(), le(), le(), le(), bad(), bad(), bad(), bad(), good()]);
    expect(r).toMatchObject({ trip: true, reasons: ["empty_streak", "drift_ratio"], anomalous: 4, evaluable: 5 });
  });
  it("fewer than 5 evaluable (including 0) never trips drift_ratio", () => {
    expect(evaluateDriftTrip([bad(), bad(), bad(), bad()])).toMatchObject({ trip: false, anomalous: 4, evaluable: 4, window: "insufficient_samples" });
    expect(evaluateDriftTrip([])).toEqual({ trip: false, reasons: [], anomalous: 0, evaluable: 0, legitEmptySkipped: 0, window: "insufficient_samples" });
    expect(evaluateDriftTrip([le(), le(), le(), le()])).toMatchObject({ trip: false, evaluable: 0, legitEmptySkipped: 4 });
  });
  it("unknown / NULL / non-dc / corrupt samples are always anomalous", () => {
    const set = [
      row(72, 80, null), row(72, 80, "delivered"), row(72, 80, "weird"), row(72, 80, "dc:nope"),
      row(Number.NaN, 80, "dc:delivered"), row(-1, 80, "dc:delivered"), row(10, 0, "dc:delivered"), row(5, Number.NaN, "dc:delivered"),
    ];
    for (let i = 0; i + 5 <= set.length; i++) {
      expect(evaluateDriftTrip(set.slice(i, i + 5).map((x, j) => ({ ...x, updatedAt: 100 - j })))).toMatchObject({ trip: true, anomalous: 5 });
    }
    expect(evaluateDriftTrip([null as unknown as ReconciledSample, good(), good(), good(), good()]).anomalous).toBe(1);
    expect(evaluateDriftTrip([{ ...good(), updatedAt: "x" }, good(), good(), good(), good()]).anomalous).toBe(1);
  });
  it("a dc:legit_empty row with contradictory numbers is evaluable and anomalous, not skipped", () => {
    const r = evaluateDriftTrip([row(40, 80, "dc:legit_empty"), row(0, 0, "dc:legit_empty"), good(), good(), good()]);
    expect(r).toMatchObject({ anomalous: 2, evaluable: 5, legitEmptySkipped: 0 });
  });
  it("newest-first ordering is recomputed: input order is irrelevant; equal updated_at ties break on entry_id desc", () => {
    const mk = (id: string, at: number, cls: "le" | "bad" | "good"): ReconciledSample =>
      ({ entryId: id, updatedAt: at, unitsEstimated: 80, unitsConsumed: cls === "le" ? 0 : cls === "bad" ? 40 : 72, reason: cls === "le" ? "dc:legit_empty" : "dc:delivered" });
    // six rows at the same instant: newest 5 by entry_id desc are f,e,d,c,b (all legit) -> streak; 'a' (bad) is the 6th
    const tie = [mk("a", 10, "bad"), mk("c", 10, "le"), mk("f", 10, "le"), mk("b", 10, "le"), mk("e", 10, "le"), mk("d", 10, "le")];
    expect(evaluateDriftTrip(tie).reasons).toEqual(["empty_streak"]);
    // same rows but 'z' sorts first at the tie: the streak is broken
    expect(evaluateDriftTrip([...tie, mk("z", 10, "good")]).reasons).toEqual([]);
    // shuffled input gives the same result
    const set = [mk("p1", 5, "bad"), mk("p2", 4, "bad"), mk("p3", 3, "good"), mk("p4", 2, "bad"), mk("p5", 1, "bad"), mk("p6", 9, "good"), mk("p7", 8, "good")];
    const a = evaluateDriftTrip(set);
    const b = evaluateDriftTrip([...set].reverse());
    expect(a).toEqual(b);
    expect(a).toMatchObject({ trip: false, anomalous: 2 }); // window p6,p7,p1,p2,p3 (p4, p5 are older)
  });
  it("month boundary: only the supplied current-period rows count (a rollover mid-window starts from zero)", () => {
    const oldPeriod = [bad(), bad(), bad(), bad(), bad()];
    expect(evaluateDriftTrip(oldPeriod).trip).toBe(true);
    const newPeriod = [bad(), bad()];
    expect(evaluateDriftTrip(newPeriod)).toMatchObject({ trip: false, window: "insufficient_samples", evaluable: 2 });
  });
  it("invalid driftTripPct or non-array input fails closed", () => {
    const set = [good(), good(), good(), good(), good()];
    expect(evaluateDriftTrip(set, { driftTripPct: Number.NaN })).toMatchObject({ trip: true, anomalous: 5 });
    expect(evaluateDriftTrip(set, { driftTripPct: -1 })).toMatchObject({ trip: true });
    expect(evaluateDriftTrip(null as unknown as ReconciledSample[])).toMatchObject({ trip: true, reasons: ["drift_ratio"] });
  });
  it("property (seeded): inserting legit empties never changes the evaluable window", () => {
    let seed = 12345;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    for (let i = 0; i < 300; i++) {
      const k = 5 + Math.floor(rnd() * 4);
      const evaluable = Array.from({ length: k }, () => row(Math.floor(rnd() * 160), 80, rnd() < 0.3 ? "dc:ambiguous_empty" : "dc:delivered"));
      const mixed: ReconciledSample[] = [];
      for (const e of evaluable) { if (rnd() < 0.3) mixed.push(le()); mixed.push(e); }
      const stamp = (xs: ReconciledSample[]) => xs.map((x, j) => ({ ...x, updatedAt: 10_000 - j }));
      const a = evaluateDriftTrip(stamp(evaluable));
      const b = evaluateDriftTrip(stamp(mixed));
      expect(b.anomalous).toBe(a.anomalous);
      expect(b.evaluable).toBe(a.evaluable);
      expect(b.reasons.includes("drift_ratio")).toBe(a.reasons.includes("drift_ratio"));
    }
  });
});
