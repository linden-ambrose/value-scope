// Shared fixtures for the stage tests (M4 P4). Not a test file. Real local D1; providers are FAKES only.
import type { EpochMs } from "@valuescope/contracts";
import { claimJob, type ClaimedJob } from "../../../src/db/jobs";
import type { LedgerCtx } from "../../../src/db/ledger";
import { createSearchAndJob } from "../../../src/db/search";
import type { ProviderResult, SearchProvider } from "../../../src/internal/providers";
import { readProviderConfig, type ProviderConfig } from "../../../src/providers/config";
import { createFakeSearchProvider, fakeBody, type FakeSearchProvider, type FakeSearchScript } from "../../../src/providers/search/fake";
import type { StageDeps } from "../../../src/stages/deps";
import type { IngestStageInput } from "../../../src/stages/ingest";
import type { TriggerStageInput } from "../../../src/stages/trigger";
import { MIN, SimClock, at, cleanup, db, openReady, uid } from "../db/ledger-helpers";

export const P = "fake" as const;
export const KEY = "2032-05";
export const T0 = at("2032-05-12T12:00:00Z");
export const FRESH = { searchListFreshMs: 7 * 86_400_000, emptyPageFreshMs: 86_400_000 } as const;
export const SENTINEL = "SENTINEL-SECRET-7f3a9c";

export { db, MIN, uid, fakeBody };

export interface World {
  clock: SimClock;
  ctx: LedgerCtx;
  logs: { event: string; fields: Record<string, unknown> }[];
}

export async function resetWorld(): Promise<World> {
  await cleanup(P);
  const clock = new SimClock(T0);
  const ctx: LedgerCtx = { db, clock };
  await openReady(ctx, P);
  return { clock, ctx, logs: [] };
}

export function openConfig(): ProviderConfig {
  return readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
}

/** A provider wrapper that counts every method call and lets a test override one method. */
export interface Recording extends SearchProvider {
  readonly inner: FakeSearchProvider;
  readonly counts: { start: number; poll: number; fetchPart: number };
  override: Partial<Pick<SearchProvider, "start" | "poll" | "fetchPart">>;
}

export function recording(script: FakeSearchScript = {}): Recording {
  const inner = createFakeSearchProvider(script);
  const counts = { start: 0, poll: 0, fetchPart: 0 };
  const rec: Recording = {
    id: inner.id,
    capabilities: inner.capabilities,
    inner,
    counts,
    override: {},
    async start(req, signal) {
      counts.start++;
      return (rec.override.start ?? inner.start)(req, signal);
    },
    async poll(run, signal) {
      counts.poll++;
      return (rec.override.poll ?? inner.poll)(run, signal);
    },
    async fetchPart(req, signal) {
      counts.fetchPart++;
      return (rec.override.fetchPart ?? inner.fetchPart)(req, signal);
    },
  };
  return rec;
}

export function deps(w: World, provider: SearchProvider, over: Partial<StageDeps> = {}): StageDeps {
  return {
    db,
    clock: w.clock,
    provider,
    config: openConfig(),
    ledgerCtx: w.ctx,
    logger: { log: (event, fields) => void w.logs.push({ event, fields: { ...fields } }) },
    signal: new AbortController().signal,
    recordTriggeredOptions: { retryDelaysMs: [] },
    ...over,
  };
}

export interface Job {
  readonly searchId: string;
  readonly jobId: string;
  readonly snapshotId: string;
  readonly pages: 1 | 2 | 3 | 4 | 5;
}

export async function mkJob(w: World, pages: 1 | 2 | 3 | 4 | 5 = 1): Promise<Job> {
  const searchId = uid("srch-stg");
  const jobId = uid("ledt-stg-job");
  const q = uid("protein bars");
  const r = await createSearchAndJob(db, {
    searchId, jobId, searchKey: `US|${q}|${pages}`, queryKey: `US|${q}`, marketplace: "US", queryNormalized: q, queryDisplay: q,
    pagesRequested: pages, previousSearchId: null, now: Number(w.clock.now()) as EpochMs, deadlineAt: (Number(w.clock.now()) + 30 * MIN) as EpochMs,
  });
  if (!r.created) throw new Error("search not created");
  return { searchId, jobId, snapshotId: uid("ledt-stg-snap"), pages };
}

export async function claim(w: World, j: Job): Promise<ClaimedJob> {
  const c = await claimJob(db, w.clock, j.jobId);
  if (c === null) throw new Error("claim failed");
  return c;
}

export function triggerInput(j: Job, c: ClaimedJob, over: Partial<TriggerStageInput> = {}): TriggerStageInput {
  return {
    claim: { jobId: c.jobId, attempts: c.attempts, leaseUntil: c.leaseUntil, snapshotId: c.snapshotId },
    searchId: j.searchId,
    newSnapshotId: j.snapshotId,
    pages: j.pages,
    queryClass: "curated",
    marketplace: "US",
    query: "protein bars",
    ...over,
  };
}

export function ingestInput(c: ClaimedJob, over: Partial<IngestStageInput> = {}): IngestStageInput {
  return { claim: { jobId: c.jobId, attempts: c.attempts }, ...FRESH, ...over };
}

/** Waits (simulated) until the job is claimable again and claims it. */
export async function reclaim(w: World, j: Job, advanceMs = 61_000): Promise<ClaimedJob> {
  w.clock.advance(advanceMs);
  return claim(w, j);
}

export async function snap(id: string): Promise<{ status: string; provider_ref: string | null; delivered_units: number; records_ingested: number; parts_total: number | null; parts_done: number; proven_empty_pages: string | null } | null> {
  return db.prepare("SELECT status, provider_ref, delivered_units, records_ingested, parts_total, parts_done, proven_empty_pages FROM fetch_snapshots WHERE snapshot_id = ?1").bind(id).first();
}
export async function snapCount(): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM fetch_snapshots WHERE provider = ?1").bind(P).first<{ n: number }>())?.n ?? -1;
}
export async function searchRow(id: string): Promise<{ status: string; failure_code: string | null } | null> {
  return db.prepare("SELECT status, failure_code FROM searches WHERE search_id = ?1").bind(id).first();
}
export async function jobRow(id: string): Promise<{ status: string; stage: string; last_error_code: string | null; trigger_attempts: number; stage_attempts: number; poll_count: number } | null> {
  return db.prepare("SELECT status, stage, last_error_code, trigger_attempts, stage_attempts, poll_count FROM jobs WHERE job_id = ?1").bind(id).first();
}
export async function pageRows(searchId: string): Promise<{ page: number; state: string; fetched_at: number | null }[]> {
  return (await db.prepare("SELECT page, state, fetched_at FROM page_fetch_state WHERE search_id = ?1 ORDER BY page").bind(searchId).all<{ page: number; state: string; fetched_at: number | null }>()).results;
}

export const err = <T>(kind: "transient" | "permanent" | "rate_limited" | "outcome_unknown" | "invalid_payload", code = "x", retryAfterMs: number | null = null): ProviderResult<T> => ({
  ok: false, error: { kind, code, retryAfterMs, httpStatus: null },
});

/** Independent test-side statement meter (each executed statement, each batch member). Not the stage's own counter. */
export interface Meter {
  readonly db: typeof db;
  count: number;
  readonly perDelivery: number[];
  /** Ends a delivery: records and resets the count. */
  cut(): number;
}
export function meter(): Meter {
  const raw = new WeakMap<object, D1PreparedStatement>();
  const m: Meter = {
    db: undefined as unknown as typeof db,
    count: 0,
    perDelivery: [],
    cut() {
      const n = m.count;
      m.perDelivery.push(n);
      m.count = 0;
      return n;
    },
  };
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const o = {
      bind: (...a: unknown[]) => wrap(s.bind(...a)),
      first: (c?: string) => { m.count++; return c === undefined ? s.first() : s.first(c); },
      run: () => { m.count++; return s.run(); },
      all: () => { m.count++; return s.all(); },
      raw: (x?: unknown) => { m.count++; return s.raw(x as never); },
    };
    raw.set(o, s);
    return o as unknown as D1PreparedStatement;
  };
  (m as { db: typeof db }).db = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (st: D1PreparedStatement[]) => { m.count += st.length; return db.batch(st.map((x) => raw.get(x) ?? x)); },
    exec: (q: string) => { m.count++; return db.exec(q); },
    dump: () => db.dump(),
  } as unknown as typeof db;
  return m;
}

/** Provider-shaped body with an embedded per-serving panel and a valid UPC (worst-case-ish statement load). */
export function panelBody(i: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return fakeBody(i, {
    upc: "036000291452",
    nutrition_facts: { amount_per: "Amount per serving", serving_size: "1 bar (60 g)", servings_per_container: "12", calories: "200 kcal", protein: "20 g", total_fat: "8 g", carbohydrates: "22 g", sodium: "0.2 g" },
    ...over,
  });
}
