// Admin late-ingest recovery (library): REAL Bright Data adapter over selectHttpClient with a spy fetch (no network). The held
// state is produced through the real path (consumer -> trigger -> ready -> F1 hold), never by raw SQL.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSearchAdvance } from "../../../src/queue";
import { adminLateIngest } from "../../../src/queue/late-ingest";
import { readProviderConfig } from "../../../src/providers/config";
import { createDenyRecorder, selectHttpClient } from "../../../src/providers/net-guard";
import { createBrightDataProvider } from "../../../src/providers/search";
import { cleanup, db, entry, restoreFlags } from "../db/ledger-helpers";
import { clearExternalTrip, setExternalTrip, tripPeriod, untripPeriod } from "../../../src/db/ledger";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import {
  SECRET, bdScenario, consumerDeps, crashes, info, jobOf, message, mkQJob, resetQWorld, searchOf, snapOf, spyFetch, sqlLog, type QWorld,
} from "./queue-fixtures";

const BD = "brightdata" as const;
const HOSTS = ["api.brightdata.com"];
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

const objs = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));
const openCfg = () => readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
const closedCfg = () => readProviderConfig({ SCRAPING_ENABLED: "false" }, { liveTransportEnabled: true });

function closedProvider() {
  const config = closedCfg();
  const http = selectHttpClient({ config, fetch: spyFetch("never", []).fetch, allowedHosts: HOSTS });
  return { config, provider: createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) }) };
}

/** consumer: trigger (open) -> ready (open, download 503) -> F1 hold (closed). */
async function heldRun(ready = true) {
  const sc = bdScenario(w, objs(5));
  sc.downloadStatus = 503;
  const j = await mkQJob(w);
  const msg = message(j);
  expect(await handleSearchAdvance(msg, info(w), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toMatchObject({ kind: "retry", delaySeconds: 10 });
  w.clock.advance(11_000);
  if (ready) {
    const p = await handleSearchAdvance(msg, info(w, 2), consumerDeps(w, sc.provider, openCfg(), sqlLog().db));
    expect(p).toMatchObject({ kind: "retry", reason: "ingest_continue" });
    w.clock.advance(5_000);
  }
  const c = closedProvider();
  expect(await handleSearchAdvance(msg, info(w, 3), consumerDeps(w, c.provider, c.config, sqlLog().db))).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
  const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
  expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
  return { j, sc, snapshotId };
}

function recoveryDeps(providerSnapshotId: string, body: unknown, config: unknown = openCfg()) {
  const spy = spyFetch(providerSnapshotId, body);
  const recorder = createDenyRecorder();
  const http = selectHttpClient({ config, fetch: spy.fetch, allowedHosts: HOSTS, recorder });
  const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
  const log = sqlLog();
  return { deps: consumerDeps(w, provider, config, log.db), spy, recorder, log };
}

describe("adminLateIngest", () => {
  it("gate closed => refused, zero requests, zero statements, no ledger change", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    for (const cfg of [closedCfg(), readProviderConfig({ SCRAPING_ENABLED: "true" }), { ...openCfg() }, null]) {
      const r = recoveryDeps(sc.providerSnapshotId, objs(5), cfg);
      const out = await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
      expect(out).toMatchObject({ kind: "refused", reason: "gate_closed", providerCalls: 0, statements: 0 });
      expect(r.spy.calls).toEqual([]);
      expect(r.recorder.attempts).toEqual([]);
      expect(r.log.sql).toEqual([]);
    }
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
  });

  it("gate open: downloads ONLY the stored ref (no trigger, no poll), L4 once from uncertain_held, listing untouched; replay is a no-op", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const snapBefore = await snapOf(snapshotId);
    const r = recoveryDeps(sc.providerSnapshotId, objs(5));
    const out = await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
    expect(out).toMatchObject({ kind: "reconciled", countedUnits: 5, consumed: 5, tripped: false });
    expect(out.statements).toBeLessThanOrEqual(45);
    expect(r.log.sql.length).toBe(out.statements);
    expect(r.spy.calls.length).toBeGreaterThanOrEqual(1);
    for (const c of r.spy.calls) {
      expect(c.method).toBe("GET");
      expect(c.url).toContain(`/snapshot/${sc.providerSnapshotId}`);
    }
    expect(r.spy.calls.some((c) => c.url.includes("/trigger") || c.url.includes("/progress/"))).toBe(false);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 5, units_uncertain: 0, units_reserved: 0 });
    // accounting only: the failed search/job/snapshot rows are not rewritten
    expect(await snapOf(snapshotId)).toEqual(snapBefore);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed" });
    expect(await searchOf(j.searchId)).toMatchObject({ status: "failed" });
    expect(r.log.writes().filter((s) => /fetch_snapshots|search_products|INSERT INTO products|UPDATE jobs|UPDATE searches/.test(s))).toEqual([]);
    expect(JSON.stringify([w.logs, w.alerts])).not.toContain(SECRET);

    const again = recoveryDeps(sc.providerSnapshotId, objs(5));
    const replay = await adminLateIngest(again.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
    expect(replay).toMatchObject({ kind: "noop", reason: "already_reconciled", providerCalls: 0 });
    expect(again.spy.calls).toEqual([]);
    expect(again.log.writes()).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 5 });
  });

  it("delivered > estimated => alert delivered_exceeds_estimate (uncapped consumed)", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const est = (await entry(BD, KEY, snapshotId))?.units_estimated as number;
    const r = recoveryDeps(sc.providerSnapshotId, objs(est + 7));
    const out = await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
    expect(out).toMatchObject({ kind: "reconciled", countedUnits: est + 7, consumed: est + 7, estimated: est });
    expect(w.alerts.find((a) => a.code === "delivered_exceeds_estimate")?.fields).toMatchObject({ estimated: est, delivered: est + 7, overBy: 7 });
  });

  it("provider_expires_at passed => refused, zero requests", async () => {
    const { j, sc, snapshotId } = await heldRun();
    w.clock.advance(31 * 86_400_000);
    const r = recoveryDeps(sc.providerSnapshotId, objs(5));
    expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "refused", reason: "expired", providerCalls: 0 });
    expect(r.spy.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("D2: still-triggered snapshot, poll not ready => exactly ONE poll, no download, no trigger, entry stays held", async () => {
    const { j, sc, snapshotId } = await heldRun(false);
    expect(await snapOf(snapshotId)).toMatchObject({ status: "triggered" });
    const r = recoveryDeps(sc.providerSnapshotId, objs(5)); // body is not a progress document => status unrecognised
    expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "not_ready_yet", providerCalls: 1 });
    expect(r.spy.calls).toHaveLength(1);
    expect(r.spy.calls[0]).toMatchObject({ method: "GET" });
    expect(r.spy.calls[0]?.url).toContain("/progress/");
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
    expect(await snapOf(snapshotId)).toMatchObject({ status: "triggered", delivered_units: 0 });
  });

  it("D2: still-triggered snapshot, poll ready => downloads the stored ref once, L4 from uncertain_held, never triggers", async () => {
    const { j, sc, snapshotId } = await heldRun(false);
    const calls: Array<{ url: string; method: string }> = [];
    const fetch = async (url: string, init: { method: string }) => {
      calls.push({ url, method: init.method });
      const ok = url.includes(sc.providerSnapshotId);
      const body = url.includes("/progress/") ? { status: "ready" } : objs(5);
      return { status: ok ? 200 : 404, headers: { get: () => null }, text: async () => (ok ? JSON.stringify(body) : "") };
    };
    const config = openCfg();
    const http = selectHttpClient({ config, fetch, allowedHosts: HOSTS, recorder: createDenyRecorder() });
    const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
    const out = await adminLateIngest(consumerDeps(w, provider, config, sqlLog().db), { jobId: j.jobId, snapshotId, actor: "admin-1" });
    expect(out).toMatchObject({ kind: "reconciled", countedUnits: 5 });
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(calls.some((c) => c.method === "POST" || c.url.includes("/trigger"))).toBe(false);
    expect(await entry(BD, KEY, snapshotId)).not.toMatchObject({ state: "uncertain_held" });
  });

  it("missing ref (trigger outcome unknown, T2 hold) => refused, zero requests", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    sc.hangBeforePost = true;
    expect(await crashes(handleSearchAdvance(message(j), info(w), consumerDeps(w, sc.provider, openCfg(), sqlLog().db)))).toBe("crashed");
    w.clock.advance(61_000);
    expect(await handleSearchAdvance(message(j), info(w, 2), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toEqual({ kind: "ack", reason: "trigger_outcome_unknown" });
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    const r = recoveryDeps(sc.providerSnapshotId, objs(5));
    expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "refused", reason: "no_provider_ref", providerCalls: 0 });
    expect(r.spy.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("reserved entry with a LIVE job => refused (job_not_terminal), zero requests", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    expect(await handleSearchAdvance(message(j), info(w), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toMatchObject({ kind: "retry" });
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    const r = recoveryDeps(sc.providerSnapshotId, objs(5));
    expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "refused", reason: "job_not_terminal", providerCalls: 0 });
    expect(r.spy.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
  });

  it("download failure => incomplete, no ledger change; at most 3 attempts per snapshot; invalid input refused", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    for (let i = 0; i < 3; i++) {
      const r = recoveryDeps("other-id", objs(5)); // 404 for the stored ref
      w.clock.advance(61_000); // past the adapter's snapshot cache
      expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "incomplete", providerCalls: 1 });
    }
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    const r = recoveryDeps(sc.providerSnapshotId, objs(5));
    expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "refused", reason: "attempts_exhausted", providerCalls: 0 });
    expect(r.spy.calls).toEqual([]);
    for (const bad of [{ jobId: "x", snapshotId, actor: "a" }, { jobId: j.jobId, snapshotId: "snap_bad", actor: "a" }, { jobId: j.jobId, snapshotId, actor: "" }]) {
      expect(await adminLateIngest(r.deps, bad)).toMatchObject({ kind: "refused", reason: "invalid_input", statements: 0 });
    }
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
  });

  it("F1: the whole effective switch is required (accounting-only still needs it): each closed component => refused, zero requests, no ledger change", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    const cases: [string, () => Promise<void>, () => Promise<void>][] = [
      ["runtime_flag_off", () => db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run().then(() => undefined),
        () => db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run().then(() => undefined)],
      ["external_trip", () => setExternalTrip(w.ctx, "test"), () => clearExternalTrip(w.ctx)],
      ["period_tripped", () => tripPeriod(w.ctx, BD, KEY, "test").then(() => undefined), () => untripPeriod(w.ctx, BD, KEY).then(() => undefined)],
    ];
    for (const [reason, close, reopen] of cases) {
      await close();
      const r = recoveryDeps(sc.providerSnapshotId, objs(5));
      expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "refused", reason: "switch_closed", switch: reason, providerCalls: 0 });
      expect(r.spy.calls).toEqual([]);
      await reopen();
    }
    const r = recoveryDeps(sc.providerSnapshotId, objs(5));
    r.log.throwOn = { re: /FROM runtime_flags/, error: () => new Error("injected") };
    expect(await adminLateIngest(r.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "refused", reason: "switch_closed", switch: "switch_unreadable" });
    expect(r.spy.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    // reopened: the recovery proceeds (the attempt counter was never touched by the refusals)
    const ok = recoveryDeps(sc.providerSnapshotId, objs(5));
    expect(await adminLateIngest(ok.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "reconciled", countedUnits: 5 });
  });

  // QA minor 2(a): the runtime flags are re-checked before every provider request after the first of the delivery (a later part,
  // or part 0 right after the D2 poll). The flag is flipped by the spy fetch's response (side effect), i.e. strictly in between.
  const flagOff = () => db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();
  function flippingDeps(providerSnapshotId: string, flipOn: "progress" | "snapshot") {
    const calls: Array<{ url: string; method: string }> = [];
    const fetch = async (url: string, init: { method: string }) => {
      calls.push({ url, method: init.method });
      const ok = url.includes(providerSnapshotId);
      const isProgress = url.includes("/progress/");
      const body = isProgress ? { status: "ready" } : objs(5);
      if (ok && ((flipOn === "progress" && isProgress) || (flipOn === "snapshot" && !isProgress))) await flagOff();
      return { status: ok ? 200 : 404, headers: { get: () => null }, text: async () => (ok ? JSON.stringify(body) : "") };
    };
    const config = openCfg();
    const http = selectHttpClient({ config, fetch, allowedHosts: HOSTS, recorder: createDenyRecorder() });
    const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
    return { calls, deps: consumerDeps(w, provider, config, sqlLog().db, { partSize: 2 }) };
  }

  it("QA minor 2(a): flag flipped after part 1 of a multi-part recovery => incomplete switch_closed, no further request, entry stays held", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    const f = flippingDeps(sc.providerSnapshotId, "snapshot");
    const out = await adminLateIngest(f.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
    expect(out).toMatchObject({ kind: "incomplete", reason: "switch_closed", providerCalls: 1 });
    expect(out.statements).toBeLessThanOrEqual(45);
    expect(f.calls.filter((c) => c.url.includes("/snapshot/"))).toHaveLength(1);
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    // flag restored: the recovery (second attempt of three) completes over all three parts
    await db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run();
    const ok = recoveryDeps(sc.providerSnapshotId, objs(5));
    expect(await adminLateIngest({ ...ok.deps, partSize: 2 }, { jobId: j.jobId, snapshotId, actor: "admin-1" })).toMatchObject({ kind: "reconciled", countedUnits: 5, providerCalls: 3 });
  });

  it("QA minor 2(a): D2 poll flips the flag => part 0 is not requested in the same delivery, entry stays held", async () => {
    const { j, sc, snapshotId } = await heldRun(false);
    const before = await entry(BD, KEY, snapshotId);
    const f = flippingDeps(sc.providerSnapshotId, "progress");
    const out = await adminLateIngest(f.deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
    expect(out).toMatchObject({ kind: "incomplete", reason: "switch_closed", providerCalls: 1 });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toContain("/progress/");
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    expect(await snapOf(snapshotId)).toMatchObject({ status: "triggered", delivered_units: 0 });
  });

  it("worst case: D2 poll + 24 parts in ONE delivery stays within the documented 37 statements (limit 45); all counted", async () => {
    for (const withPoll of [true, false]) {
      w = await resetQWorld(BD);
      const { j, sc, snapshotId } = await heldRun(!withPoll);
      let part = 0;
      const provider = {
        ...sc.provider,
        poll: async () => ({ ok: true as const, value: { status: "ready" as const, statusRecognised: true } }),
        fetchPart: async () => {
          part++;
          return { ok: true as const, value: { records: [], rawCount: 1, dropped: 1, hasMore: part < 24, emptyPages: [] } };
        },
      } as unknown as typeof sc.provider;
      const log = sqlLog();
      const deps = consumerDeps(w, provider, openCfg(), log.db, { partSize: 1, maxPartsPerInvocation: 24 });
      const out = await adminLateIngest(deps, { jobId: j.jobId, snapshotId, actor: "admin-1" });
      expect(out).toMatchObject({ kind: "reconciled", countedUnits: 24 + 0, providerCalls: withPoll ? 25 : 24 });
      expect(part).toBe(24);
      expect(log.sql.length).toBe(out.statements); // every statement of the delivery went through the counter
      expect(out.statements).toBeLessThanOrEqual(withPoll ? 37 : 36);
      expect(out.statements).toBeLessThanOrEqual(45);
      expect(out.statements).toBeGreaterThanOrEqual(24); // non-vacuous: >= one flag re-check per extra request
      expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 24 });
    }
  });
});

describe("transport deny through the real consumer (gate open, deny transport)", () => {
  it("trigger denied: job search_capacity_reached, search failed scraping_disabled, snapshot released, no cooldown, no second start", async () => {
    const sc = bdScenario(w, objs(1));
    let starts = 0;
    const provider = {
      ...sc.provider,
      start: async () => {
        starts++;
        return { ok: false as const, error: { kind: "permanent" as const, code: "live_calls_disabled", retryAfterMs: null, httpStatus: null } };
      },
    } as unknown as typeof sc.provider;
    const j = await mkQJob(w);
    const out = await handleSearchAdvance(message(j), info(w), consumerDeps(w, provider, openCfg(), sqlLog().db));
    expect(out).toMatchObject({ kind: "ack" });
    expect(starts).toBe(1);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "search_capacity_reached" });
    expect(await searchOf(j.searchId)).toMatchObject({ status: "failed", failure_code: "search_capacity_reached" });
    expect(await db.prepare("SELECT capacity_reason FROM searches WHERE search_id = ?1").bind(j.searchId).first()).toEqual({ capacity_reason: "scraping_disabled" });
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "released" });
    // replay of the same message: terminal job, no further provider call
    await handleSearchAdvance(message(j), info(w, 2), consumerDeps(w, provider, openCfg(), sqlLog().db));
    expect(starts).toBe(1);
  });
});
