// M4 end-to-end: the REAL Bright Data adapter (scripted fake HttpClient) through the trigger and ingest stages, real local D1.
// Verifies the `<snapshot_id>~p<N>` ref round trip through the persisted run binding, the adapter's snapshot cache, delivered
// units = ALL entries, delivery classification, and secret hygiene. No network: the global fetch guard must stay untouched.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { readProviderConfig } from "../../../src/providers/config";
import { createDenyRecorder, selectHttpClient } from "../../../src/providers/net-guard";
import { createBrightDataProvider, encodeRunRef } from "../../../src/providers/search";
import type { HttpClient, HttpRequest, HttpResponse } from "../../../src/providers/http-types";
import type { ProviderResult, SearchProvider } from "../../../src/internal/providers";
import { runIngestStage, type IngestStageResult } from "../../../src/stages/ingest";
import { runTriggerStage } from "../../../src/stages/trigger";
import { DEFAULT_PART_SIZE } from "../../../src/stages/statements";
import { cleanup, db as ledgerDb, entry, openReady, restoreFlags, SimClock } from "../db/ledger-helpers";
import { KEY, T0, claim, deps, fakeBody, ingestInput, jobRow, mkJob, pageRows, reclaim, searchRow, snap, triggerInput, type Job, type World } from "./stage-fixtures";

const BD = "brightdata" as const;
const SECRET = "BD-SECRET-TOKEN-e2e-5521f0c9";
const fetchGuard = vi.mocked(globalThis.fetch); // installed (throwing) by test/workers/setup.ts

// ---- scripted fake HttpClient (copy of the minimal needed pieces of test/unit/providers/search/fake-http.ts)
interface Reply { status: number; body: string }
interface Http { client: HttpClient; requests: HttpRequest[] }
function createHttp(handler: (req: HttpRequest, n: number) => Reply): Http {
  const requests: HttpRequest[] = [];
  const client: HttpClient = {
    async request(req): Promise<ProviderResult<HttpResponse>> {
      requests.push(req);
      const r = handler(req, requests.length);
      return { ok: true, value: { status: r.status, body: r.body, retryAfterMs: null } };
    },
  };
  return { client, requests };
}

let snapSeq = 0;
interface Scenario {
  http: Http;
  provider: SearchProvider;
  providerSnapshotId: string;
  logs: { event: string; fields: Record<string, unknown> }[];
  /** the "running" polls to answer before "ready" */
  setRunning(n: number): void;
}

let w: World;
function scenario(body: unknown, opts: { running?: number; ttl?: number } = {}): Scenario {
  const providerSnapshotId = `s_e2e_${++snapSeq}_${Math.random().toString(36).slice(2, 8)}`;
  let running = opts.running ?? 1;
  let polls = 0;
  const logs: Scenario["logs"] = [];
  const http = createHttp((r) => {
    if (r.method === "POST" && r.url.includes("/trigger")) return { status: 200, body: JSON.stringify({ snapshot_id: providerSnapshotId }) };
    if (r.url.includes(`/progress/${providerSnapshotId}`)) {
      polls++;
      return { status: 200, body: JSON.stringify({ status: polls <= running ? "running" : "ready" }) };
    }
    if (r.url.includes(`/snapshot/${providerSnapshotId}`)) return { status: 200, body: JSON.stringify(body) };
    return { status: 404, body: "" };
  });
  const provider = createBrightDataProvider({
    http: http.client,
    getCredential: () => SECRET,
    now: () => Number(w.clock.now()),
    logger: { log: (event, fields) => void logs.push({ event, fields: { ...fields } }) },
    ...(opts.ttl === undefined ? {} : { snapshotCacheTtlMs: opts.ttl }),
  });
  return { http, provider, providerSnapshotId, logs, setRunning: (n) => { running = n; } };
}

const objs = (n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => fakeBody(i + 1, over));

const downloads = (s: Scenario) => s.http.requests.filter((r) => r.url.includes("/snapshot/"));
const polls = (s: Scenario) => s.http.requests.filter((r) => r.url.includes("/progress/"));

let totalStatements: number[] = [];

beforeEach(async () => {
  await cleanup(BD);
  const clock = new SimClock(T0);
  const ctx = { db: ledgerDb, clock };
  await openReady(ctx, BD);
  w = { clock, ctx, logs: [] };
  totalStatements = [];
  dlTrace.length = 0;
  fetchGuard.mockClear();
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
});
afterAll(async () => {
  await cleanup(BD);
  await restoreFlags();
});

function stageDeps(s: Scenario) {
  return deps(w, s.provider);
}

async function trigger(s: Scenario, pages: 1 | 2 | 3 | 4 | 5 = 1): Promise<Job> {
  const j = await mkJob(w, pages);
  const r = await runTriggerStage(stageDeps(s), triggerInput(j, await claim(w, j)));
  expect(r).toMatchObject({ kind: "triggered", providerCalled: true });
  const row = await snap(j.snapshotId);
  expect(row).toMatchObject({ status: "triggered", provider_ref: encodeRunRef(s.providerSnapshotId, pages) });
  expect(row?.provider_ref).toBe(`${s.providerSnapshotId}~p${pages}`);
  return j;
}

/** cumulative snapshot download requests after each ingest delivery */
const dlTrace: number[] = [];
async function delivery(s: Scenario, j: Job, advance: number, input: Parameters<typeof ingestInput>[1] = {}): Promise<IngestStageResult> {
  const c = await reclaim(w, j, advance);
  const r = await runIngestStage(stageDeps(s), ingestInput(c, input));
  totalStatements.push(r.statements);
  dlTrace.push(downloads(s).length);
  expect(r.statements).toBeLessThanOrEqual(45);
  return r;
}

async function drive(s: Scenario, j: Job, input: Parameters<typeof ingestInput>[1] = {}, advance = 10_000): Promise<IngestStageResult> {
  let r = await delivery(s, j, advance, input);
  for (let i = 0; i < 30 && (r.kind === "poll_again" || r.kind === "ingest_continue"); i++) {
    r = await delivery(s, j, r.kind === "poll_again" ? r.delaySeconds * 1000 + 1_000 : 2_000, input);
  }
  return r;
}

/**
 * Every part-ingest delivery of one snapshot is served by ONE download (adapter cache, within TTL). The confirmation fetch
 * (offset = total, rawCount 0, hasMore false) after the final part is also served from the cache (M4 cost fix), so a clean
 * snapshot costs exactly one download unless the TTL passes.
 */
function expectCachedDownloads(s: Scenario): void {
  expect(dlTrace.length).toBeGreaterThan(1);
  expect(Math.min(...dlTrace)).toBe(1);
  const beforeLast = dlTrace[dlTrace.length - 2] as number;
  expect(beforeLast).toBe(1);
  expect(downloads(s).length).toBeLessThanOrEqual(2);
}

describe("brightdata adapter end to end through the stages", () => {
  it("65 entries (3 non-objects + duplicate ASIN): ref round trip, ONE download, delivered = all entries, dc:incomplete", async () => {
    const body: unknown[] = [...objs(62), fakeBody(1), null, "junk", 42];
    expect(body).toHaveLength(66); // 62 + duplicate + 3 non-objects
    body.splice(60, 1); // 65 entries total: 61 distinct + 1 duplicate + 3 non-objects
    expect(body).toHaveLength(65);
    const s = scenario(body, { running: 1 });
    const j = await trigger(s);

    const first = await delivery(s, j, 10_000);
    expect(first).toMatchObject({ kind: "poll_again" });
    expect(polls(s)).toHaveLength(1);
    expect(downloads(s)).toHaveLength(0);
    const r = await drive(s, j, {}, 16_000);
    expect(r).toMatchObject({ kind: "completed", deliveredUnits: 65, reconciled: true });

    // exactly the persisted ref's snapshot id on every poll/download; exactly one trigger
    expect(s.http.requests.filter((q) => q.method === "POST")).toHaveLength(1);
    for (const q of [...polls(s), ...downloads(s)]) expect(q.url).toContain(`/${s.providerSnapshotId}`);
    expect(polls(s)).toHaveLength(2); // running then ready
    expect(Math.ceil(65 / DEFAULT_PART_SIZE)).toBeGreaterThan(1);

    expect(await snap(j.snapshotId)).toMatchObject({ status: "ingested", delivered_units: 65, records_ingested: 65, provider_ref: `${s.providerSnapshotId}~p1` });
    expect(await entry(BD, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 65, reason: "dc:incomplete" });
    expect(await searchRow(j.searchId)).toMatchObject({ status: "enriching" });
    expect(await jobRow(j.jobId)).toMatchObject({ status: "succeeded" });
    expect(Math.max(...totalStatements)).toBeLessThanOrEqual(45);
  });

  it("clean 65 distinct objects => dc:delivered, delivered_units 65", async () => {
    const s = scenario(objs(65), { running: 0 });
    const j = await trigger(s);
    const r = await drive(s, j);
    expect(r).toMatchObject({ kind: "completed", deliveredUnits: 65, tripped: false });
    expectCachedDownloads(s);
    expect(await snap(j.snapshotId)).toMatchObject({ status: "ingested", delivered_units: 65, records_ingested: 65 });
    expect(await entry(BD, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 65, reason: "dc:delivered" });
  });

  it("the snapshot cache expires: a later delivery after the TTL re-downloads the snapshot (clock injected)", async () => {
    const s = scenario(objs(65), { running: 0 });
    const j = await trigger(s);
    // one delivery with a single part so parts remain; the cache holds the snapshot (hasMore = true keeps it)
    const r1 = await delivery(s, j, 10_000, { maxPartsPerInvocation: 1 });
    expect(r1.kind).toBe("ingest_continue");
    expect(downloads(s)).toHaveLength(1);
    const r2 = await delivery(s, j, 2_000, { maxPartsPerInvocation: 1 });
    expect(r2.kind).toBe("ingest_continue");
    expect(downloads(s)).toHaveLength(1); // within TTL: served from the adapter cache
    // pass the 60 s TTL
    const r3 = await delivery(s, j, 61_000, { maxPartsPerInvocation: 1 });
    expect(["ingest_continue", "completed"]).toContain(r3.kind);
    expect(downloads(s)).toHaveLength(2);
    const end = await drive(s, j, {}, 2_000);
    expect(end).toMatchObject({ kind: "completed", deliveredUnits: 65 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "ingested", delivered_units: 65, records_ingested: 65 });
    expect(await entry(BD, KEY, j.snapshotId)).toMatchObject({ units_consumed: 65, reason: "dc:delivered" });
  });

  // Regression guard: the confirmation fetch after the final part is served from the adapter cache (no second download).
  it("exactly ONE snapshot download in total for a clean 65-entry snapshot (confirmation fetch served from the cache)", async () => {
    const s = scenario(objs(65), { running: 0 });
    const j = await trigger(s);
    await drive(s, j);
    expect(downloads(s)).toHaveLength(1);
  });

  it("single page `[]` => dc:legit_empty, consumed 0", async () => {
    const s = scenario([], { running: 0 });
    const j = await trigger(s, 1);
    const r = await drive(s, j);
    expect(r).toMatchObject({ kind: "completed", deliveredUnits: 0, tripped: false });
    expect(await entry(BD, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 0, reason: "dc:legit_empty" });
  });

  it("3 pages, empty (also with the unverified `empty_pages` wrapper key) => dc:ambiguous_empty, no R6 proof persisted", async () => {
    for (const body of [[], { data: [] }, { data: [], empty_pages: [1, 2, 3] }]) {
      const s = scenario(body, { running: 0 });
      const j = await trigger(s, 3);
      const r = await drive(s, j);
      expect(r.kind).toBe("completed");
      expect(await entry(BD, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 0, reason: "dc:ambiguous_empty" });
      expect((await pageRows(j.searchId)).filter((p) => p.state === "fetched_empty" && p.page > 1)).toEqual([]);
      expect((await snap(j.snapshotId))?.proven_empty_pages ?? null).toBeNull();
    }
  });

  it("spoofed page_number 99 never yields fresh pages", async () => {
    const s = scenario([fakeBody(1, { page_number: 99 }), fakeBody(2, { page_number: 1 })], { running: 0 });
    const j = await trigger(s, 3);
    const r = await drive(s, j);
    expect(["completed", "failed"]).toContain(r.kind);
    const pages = await pageRows(j.searchId);
    expect(pages.some((p) => p.page === 99)).toBe(false);
    expect(pages.filter((p) => p.page > 1 && (p.state === "fetched" || p.state === "fetched_empty" || p.fetched_at !== null))).toEqual([]);
    expect(await snap(j.snapshotId)).toMatchObject({ delivered_units: 2 });
  });

  it("no Authorization value ever appears in any logged field; the client did receive it; global fetch untouched", async () => {
    const s = scenario([...objs(30), null], { running: 1 });
    const j = await trigger(s);
    await drive(s, j);
    const auth = s.http.requests.map((q) => q.headers?.["Authorization"]);
    expect(auth.length).toBeGreaterThan(3);
    for (const a of auth) expect(a).toBe(`Bearer ${SECRET}`);
    const all = JSON.stringify([w.logs, s.logs]);
    expect(w.logs.length + s.logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("Bearer");
    expect(all.toLowerCase()).not.toContain("authorization");
    expect(fetchGuard).not.toHaveBeenCalled();
    void (T0 as unknown as EpochMs);
  });

  it("F1: REAL adapter + selectHttpClient with SCRAPING_ENABLED=false on a ready snapshot => blocked_provider_disabled, zero transport calls, HOLD", async () => {
    const s = scenario(objs(5), { running: 0 });
    const j = await trigger(s);
    await ledgerDb.prepare("UPDATE fetch_snapshots SET status = 'ready' WHERE snapshot_id = ?1").bind(j.snapshotId).run();
    const spy = vi.fn(async () => ({ status: 200, body: "[]", headers: {} }));
    const recorder = createDenyRecorder();
    const closed = readProviderConfig({ SCRAPING_ENABLED: "false" }, { liveTransportEnabled: true });
    const http = selectHttpClient({ config: closed, fetch: spy as never, allowedHosts: ["api.brightdata.com"], recorder });
    const provider = createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
    const c = await reclaim(w, j, 10_000);
    const r = await runIngestStage(deps(w, provider, { config: closed }), ingestInput(c));
    expect(spy).not.toHaveBeenCalled();
    expect(recorder.attempts).toEqual([]); // the gate stops before any transport call
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "config_closed", configReason: "scraping_disabled", providerCalls: 0 });
    expect(await entry(BD, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: 0 });
    const row = await snap(j.snapshotId);
    expect(row?.provider_ref).toBe(`${s.providerSnapshotId}~p1`);
    expect(row?.status).not.toBe("ingested");
    expect(await searchRow(j.searchId)).toMatchObject({ status: "failed" });
    const job = await jobRow(j.jobId);
    expect(job).toMatchObject({ status: "failed" });
    expect(job?.last_error_code).toBeTruthy();
    expect((await pageRows(j.searchId)).filter((p) => p.fetched_at !== null)).toEqual([]);
  });
});
