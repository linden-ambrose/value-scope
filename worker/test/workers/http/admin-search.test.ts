// Admin cancel, late-ingest and budget resolve over a REAL held state (consumer -> trigger -> ready -> F1 hold, as in
// queue/search-consumer-late-ingest.test.ts). The real Bright Data adapter runs over a spy FetchLike (no network); the
// global fetch guard must stay uncalled.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CancelSearchResponse } from "@valuescope/contracts";
import type { SearchConsumerDeps } from "../../../src/app/types";
import { buildHttpDeps } from "../../../src/http/app-deps";
import type { Env } from "../../../src/index";
import { handleSearchAdvance } from "../../../src/queue";
import { readProviderConfig } from "../../../src/providers/config";
import { createDenyRecorder, selectHttpClient } from "../../../src/providers/net-guard";
import { createBrightDataProvider } from "../../../src/providers/search";
import { cleanup, entry, restoreFlags } from "../db/ledger-helpers";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import {
  SECRET, bdScenario, consumerDeps, info, jobOf, message, mkQJob, resetQWorld, searchOf, snapOf, spyFetch, sqlLog, type QWorld,
} from "../queue/queue-fixtures";
import { adminHarness, expectAdminHeaders, json, type AdminHarness } from "./admin-fixtures";
import { resetDb } from "./http-fixtures";

const BD = "brightdata" as const;
const HOSTS = ["api.brightdata.com"];
const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
let current: { deps: SearchConsumerDeps; spy: { calls: { url: string; method: string }[] } } | null = null;
let lateCalls = 0;

beforeEach(async () => {
  w = await resetQWorld(BD); // first: removes this provider's fetch_snapshots (FK to jobs) before resetDb clears jobs
  await resetDb();
  current = null;
  lateCalls = 0;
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
async function heldRun() {
  const sc = bdScenario(w, objs(5));
  sc.downloadStatus = 503;
  const j = await mkQJob(w);
  const msg = message(j);
  expect(await handleSearchAdvance(msg, info(w), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toMatchObject({ kind: "retry", delaySeconds: 10 });
  w.clock.advance(11_000);
  expect(await handleSearchAdvance(msg, info(w, 2), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toMatchObject({ kind: "retry", reason: "ingest_continue" });
  w.clock.advance(5_000);
  const c = closedProvider();
  expect(await handleSearchAdvance(msg, info(w, 3), consumerDeps(w, c.provider, c.config, sqlLog().db))).toEqual({ kind: "ack", reason: "provider_disabled_hold" });
  const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
  expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
  return { j, sc, snapshotId };
}

/** Sets the deps the late-ingest route will receive (a fresh spy each time). */
function arm(providerSnapshotId: string, body: unknown, config: unknown = openCfg()) {
  const spy = spyFetch(providerSnapshotId, body);
  const http = selectHttpClient({ config, fetch: spy.fetch, allowedHosts: HOSTS, recorder: createDenyRecorder() });
  const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
  current = { deps: consumerDeps(w, provider, config, sqlLog().db), spy };
  return spy;
}

function h(): AdminHarness {
  const a = adminHarness({
    providerId: BD,
    lateIngestDeps: () => {
      lateCalls++;
      if (current === null) throw new Error("not armed");
      return current.deps;
    },
  });
  a.clock.t = Number(w.clock.now());
  return a;
}
const sync = (a: AdminHarness) => void (a.clock.t = Number(w.clock.now()));
const late = (a: AdminHarness, searchId: string) => a.admin(`/api/admin/searches/${searchId}/late-ingest`, { method: "POST" });

async function noLeak(res: Response, ...ids: string[]): Promise<void> {
  const text = await res.clone().text();
  for (const id of ids) expect(text).not.toContain(id);
  expect(text).not.toMatch(/snap_|provider_ref|brightdata|entry_id|BD-SECRET/i);
}

describe("POST /api/admin/searches/{id}/cancel", () => {
  it("in-flight run with a reserved entry and a snapshot row => canceled, entry HELD (uncertain_held, never released); replay 200 same summary", async () => {
    const sc = bdScenario(w, objs(5));
    const j = await mkQJob(w);
    expect(await handleSearchAdvance(message(j), info(w), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toMatchObject({ kind: "retry" });
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    const a = h();
    const res = await a.admin(`/api/admin/searches/${j.searchId}/cancel`, { method: "POST" });
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    const b = await json<CancelSearchResponse>(res);
    expect(Object.keys(b)).toEqual(["search"]);
    expect(b.search).toMatchObject({ searchId: j.searchId, status: "failed", failure: { code: "canceled" } });
    await noLeak(res, snapshotId, sc.providerSnapshotId);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "canceled_by_admin" });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held" });
    const before = await entry(BD, KEY, snapshotId);

    const again = await a.admin(`/api/admin/searches/${j.searchId}/cancel`, { method: "POST", raw: "{}" });
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(b);
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    expect(sc.requests.filter((r) => r.method === "POST")).toHaveLength(1); // the original trigger only
  });

  it("unknown or malformed search id => 404", async () => {
    const a = h();
    expect((await a.admin("/api/admin/searches/srch_zzzzzzzzzzzzzzzzzzzz/cancel", { method: "POST" })).status).toBe(404);
    expect((await a.admin("/api/admin/searches/nope/cancel", { method: "POST" })).status).toBe(404);
  });
});

describe("POST /api/admin/searches/{id}/late-ingest", () => {
  it("gate closed => 200 refused gate_closed, ZERO provider calls, no ledger change", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    const spy = arm(sc.providerSnapshotId, objs(5), closedCfg());
    const a = h();
    const res = await late(a, j.searchId);
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    expect(await json(res)).toEqual({ outcome: "refused", reason: "gate_closed" });
    expect(spy.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    await noLeak(res, snapshotId, sc.providerSnapshotId);
  });

  it("production composition (buildHttpDeps: deny transport, SCRAPING_ENABLED not 'true') => refused gate_closed, no network", async () => {
    const { j, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    const prod = buildHttpDeps(env as unknown as Env);
    const a = adminHarness({ providerId: BD, lateIngestDeps: prod.lateIngestDeps });
    sync(a);
    const res = await late(a, j.searchId);
    expect(await json(res)).toEqual({ outcome: "refused", reason: "gate_closed" });
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
  });

  it("gate open (injected fake transport): reconciles once with the counted units, never triggers; replay is a noop with zero calls", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const snapBefore = await snapOf(snapshotId);
    const spy = arm(sc.providerSnapshotId, objs(5));
    const a = h();
    const res = await late(a, j.searchId);
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    expect(await json(res)).toEqual({ outcome: "reconciled", countedUnits: 5 });
    await noLeak(res, snapshotId, sc.providerSnapshotId);
    expect(spy.calls.length).toBeGreaterThanOrEqual(1);
    expect(spy.calls.every((c) => c.method === "GET" && c.url.includes(`/snapshot/${sc.providerSnapshotId}`))).toBe(true);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 5 });
    expect(await snapOf(snapshotId)).toEqual(snapBefore);
    expect(await searchOf(j.searchId)).toMatchObject({ status: "failed" });

    const spy2 = arm(sc.providerSnapshotId, objs(5));
    const replay = await late(a, j.searchId);
    expect(await json(replay)).toEqual({ outcome: "noop", reason: "already_reconciled" });
    expect(spy2.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 5 });
    expect(a.records.join("\n")).not.toMatch(/CANARY|tok3n|Bearer/);
  });

  it("attempt cap: 3 incomplete downloads (no ledger change), then refused attempts_exhausted with zero calls", async () => {
    const { j, sc, snapshotId } = await heldRun();
    const before = await entry(BD, KEY, snapshotId);
    const a = h();
    for (let i = 0; i < 3; i++) {
      w.clock.advance(61_000);
      sync(a);
      const spy = arm("other-id", objs(5)); // 404 for the stored ref
      expect(await json(await late(a, j.searchId))).toMatchObject({ outcome: "incomplete" });
      expect(spy.calls).toHaveLength(1);
    }
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
    const spy = arm(sc.providerSnapshotId, objs(5));
    expect(await json(await late(a, j.searchId))).toEqual({ outcome: "refused", reason: "attempts_exhausted" });
    expect(spy.calls).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toEqual(before);
  });

  it("unknown search => 404 (deps never built); a search whose job has no snapshot => refused no_snapshot", async () => {
    const a = h();
    expect((await late(a, "srch_zzzzzzzzzzzzzzzzzzzz")).status).toBe(404);
    const j = await mkQJob(w);
    expect(await json(await late(a, j.searchId))).toEqual({ outcome: "refused", reason: "no_snapshot" });
    expect(lateCalls).toBe(0);
    const bad = await a.admin(`/api/admin/searches/${j.searchId}/late-ingest`, { body: { jobId: "x" } });
    expect(bad.status).toBe(400);
  });
});

describe("POST /api/admin/budget/resolve over a held entry", () => {
  it("L7 consumed once (changed:true), replay and a later 'released' are changed:false; never touches another entry", async () => {
    const { snapshotId } = await heldRun();
    const a = h();
    const r1 = await a.admin("/api/admin/budget/resolve", { body: { entryId: snapshotId, consumed: 4 } });
    expect(r1.status).toBe(200);
    expectAdminHeaders(r1);
    const b1 = await json<{ changed: boolean; budget: { periodKey: string; uncertain: number } }>(r1);
    expect(b1).toMatchObject({ changed: true, budget: { periodKey: KEY, uncertain: 0 } });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 4 });
    expect(await json(await a.admin("/api/admin/budget/resolve", { body: { entryId: snapshotId, consumed: 4 } }))).toEqual({ ...b1, changed: false });
    expect((await json<{ changed: boolean }>(await a.admin("/api/admin/budget/resolve", { body: { entryId: snapshotId, consumed: "released" } }))).changed).toBe(false);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 4 });
  });
});
