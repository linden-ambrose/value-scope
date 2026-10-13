// M8 drills: daily retention prune (dry-run default, exact-string apply gate) and the hourly ops_snapshot, through the
// real scheduled shell over local D1 with fakes. No provider is ever started/polled/downloaded; fetch is guarded.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAppDeps, type AppDeps } from "../../../src/app/compose";
import { CRONS, runScheduled } from "../../../src/app/scheduled";
import { countingDb } from "../../../src/stages/statements";
import type { Db } from "../../../src/db/core";
import { SimClock } from "../db/ledger-helpers";
import { db, insert, uid } from "../db/schema-helpers";
import { collect, prodEnv } from "./app-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(() => {
  fetchGuard.mockClear();
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
});

const D = 86_400_000;
const NOW = Date.parse("2034-06-15T12:00:00Z");
const PERIOD = "2034-06";
const CANARY_QUERY = "CANARY-QUERY-TEXT-zz81";
const CANARY_ADMIN = "ADMIN-CANARY-3f9a21c7";
let productId = "";

const TABLES = ["search_results", "page_fetch_state", "search_products", "fetch_snapshots", "jobs", "searches", "budget_ledger", "recent_queries", "rate_limit_counters"];
async function wipe(): Promise<void> {
  for (const t of TABLES) await db.prepare(`DELETE FROM ${t}`).run();
}
async function counts(): Promise<Record<string, number>> {
  const o: Record<string, number> = {};
  for (const t of TABLES) o[t] = (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n ?? -1;
  return o;
}
beforeAll(async () => {
  productId = uid("asin:US:DAILY");
  await insert("products", {
    product_id: productId, marketplace: "US", identity_kind: "asin", identity_confidence: "high",
    asin: "B0ABC12345", asin_source: "record_field", first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW,
  });
  await insert("budget_periods", {
    provider: "fake", period_key: PERIOD, period_kind: "month", unit: "delivered_record", allowance: 5000,
    safety_margin_pct: 10, ceiling: 4500, starts_at: NOW - 15 * D, ends_at: NOW + 15 * D, created_at: NOW - 15 * D,
  }, "INSERT OR IGNORE");
});
beforeEach(wipe);
afterAll(async () => {
  await wipe();
  await db.prepare("DELETE FROM products WHERE product_id = ?1").bind(productId).run();
});

interface S { id: string; key: string }
async function mkSearch(o: { status?: string; ageDays?: number; previous?: string | null; key?: string; ledger?: "reserved" | null; display?: string; children?: boolean } = {}): Promise<S> {
  const status = o.status ?? "complete";
  const id = uid("search");
  const key = o.key ?? uid("US|bars|1");
  const t = NOW - (o.ageDays ?? 40) * D;
  const finished = status === "complete" || status === "partial" || status === "failed";
  await insert("searches", {
    search_id: id, search_key: key, marketplace: "US", query_normalized: "protein bars", query_display: o.display ?? "Protein Bars",
    pages_requested: 1, status, failure_code: status === "failed" ? "upstream_failed" : null,
    listing_stage: "pending", nutrition_stage: "pending", previous_search_id: o.previous ?? null,
    as_of: status === "complete" || status === "partial" ? t : null,
    requested_at: t - 1000, completed_at: finished ? t : null, updated_at: t,
  });
  if (o.children !== false) {
    await insert("search_results", { search_id: id, ranking_version: "r1", input_version: 1, computed_at: t, ranked_count: 0, unverified_count: 0, unrankable_count: 0, payload_json: "{}" });
    await insert("page_fetch_state", { search_id: id, page: 1, state: "never_fetched", evidence_kind: "none" });
    if (o.ledger) {
      const snap = uid("snap");
      await insert("fetch_snapshots", { snapshot_id: snap, search_id: id, job_id: uid("job"), provider: "fake", provider_ref: uid("ref"), status: "ingested", pages_requested: 1, requested_at: t - 500, ready_at: t - 400, fetched_at: t });
      await insert("budget_ledger", {
        provider: "fake", period_key: PERIOD, entry_id: snap, kind: "reservation", state: o.ledger, snapshot_id: snap, search_id: id,
        units_estimated: 10, units_reserved: 10, units_uncertain: 0, units_consumed: 0, created_at: t, updated_at: t,
      });
    }
  }
  return { id, key };
}
/** An old finished run that is NOT the latest of its key (a newer finished run exists). */
async function mkOldNonLatest(extra: { ledger?: "reserved" | null } = {}): Promise<S> {
  const key = uid("US|bars|k");
  const old = await mkSearch({ key, ageDays: 40, ...extra });
  await mkSearch({ key, ageDays: 1, children: false });
  return old;
}
async function mkJob(searchId: string, status: string, wakeAt: number | null, deadline: number): Promise<string> {
  const id = uid("job");
  await insert("jobs", {
    job_id: id, type: "search_fetch", search_id: searchId, idempotency_key: `search_fetch:${searchId}`, status, stage: "trigger",
    deadline_at: deadline, wake_at: wakeAt, created_at: NOW - D, updated_at: NOW - D,
  });
  return id;
}
const has = async (id: string): Promise<boolean> => (await db.prepare("SELECT 1 FROM searches WHERE search_id = ?1").bind(id).first()) !== null;
const childRows = async (id: string): Promise<number> =>
  (await db.prepare("SELECT (SELECT COUNT(*) FROM search_results WHERE search_id=?1)+(SELECT COUNT(*) FROM page_fetch_state WHERE search_id=?1) AS n").bind(id).first<{ n: number }>())?.n ?? -1;

function mk(over: Record<string, unknown> = {}, wrapDb?: (d: Db) => Db, clock = new SimClock(NOW)) {
  const c = collect();
  const base = buildAppDeps(prodEnv({ ADMIN_TOKEN: CANARY_ADMIN, ...over }), { clock, sink: c.sink });
  const sent: unknown[] = [];
  const producer = { send: async (b: unknown) => void sent.push(b) };
  const d = wrapDb ? wrapDb(base.db) : base.db;
  const calls: string[] = [];
  const provider = new Proxy(base.searchProvider as object, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      return typeof v === "function" ? (...a: unknown[]) => (calls.push(String(p)), v.apply(t, a)) : v;
    },
  }) as AppDeps["searchProvider"];
  const app: AppDeps = {
    ...base, db: d, searchProvider: provider,
    sweepDeps: () => ({ ...base.sweepDeps(), db: d, searchProducer: producer, nutritionProducer: producer }),
  };
  return { app, c, sent, calls };
}
const daily = (a: ReturnType<typeof mk>) => runScheduled(CRONS.daily, a.app);
const dailyLog = (a: ReturnType<typeof mk>) => a.c.records.find((r) => r.event === "sweep_daily");

describe("PRUNE_APPLY exact-string gate", () => {
  it.each([[undefined], ["TRUE"], ["1"], [" true"], ["true "], ["yes"], [""], ["false"]])("%j stays dry-run and deletes nothing", async (v) => {
    const s = await mkOldNonLatest();
    const before = await counts();
    const a = mk(v === undefined ? {} : { PRUNE_APPLY: v });
    expect(a.app.pruneApply).toBe(false);
    expect(await daily(a)).toBe("daily");
    expect(await counts()).toEqual(before);
    expect(await has(s.id)).toBe(true);
    expect(dailyLog(a)?.fields).toMatchObject({ mode: "dry_run", rowsSearches: 1 });
  });

  it("only the exact string 'true' applies", async () => {
    const s = await mkOldNonLatest();
    const a = mk({ PRUNE_APPLY: "true" });
    expect(a.app.pruneApply).toBe(true);
    await daily(a);
    expect(await has(s.id)).toBe(false);
    expect(await childRows(s.id)).toBe(0);
    expect(dailyLog(a)?.fields).toMatchObject({ mode: "apply", rowsSearches: 1, errors: 0 });
  });
});

describe("apply drill", () => {
  it("prunes the eligible family, keeps protected ones, and the five-minute sweeper still repairs a stuck queued job", async () => {
    const eligible = await mkOldNonLatest();
    const held = await mkOldNonLatest({ ledger: "reserved" });
    const prevKey = uid("US|bars|prev");
    const prev = await mkSearch({ key: prevKey, ageDays: 40 });
    await mkSearch({ key: prevKey, ageDays: 1, children: false });
    const refresh = await mkSearch({ status: "fetching", ageDays: 0, previous: prev.id, key: uid("US|bars|r"), children: false });
    const nonTerminal = await mkSearch({ status: "queued", ageDays: 60 });
    // stuck queued job of a fresh search (due 1 h ago, no lease) -> the 5-minute sweeper must re-send it
    const stuckSearch = await mkSearch({ status: "fetching", ageDays: 0, children: false, key: uid("US|bars|s") });
    const stuckJob = await mkJob(stuckSearch.id, "queued", NOW - 3_600_000, NOW + 3_600_000);
    // an old finished search whose job is still active
    const activeJobSearch = await mkOldNonLatest();
    await mkJob(activeJobSearch.id, "waiting", NOW - D, NOW + D);

    const a = mk({ PRUNE_APPLY: "true" });
    await daily(a);
    expect(await has(eligible.id)).toBe(false);
    for (const p of [held, prev, refresh, nonTerminal, stuckSearch, activeJobSearch]) expect(await has(p.id)).toBe(true);
    expect(await childRows(held.id)).toBe(2);
    expect(await childRows(prev.id)).toBe(2);
    const log = dailyLog(a)!.fields;
    expect(log).toMatchObject({ skippedOpenHold: 1, skippedPreviousSearchOfActive: 1, skippedActiveJob: 1 });

    expect(await runScheduled(CRONS.fiveMinute, a.app)).toBe("five_minute");
    expect((a.sent as { jobId?: string }[]).some((m) => m.jobId === stuckJob)).toBe(true);
    // the protected rows are still intact after the sweeper
    for (const p of [held, prev, refresh, nonTerminal]) expect(await has(p.id)).toBe(true);
  });

  it("prune + sweeper twice is idempotent", async () => {
    const e = await mkOldNonLatest();
    const stuck = await mkSearch({ status: "fetching", ageDays: 0, children: false, key: uid("US|bars|s") });
    await mkJob(stuck.id, "queued", NOW - 3_600_000, NOW + 3_600_000);
    const a = mk({ PRUNE_APPLY: "true" });
    await daily(a);
    await runScheduled(CRONS.fiveMinute, a.app);
    const after1 = await counts();
    const r2 = mk({ PRUNE_APPLY: "true" });
    await daily(r2);
    await runScheduled(CRONS.fiveMinute, r2.app);
    expect(await counts()).toEqual(after1);
    expect(await has(e.id)).toBe(false);
    expect(dailyLog(r2)?.fields).toMatchObject({ rowsSearches: 0, rowsJobs: 0, hasMore: false, errors: 0 });
  });
});

describe("daily run is DB-only and bounded", () => {
  it("scraping disabled / config invalid: still prunes, never touches a provider, stays <= 45 statements", async () => {
    const e = await mkOldNonLatest();
    for (let i = 0; i < 5; i++) await mkOldNonLatest();
    const a = mk({ PRUNE_APPLY: "true", SCRAPING_ENABLED: "false", BRIGHT_DATA_API_KEY: undefined });
    expect(a.app.liveTransport).toBe(false);
    const counter = countingDb(a.app.db);
    const app: AppDeps = { ...a.app, sweepDeps: () => ({ ...a.app.sweepDeps(), db: counter.db }) };
    expect(await runScheduled(CRONS.daily, app)).toBe("daily");
    expect(await has(e.id)).toBe(false);
    expect(counter.count()).toBeGreaterThan(0);
    expect(counter.count()).toBeLessThanOrEqual(45);
    expect(a.calls).toEqual([]); // no start/poll/fetchPart or any other provider method
    expect(a.sent).toEqual([]);
    expect(a.app.recorder).toBeDefined();
  });

  it("the daily log event carries numbers/booleans/enums only (no ids, no text, no canary)", async () => {
    await mkSearch({ ageDays: 40, display: CANARY_QUERY });
    const a = mk({ PRUNE_APPLY: "true" });
    await daily(a);
    const text = JSON.stringify(a.c.records);
    for (const bad of [CANARY_QUERY, CANARY_ADMIN, "srch_", "search_", "snap_", "job_"]) expect(text).not.toContain(bad);
    for (const v of Object.values(dailyLog(a)!.fields)) expect(["number", "boolean", "string"]).toContain(typeof v);
  });
});

describe("hourly ops_snapshot", () => {
  it("is logged once with only numbers/booleans/enums; no secret or id canaries; sweep result unchanged", async () => {
    await mkSearch({ status: "queued", ageDays: 0, display: CANARY_QUERY, children: false });
    const a = mk();
    expect(await runScheduled(CRONS.hourly, a.app)).toBe("hourly");
    const snaps = a.c.records.filter((r) => r.event === "ops_snapshot");
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.fields).toMatchObject({ queued: 1, fetching: 0, enriching: 0 });
    for (const v of Object.values(snaps[0]!.fields)) expect(["number", "boolean", "string"].includes(typeof v) || v === null).toBe(true);
    const text = JSON.stringify(a.c.records);
    for (const bad of [CANARY_QUERY, CANARY_ADMIN, "BD-SECRET", "FDC-SECRET", "srch_", "search_"]) expect(text).not.toContain(bad);
    const hourly = a.c.records.find((r) => r.event === "sweep_hourly")!;
    expect(hourly.fields).toMatchObject({ errors: 0, stoppedEarly: false });
    expect(Number(hourly.fields.statements)).toBeLessThanOrEqual(45);
    expect(a.calls).toEqual([]);
  });

  it("the logger sink redacts a canary even if it reached the log fields", async () => {
    const a = mk();
    a.app.logger.log("probe", { note: `x ${CANARY_ADMIN} y`, key: `Bearer ${CANARY_ADMIN}` });
    expect(JSON.stringify(a.c.records)).not.toContain(CANARY_ADMIN);
  });
});

describe("failures never reject the scheduled handler", () => {
  it("a throwing snapshot read is logged as ops_snapshot_error and does not change sweep results", async () => {
    const ok = mk();
    await runScheduled(CRONS.hourly, ok.app);
    const okHourly = ok.c.records.find((r) => r.event === "sweep_hourly")!.fields;
    const thrower = (d: Db): Db => ({
      ...d,
      prepare: (sql: string) => {
        if (sql.includes("GROUP BY status")) throw new Error(`boom ${CANARY_ADMIN}`);
        return d.prepare(sql);
      },
    }) as unknown as Db;
    const a = mk({}, thrower);
    await expect(runScheduled(CRONS.hourly, a.app)).resolves.toBe("hourly");
    const events = a.c.records.map((r) => r.event);
    expect(events).toContain("ops_snapshot_error");
    expect(events).not.toContain("ops_snapshot");
    const f = a.c.records.find((r) => r.event === "sweep_hourly")!.fields;
    expect(f.errors).toBe(okHourly.errors);
    expect(f.stoppedEarly).toBe(okHourly.stoppedEarly);
    expect(JSON.stringify(a.c.records)).not.toContain(CANARY_ADMIN);
  });

  it("a prune that throws (unusable clock instant) is caught, alerted as prune_error with the family only", async () => {
    const bad = new SimClock(NOW);
    bad.now = () => Number.NaN as never;
    const a = mk({ PRUNE_APPLY: "true" }, undefined, bad);
    await expect(runScheduled(CRONS.daily, a.app)).resolves.toBe("daily");
    const alert = a.c.records.find((r) => r.kind === "alert" && r.event === "prune_error");
    expect(alert).toBeDefined();
    expect(Object.keys(alert!.fields).sort()).toEqual(["family", "name"]);
    expect(a.c.alerts()).not.toContain("scheduled_error");
  });

  it("a db that throws on every prepare never rejects the daily or hourly handler", async () => {
    const dead = (d: Db): Db => ({ ...d, prepare: () => { throw new Error("db down"); }, batch: () => { throw new Error("db down"); } }) as unknown as Db;
    const a = mk({ PRUNE_APPLY: "true" }, dead);
    await expect(runScheduled(CRONS.daily, a.app)).resolves.toBe("daily");
    await expect(runScheduled(CRONS.hourly, a.app)).resolves.toBe("hourly");
  });
});
