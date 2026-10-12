// Crash points through handleSearchAdvance with the REAL Bright Data adapter (scripted HttpClient, open config). A "crash"
// is an injected statement/request that never settles (the Worker is killed mid-delivery); the queue then redelivers the
// SAME message after the lease. Asserts: never a second trigger, never a release of a possibly-accepted run, replay safety.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSearchAdvance } from "../../../src/queue";
import { readProviderConfig } from "../../../src/providers/config";
import { cleanup, entry, restoreFlags } from "../db/ledger-helpers";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import { bdScenario, consumerDeps, crashes, info, jobOf, message, mkQJob, resetQWorld, snapOf, sqlLog, type BdScenario, type QJob, type QWorld, type SqlLog } from "./queue-fixtures";

const BD = "brightdata" as const;
const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
beforeEach(async () => {
  w = await resetQWorld(BD);
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());
afterAll(async () => {
  await cleanup(BD);
  await restoreFlags();
});

const open = () => readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
const objs = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));
const posts = (sc: BdScenario) => sc.requests.filter((r) => r.method === "POST").length;

function run(sc: BdScenario, j: QJob, attempt: number, log: SqlLog = sqlLog()) {
  return handleSearchAdvance(message(j), info(w, attempt), consumerDeps(w, sc.provider, open(), log.db));
}

/** Redelivers until ack (after each retry delay); asserts the statement cap for every delivery. */
async function finish(sc: BdScenario, j: QJob, first: number) {
  for (let a = first; a < first + 30; a++) {
    const log = sqlLog();
    const out = await run(sc, j, a, log);
    expect(log.sql.length).toBeLessThanOrEqual(45);
    if (out.kind === "ack") return out;
    w.clock.advance(out.delaySeconds * 1000 + 500);
  }
  throw new Error("did not finish");
}

async function terminalReplayIsNoop(sc: BdScenario, j: QJob, snapshotId: string) {
  const before = await entry(BD, KEY, snapshotId);
  const n = sc.requests.length;
  w.clock.advance(120_000);
  const log = sqlLog();
  expect(await run(sc, j, 50, log)).toEqual({ kind: "ack", reason: "job_terminal" });
  expect(log.writes()).toEqual([]);
  expect(sc.requests.length).toBe(n);
  expect(await entry(BD, KEY, snapshotId)).toEqual(before);
}

describe("crash points (Worker killed mid-delivery), then the same message is redelivered", () => {
  it("before send: the trigger request never left; redelivery HOLDS (outcome unknown, T2) and never triggers", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    sc.hangBeforePost = true;
    expect(await crashes(run(sc, j, 1))).toBe("crashed");
    expect(posts(sc)).toBe(0);
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await snapOf(snapshotId)).toMatchObject({ status: "requested", provider_ref: null });
    w.clock.advance(61_000);
    expect(await run(sc, j, 2)).toEqual({ kind: "ack", reason: "trigger_outcome_unknown" });
    expect(posts(sc)).toBe(0);
    const e = await entry(BD, KEY, snapshotId);
    expect(e).toMatchObject({ state: "uncertain_held", units_consumed: 0, units_reserved: 0 });
    expect(e?.units_uncertain).toBe(e?.units_estimated);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "trigger_outcome_unknown" });
    await terminalReplayIsNoop(sc, j, snapshotId);
    expect(posts(sc)).toBe(0);
  });

  it("after send, before the ref is stored: redelivery HOLDS and never sends a second trigger", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    const log = sqlLog();
    log.hangOn = /SET provider_ref/;
    expect(await crashes(run(sc, j, 1, log))).toBe("crashed");
    expect(posts(sc)).toBe(1);
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await snapOf(snapshotId)).toMatchObject({ status: "requested", provider_ref: null });
    w.clock.advance(61_000);
    expect(await run(sc, j, 2)).toEqual({ kind: "ack", reason: "trigger_outcome_unknown" });
    expect(posts(sc)).toBe(1);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
    await terminalReplayIsNoop(sc, j, snapshotId);
  });

  it("between download and ingest: redelivery resumes from the persisted offset; reconciled ONCE with the true count", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    expect(await run(sc, j, 1)).toMatchObject({ kind: "retry", delaySeconds: 10 });
    w.clock.advance(11_000);
    let crashed = false;
    for (let a = 2; a < 10 && !crashed; a++) {
      const log = sqlLog();
      log.hangOn = /INSERT INTO products/;
      const out = await crashes(run(sc, j, a, log));
      if (out === "crashed") crashed = true;
      else if (out.kind === "retry") w.clock.advance(out.delaySeconds * 1000 + 500);
      else throw new Error(`unexpected ${out.reason}`);
    }
    expect(crashed).toBe(true);
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await snapOf(snapshotId)).toMatchObject({ status: "ready", records_ingested: 0, delivered_units: 0 });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" }); // never released
    w.clock.advance(61_000);
    expect(await finish(sc, j, 3)).toEqual({ kind: "ack", reason: "completed" });
    expect(posts(sc)).toBe(1);
    expect(await snapOf(snapshotId)).toMatchObject({ status: "ingested", records_ingested: 5, delivered_units: 5 });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 5 });
    await terminalReplayIsNoop(sc, j, snapshotId);
  });

  it("between ingest (finalized) and L4: the entry stays reserved (never released; L13 owns it); redelivery acks with zero writes", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    await run(sc, j, 1);
    w.clock.advance(11_000);
    let crashed = false;
    for (let a = 2; a < 20 && !crashed; a++) {
      const log = sqlLog();
      log.hangOn = /SET state = 'reconciled'/;
      const out = await crashes(run(sc, j, a, log));
      if (out === "crashed") crashed = true;
      else if (out.kind === "retry") w.clock.advance(out.delaySeconds * 1000 + 500);
      else throw new Error(`unexpected ${out.reason}`);
    }
    expect(crashed).toBe(true);
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await jobOf(j.jobId)).toMatchObject({ status: "succeeded" });
    expect(await snapOf(snapshotId)).toMatchObject({ status: "ingested", delivered_units: 5 });
    const e = await entry(BD, KEY, snapshotId);
    expect(e).toMatchObject({ state: "reserved" });
    expect(e?.units_reserved).toBeGreaterThan(0);
    await terminalReplayIsNoop(sc, j, snapshotId);
    expect(posts(sc)).toBe(1);
  });

  it("between autoTrip and ack (the outcome was never applied): redelivery acks with zero writes; reconciled exactly once", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    expect(await finish(sc, j, 1)).toEqual({ kind: "ack", reason: "completed" });
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 5 });
    await terminalReplayIsNoop(sc, j, snapshotId);
    await terminalReplayIsNoop(sc, j, snapshotId);
    expect(posts(sc)).toBe(1);
  });
});
