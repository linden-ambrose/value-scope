// F1 (option B) through the REAL path: consumer -> trigger stage -> real Bright Data adapter (scripted HttpClient, open
// config) -> persisted ref -> poll to ready via the real markReady (open config) -> then the kill switch: deps built from
// readProviderConfig with SCRAPING_ENABLED not exactly "true" and the selector's deny client over a spy fetch. No raw SQL
// state preparation.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_DISABLED_CODE } from "../../../src/app/types";
import { handleSearchAdvance } from "../../../src/queue";
import { readProviderConfig } from "../../../src/providers/config";
import { createDenyRecorder, selectHttpClient } from "../../../src/providers/net-guard";
import { createBrightDataProvider } from "../../../src/providers/search";
import { PROVIDER_DISABLED_JOB_CODE } from "../../../src/stages/ingest";
import { cleanup, db, entry, restoreFlags } from "../db/ledger-helpers";
import { setExternalTrip, tripPeriod } from "../../../src/db/ledger";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import {
  SECRET, bdScenario, consumerDeps, info, jobOf, message, mkQJob, resetQWorld, searchOf, snapOf, spyFetch, sqlLog, type QWorld,
} from "./queue-fixtures";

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

const objs = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));

/** Open config -> trigger -> ready (download answers 503 so nothing is ingested). Returns the job, snapshot id and the message. */
async function readyRun() {
  const sc = bdScenario(w, objs(5));
  sc.downloadStatus = 503;
  const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
  const j = await mkQJob(w);
  const msg = message(j); // stage 'trigger': re-delivered unchanged later (stage is diagnostic only)
  const log = sqlLog();
  const t = await handleSearchAdvance(msg, info(w), consumerDeps(w, sc.provider, open, log.db));
  expect(t).toEqual({ kind: "retry", delaySeconds: 10, reason: "triggered" });
  const job = await jobOf(j.jobId);
  const snapshotId = job?.snapshot_id as string;
  expect((await snapOf(snapshotId))?.provider_ref).toBe(`${sc.providerSnapshotId}~p1`);
  w.clock.advance(11_000);
  const p = await handleSearchAdvance(msg, info(w, 2), consumerDeps(w, sc.provider, open, log.db));
  expect(p).toMatchObject({ kind: "retry", reason: "ingest_continue" });
  expect(await snapOf(snapshotId)).toMatchObject({ status: "ready", delivered_units: 0 });
  expect(sc.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  w.clock.advance(Math.max(1, (p as { delaySeconds: number }).delaySeconds) * 1000 + 1_000);
  return { j, msg, snapshotId, sc };
}

function closedDeps(env: Record<string, unknown>, target = sqlLog()) {
  const config = readProviderConfig(env, { liveTransportEnabled: true });
  const spy = spyFetch("never", []);
  const recorder = createDenyRecorder();
  const http = selectHttpClient({ config, fetch: spy.fetch, allowedHosts: ["api.brightdata.com"], recorder });
  const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
  return { deps: consumerDeps(w, provider, config, target.db), spy, recorder, log: target };
}

describe("F1: a run with a persisted ref under a closed live gate", () => {
  for (const [label, env] of [
    ["'false'", { SCRAPING_ENABLED: "false" }],
    ["typo 'TRUE'", { SCRAPING_ENABLED: "TRUE" }],
    ["typo ' true'", { SCRAPING_ENABLED: " true" }],
    ["undefined", {}],
  ] as const) {
    it(`SCRAPING_ENABLED ${label}: zero provider requests, ref kept, entry held, job+search failed, replay acks with no writes`, async () => {
      const { j, msg, snapshotId, sc } = await readyRun();
      const before = sc.requests.length;
      const c = closedDeps(env);
      const out = await handleSearchAdvance(msg, info(w, 3), c.deps);
      expect(out).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
      // the gate stops before any transport call
      expect(c.spy.calls).toEqual([]);
      expect(c.recorder.attempts).toEqual([]);
      expect(sc.requests.length).toBe(before);
      expect(c.log.sql.length).toBeLessThanOrEqual(45);
      // ref retained, snapshot never ingested/succeeded
      const s = await snapOf(snapshotId);
      expect(s?.provider_ref).toBe(`${sc.providerSnapshotId}~p1`);
      expect(s?.status).not.toBe("ingested");
      // ledger: held, never released; consumed = persisted delivered (0)
      expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: s?.delivered_units, units_reserved: 0, reason: PROVIDER_DISABLED_CODE });
      expect((await entry(BD, KEY, snapshotId))?.units_uncertain).toBeGreaterThan(0);
      // job failed (code pending NEEDS: 'provider_disabled' not yet an allowed last_error_code), search failed via failListing
      expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: PROVIDER_DISABLED_JOB_CODE, last_error_message: PROVIDER_DISABLED_CODE });
      expect(await searchOf(j.searchId)).toMatchObject({ status: "failed" });
      expect(w.alerts.filter((a) => a.code === "provider_disabled_hold")).toHaveLength(1);
      expect(w.alerts.some((a) => a.code === "trigger_rejected" || a.code === "stage_failed")).toBe(false);
      expect(JSON.stringify([w.alerts, w.logs])).not.toContain(SECRET);

      // repeated delivery of the same message: ack, zero writes, zero provider requests
      const entryBefore = await entry(BD, KEY, snapshotId);
      const again = closedDeps(env);
      w.clock.advance(120_000);
      expect(await handleSearchAdvance(msg, info(w, 4), again.deps)).toEqual({ kind: "ack", reason: "job_terminal" });
      expect(again.log.writes()).toEqual([]);
      expect(again.log.sql).toHaveLength(1);
      expect(again.spy.calls).toEqual([]);
      expect(again.recorder.attempts).toEqual([]);
      expect(await entry(BD, KEY, snapshotId)).toEqual(entryBefore);
    });
  }

  it("validated config without the live transport also holds (no request)", async () => {
    const { msg, snapshotId } = await readyRun();
    const config = readProviderConfig({ SCRAPING_ENABLED: "true" }); // liveTransportEnabled missing
    const recorder = createDenyRecorder();
    const spy = spyFetch("never", []);
    const http = selectHttpClient({ config, fetch: spy.fetch, allowedHosts: ["api.brightdata.com"], recorder });
    const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
    const out = await handleSearchAdvance(msg, info(w, 3), consumerDeps(w, provider, config, sqlLog().db));
    expect(out).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
    expect(spy.calls).toEqual([]);
    expect(recorder.attempts).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("a forged (spread) config object is not a validated config: held, no request", async () => {
    const { msg, snapshotId } = await readyRun();
    const forged = { ...readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true }) };
    const { deps, spy, recorder } = closedDeps({ SCRAPING_ENABLED: "false" });
    const out = await handleSearchAdvance(msg, info(w, 3), { ...deps, config: forged });
    expect(out).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
    expect(spy.calls).toEqual([]);
    expect(recorder.attempts).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("closed gate while the snapshot is still triggered (before ready): no poll, held, ref kept", async () => {
    const sc = bdScenario(w, objs(3));
    const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
    const j = await mkQJob(w);
    const msg = message(j);
    expect(await handleSearchAdvance(msg, info(w), consumerDeps(w, sc.provider, open, sqlLog().db))).toMatchObject({ kind: "retry", delaySeconds: 10 });
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    w.clock.advance(11_000);
    const c = closedDeps({ SCRAPING_ENABLED: "false" });
    expect(await handleSearchAdvance(msg, info(w, 2), c.deps)).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
    expect(sc.requests.filter((r) => r.url.includes("/progress/"))).toHaveLength(0);
    expect(c.recorder.attempts).toEqual([]);
    expect(await snapOf(snapshotId)).toMatchObject({ status: "triggered", provider_ref: `${sc.providerSnapshotId}~p1` });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: 0 });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed" });
  });

  for (const component of ["runtime_flag_off", "external_trip", "period_tripped", "switch_unreadable"] as const) {
    it(`whole effective switch with the CONFIG OPEN: ${component} => same hold, zero requests, replay acks with no writes`, async () => {
      const { j, msg, snapshotId, sc } = await readyRun();
      const before = sc.requests.length;
      const log = sqlLog();
      if (component === "runtime_flag_off") await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run(); // no ledger helper
      if (component === "external_trip") await setExternalTrip(w.ctx, "test");
      if (component === "period_tripped") await tripPeriod(w.ctx, BD, KEY, "test");
      if (component === "switch_unreadable") log.throwOn = { re: /FROM runtime_flags/, error: () => new Error("injected flags failure") };
      const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
      const out = await handleSearchAdvance(msg, info(w, 3), consumerDeps(w, sc.provider, open, log.db));
      expect(out).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
      expect(sc.requests.length).toBe(before);
      expect(log.sql.length).toBeLessThanOrEqual(45);
      expect((await snapOf(snapshotId))?.provider_ref).toBe(`${sc.providerSnapshotId}~p1`);
      expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held", reason: PROVIDER_DISABLED_CODE });
      expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_message: PROVIDER_DISABLED_CODE });
      expect(w.alerts.find((a) => a.code === "provider_disabled_hold")?.fields).toMatchObject({ reason: component, configReason: null });
      w.clock.advance(120_000);
      const again = sqlLog();
      expect(await handleSearchAdvance(msg, info(w, 4), consumerDeps(w, sc.provider, open, again.db))).toEqual({ kind: "ack", reason: "job_terminal" });
      expect(again.writes()).toEqual([]);
      expect(sc.requests.length).toBe(before);
    });
  }
});
