import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pruneRetention, PRUNE_LIMITS, type PruneReport } from "../../../src/db/prune";
import type { Db } from "../../../src/db/core";
import { countingDb } from "../../../src/stages/statements";
import { db, insert, uid } from "./schema-helpers";

const D = 86_400_000;
const NOW = Date.parse("2034-06-15T12:00:00Z");
const PERIOD = "2034-06";
let productId = "";

async function wipe(): Promise<void> {
  for (const t of [
    "search_results", "page_fetch_state", "search_products", "fetch_snapshots", "jobs", "searches",
    "budget_ledger", "recent_queries", "rate_limit_counters",
  ]) {
    await db.prepare(`DELETE FROM ${t}`).run();
  }
}

beforeAll(async () => {
  productId = uid("asin:US:PRUNE");
  await insert("products", {
    product_id: productId, marketplace: "US", identity_kind: "asin", identity_confidence: "high",
    asin: "B0ABC12345", asin_source: "record_field", first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW,
  });
  await insert(
    "budget_periods",
    {
      provider: "fake", period_key: PERIOD, period_kind: "month", unit: "delivered_record", allowance: 5000,
      safety_margin_pct: 10, ceiling: 4500, starts_at: NOW - 15 * D, ends_at: NOW + 15 * D, created_at: NOW - 15 * D,
    },
    "INSERT OR IGNORE",
  );
});
beforeEach(wipe);
afterAll(async () => {
  await wipe();
  await db.prepare("DELETE FROM products WHERE product_id = ?1").bind(productId).run();
});

type Status = "queued" | "fetching" | "enriching" | "complete" | "partial" | "failed";
interface SearchOpts {
  status?: Status;
  key?: string;
  asOf?: number;
  /** age in days of completed_at (and as_of default) */
  ageDays?: number;
  /** exact age in ms (overrides ageDays) */
  ageMs?: number;
  previous?: string | null;
  children?: boolean;
  /** true = this run is the latest finished run of its key; default: a newer finished run (no children) is added so it is non-latest. */
  latest?: boolean;
  jobStatus?: "queued" | "running" | "waiting" | "succeeded" | "failed" | "canceled" | null;
  snapshot?: { status?: "requested" | "ready" | "ingested" | "failed"; ageDays?: number; ageMs?: number; withRef?: boolean; ledger?: "reserved" | "uncertain_held" | "reconciled" | "released" | null } | null;
}

async function mkSearch(o: SearchOpts = {}): Promise<{ id: string; key: string; snap: string | null; job: string | null }> {
  const status = o.status ?? "complete";
  const id = uid("search");
  const key = o.key ?? uid("US|protein bars|1");
  const age = o.ageDays ?? 40;
  const t = NOW - (o.ageMs ?? age * D);
  const finished = status === "complete" || status === "partial" || status === "failed";
  await insert("searches", {
    search_id: id, search_key: key, marketplace: "US", query_normalized: "protein bars", query_display: "Protein Bars",
    pages_requested: 1, status, failure_code: status === "failed" ? "upstream_failed" : null,
    listing_stage: "pending", nutrition_stage: "pending",
    previous_search_id: o.previous ?? null,
    as_of: status === "queued" || status === "fetching" || status === "failed" ? null : (o.asOf ?? t),
    requested_at: t - 1000, completed_at: finished ? t : null, updated_at: t,
  });
  if (o.key === undefined && o.latest !== true && (status === "complete" || status === "partial")) {
    await insert("searches", {
      search_id: uid("search"), search_key: key, marketplace: "US", query_normalized: "protein bars", query_display: "Protein Bars",
      pages_requested: 1, status: "complete", listing_stage: "done", nutrition_stage: "done",
      as_of: (o.asOf ?? t) + 1000, requested_at: NOW - D, completed_at: NOW - D, updated_at: NOW - D,
    });
  }
  let snap: string | null = null;
  let job: string | null = null;
  if (o.children !== false) {
    await insert("search_results", {
      search_id: id, ranking_version: "r1", input_version: 1, computed_at: t, ranked_count: 0, unverified_count: 0, unrankable_count: 0, payload_json: "{}",
    });
    await insert("page_fetch_state", { search_id: id, page: 1, state: "never_fetched", evidence_kind: "none" });
    await insert("search_products", { search_id: id, position: 1, product_id: productId, attribution: "none", snapshot_id: "x" });
  }
  if (o.snapshot !== null && o.children !== false) {
    const sn = o.snapshot ?? {};
    snap = uid("snap");
    const st = sn.status ?? "ingested";
    const withRef = sn.withRef ?? (st === "ready" || st === "ingested");
    await insert("fetch_snapshots", {
      snapshot_id: snap, search_id: id, job_id: uid("job"), provider: "fake", provider_ref: withRef ? uid("ref") : null, status: st,
      pages_requested: 1, requested_at: t - 500, ready_at: st === "requested" ? null : t - 400,
      fetched_at: st === "requested" ? null : NOW - (sn.ageMs ?? (sn.ageDays ?? age) * D),
    });
    if (sn.ledger !== undefined && sn.ledger !== null) {
      const l = sn.ledger;
      await insert("budget_ledger", {
        provider: "fake", period_key: PERIOD, entry_id: snap, kind: "reservation", state: l, snapshot_id: snap, search_id: id,
        units_estimated: 10,
        units_reserved: l === "reserved" ? 10 : 0,
        units_uncertain: l === "uncertain_held" ? 10 : 0,
        units_consumed: l === "reconciled" ? 7 : 0,
        created_at: t, updated_at: t,
      });
    }
  }
  const js = o.jobStatus === undefined ? "succeeded" : o.jobStatus;
  if (js !== null && o.children !== false) {
    job = uid("job");
    const term = js === "succeeded" || js === "failed" || js === "canceled";
    await insert("jobs", {
      job_id: job, type: "search_fetch", search_id: id, idempotency_key: `search_fetch:${id}`, status: js, stage: "finalize",
      deadline_at: t + D, wake_at: term ? null : NOW - 2 * D, created_at: t, updated_at: t, finished_at: term ? t : null,
    });
  }
  return { id, key, snap, job };
}

const exists = async (table: string, col: string, v: string): Promise<boolean> =>
  (await db.prepare(`SELECT 1 AS x FROM ${table} WHERE ${col} = ?1`).bind(v).first()) !== null;
const searchExists = (id: string): Promise<boolean> => exists("searches", "search_id", id);
async function childCount(id: string): Promise<number> {
  let n = 0;
  for (const t of ["search_results", "page_fetch_state", "search_products", "fetch_snapshots", "jobs"]) {
    n += (await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE search_id = ?1`).bind(id).first<{ n: number }>())?.n ?? 0;
  }
  return n;
}
async function run(mode: "dry_run" | "apply", now = NOW, extra: Partial<Parameters<typeof pruneRetention>[2]> = {}): Promise<PruneReport> {
  const r = await pruneRetention(db, now, { mode, ...extra });
  expect(r.errors).toEqual([]);
  return r;
}

describe("age policy", () => {
  it("prunes a non-latest finished run after 30 d with all children, keeps the latest finished run", async () => {
    const key = uid("US|k|1");
    const old = await mkSearch({ key, ageDays: 40, asOf: NOW - 40 * D });
    const latest = await mkSearch({ key, ageDays: 35, asOf: NOW - 35 * D });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(1);
    expect(r.rows).toMatchObject({ searches: 1, search_results: 1, page_fetch_state: 1, search_products: 1, fetch_snapshots: 2, jobs: 1 }); // 2 = own + the 35 d snapshot of the kept run (> 30 d, standalone)
    expect(await searchExists(old.id)).toBe(false);
    expect(await childCount(old.id)).toBe(0);
    expect(await searchExists(latest.id)).toBe(true);
    expect(await childCount(latest.id)).toBeGreaterThan(0);
  });

  it("boundaries: non-latest 29 d kept, failed 13 d kept / 15 d pruned, latest 364 d kept / 366 d pruned", async () => {
    const keepNonLatestKey = uid("US|k|1");
    const nl29 = await mkSearch({ key: keepNonLatestKey, ageDays: 29 });
    await mkSearch({ key: keepNonLatestKey, ageDays: 1 }); // makes nl29 non-latest
    const f13 = await mkSearch({ status: "failed", ageDays: 13 });
    const f15 = await mkSearch({ status: "failed", ageDays: 15 });
    const l364 = await mkSearch({ ageDays: 364, latest: true });
    const l366 = await mkSearch({ ageDays: 366, latest: true });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(2);
    expect(await searchExists(nl29.id)).toBe(true);
    expect(await searchExists(f13.id)).toBe(true);
    expect(await searchExists(f15.id)).toBe(false);
    expect(await searchExists(l364.id)).toBe(true);
    expect(await searchExists(l366.id)).toBe(false);
  });

  it("a partial run counts as finished; latest is judged among complete and partial", async () => {
    const key = uid("US|k|1");
    const a = await mkSearch({ key, status: "complete", ageDays: 50 });
    await mkSearch({ key, status: "partial", ageDays: 45 });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(1);
    expect(await searchExists(a.id)).toBe(false);
  });

  it("equal as_of: neither run is considered non-latest (conservative)", async () => {
    const key = uid("US|k|1");
    const asOf = NOW - 40 * D;
    const a = await mkSearch({ key, ageDays: 40, asOf });
    const b = await mkSearch({ key, ageDays: 40, asOf });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(0);
    expect(await searchExists(a.id)).toBe(true);
    expect(await searchExists(b.id)).toBe(true);
  });
});

describe("exact retention cutoffs (strictly older than N days is pruned; exactly N days is kept)", () => {
  it("non-latest finished run: kept at exactly 30 d, pruned at 30 d + 1 ms", async () => {
    const atCut = await mkSearch({ ageMs: 30 * D });
    const past = await mkSearch({ ageMs: 30 * D + 1 });
    await run("apply");
    expect(await searchExists(atCut.id)).toBe(true);
    expect(await searchExists(past.id)).toBe(false);
  });
  it("failed run: kept at exactly 14 d, pruned at 14 d + 1 ms", async () => {
    const atCut = await mkSearch({ status: "failed", ageMs: 14 * D });
    const past = await mkSearch({ status: "failed", ageMs: 14 * D + 1 });
    await run("apply");
    expect(await searchExists(atCut.id)).toBe(true);
    expect(await searchExists(past.id)).toBe(false);
  });
  it("latest finished run: kept at exactly 365 d, pruned at 365 d + 1 ms", async () => {
    const atCut = await mkSearch({ ageMs: 365 * D, latest: true });
    const past = await mkSearch({ ageMs: 365 * D + 1, latest: true });
    await run("apply");
    expect(await searchExists(atCut.id)).toBe(true);
    expect(await searchExists(past.id)).toBe(false);
  });
  it("standalone snapshot: kept at exactly 30 d, deleted at 30 d + 1 ms (by fetched_at)", async () => {
    const atCut = await mkSearch({ ageDays: 1, latest: true, snapshot: { ageMs: 30 * D } });
    const past = await mkSearch({ ageDays: 1, latest: true, snapshot: { ageMs: 30 * D + 1 } });
    await run("apply");
    expect(await exists("fetch_snapshots", "snapshot_id", atCut.snap as string)).toBe(true);
    expect(await exists("fetch_snapshots", "snapshot_id", past.snap as string)).toBe(false);
  });
  it("recent_queries last_completed_at: kept at exactly 365 d, deletable at 365 d + 1 ms", async () => {
    // 200 newer plain rows fill the keep window; the two probes are older and uncurated.
    for (let i = 0; i < 200; i++) {
      await insert("recent_queries", { query_key: `US|fill-${i}`, marketplace: "US", query_display: "f", last_requested_at: NOW - i * 1000 });
    }
    await insert("recent_queries", { query_key: "US|at", marketplace: "US", query_display: "a", last_requested_at: NOW - 5 * D, last_completed_at: NOW - 365 * D });
    await insert("recent_queries", { query_key: "US|past", marketplace: "US", query_display: "p", last_requested_at: NOW - 5 * D, last_completed_at: NOW - 365 * D - 1 });
    await run("apply");
    expect(await exists("recent_queries", "query_key", "US|at")).toBe(true);
    expect(await exists("recent_queries", "query_key", "US|past")).toBe(false);
  });
});

describe("error reporting", () => {
  it("errors carry a closed code, never free text", async () => {
    await mkSearch({ ageDays: 40 });
    const broken: Db = new Proxy(db, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            if (/FROM recent_queries/.test(sql)) throw new Error("D1_ERROR: SECRET SQL TEXT");
            return t.prepare(sql);
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const r = await pruneRetention(broken, NOW, { mode: "dry_run" });
    expect(r.errors).toEqual([{ family: "recent_queries", code: "unknown" }]);
    expect(JSON.stringify(r)).not.toMatch(/SECRET/);
    expect(r.rows.searches).toBe(1);
  });
});

describe("protections (each has an unprotected twin that IS pruned)", () => {
  for (const active of ["queued", "fetching", "enriching"] as const) {
    it(`previous_search_id of a ${active} search is protected`, async () => {
      const protectedS = await mkSearch({ ageDays: 40 });
      const twin = await mkSearch({ ageDays: 40 });
      const other = await mkSearch({
        status: active, ageDays: 0, previous: protectedS.id, children: false, asOf: NOW,
      });
      const dry = await run("dry_run");
      expect(dry.protectedSkipped.previousSearchOfActive).toBe(1);
      expect(dry.protectedSkipped.nonTerminalStatus).toBe(1);
      const r = await run("apply");
      expect(r.searchesSelected).toBe(1);
      expect(await searchExists(protectedS.id)).toBe(true);
      expect(await childCount(protectedS.id)).toBe(4); // snapshot > 30 d goes via family (b): it is not held
      expect(await searchExists(twin.id)).toBe(false);
      expect(await searchExists(other.id)).toBe(true);
    });
  }

  it("a terminal search that is previous_search_id of a TERMINAL search is not protected", async () => {
    const a = await mkSearch({ ageDays: 40 });
    await mkSearch({ ageDays: 40, previous: a.id });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(2);
    expect(await searchExists(a.id)).toBe(false);
  });

  for (const js of ["queued", "running", "waiting"] as const) {
    it(`a search whose job is ${js} is protected`, async () => {
      const p = await mkSearch({ ageDays: 40, jobStatus: js });
      const twin = await mkSearch({ ageDays: 40, jobStatus: "succeeded" });
      const dry = await run("dry_run");
      expect(dry.protectedSkipped.activeJob).toBe(1);
      const r = await run("apply");
      expect(r.searchesSelected).toBe(1);
      expect(await searchExists(p.id)).toBe(true);
      expect(await searchExists(twin.id)).toBe(false);
    });
  }

  it("non-terminal searches are never pruned regardless of age", async () => {
    const q = await mkSearch({ status: "queued", ageDays: 900 });
    const f = await mkSearch({ status: "fetching", ageDays: 900 });
    const e = await mkSearch({ status: "enriching", ageDays: 900 });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(0);
    for (const s of [q, f, e]) {
      expect(await searchExists(s.id)).toBe(true);
      expect(await childCount(s.id)).toBeGreaterThan(0);
    }
  });

  for (const hold of ["reserved", "uncertain_held"] as const) {
    it(`an open ${hold} ledger entry on a snapshot with provider_ref protects the search and its snapshot`, async () => {
      const p = await mkSearch({ ageDays: 40, snapshot: { ledger: hold, withRef: true } });
      const twinReconciled = await mkSearch({ ageDays: 40, snapshot: { ledger: "reconciled", withRef: true } });
      const twinNone = await mkSearch({ ageDays: 40, snapshot: { ledger: null, withRef: true } });
      const dry = await run("dry_run");
      expect(dry.protectedSkipped.openHold).toBe(1);
      const r = await run("apply");
      expect(r.searchesSelected).toBe(2);
      expect(await searchExists(p.id)).toBe(true);
      expect(await exists("fetch_snapshots", "snapshot_id", p.snap as string)).toBe(true);
      expect(await childCount(p.id)).toBe(5);
      expect(await searchExists(twinReconciled.id)).toBe(false);
      expect(await searchExists(twinNone.id)).toBe(false);
    });
  }

  it("a hold on a snapshot WITHOUT provider_ref also protects (conservative; no orphan snapshot is left)", async () => {
    const p = await mkSearch({ ageDays: 40, status: "failed", snapshot: { status: "requested", withRef: false, ledger: "reserved" } });
    const twin = await mkSearch({ ageDays: 40, status: "failed", snapshot: { status: "requested", withRef: false, ledger: "released" } });
    const r = await run("apply");
    expect(r.searchesSelected).toBe(1);
    expect(await searchExists(p.id)).toBe(true);
    expect(await searchExists(twin.id)).toBe(false);
  });

  it("standalone old snapshots: deleted unless an open hold exists; fresh and non-terminal-search snapshots kept", async () => {
    // retained (latest finished) search with a 31 d old snapshot: search kept, snapshot goes
    const keepSearchA = await mkSearch({ ageDays: 31, latest: true, snapshot: { ageDays: 31, ledger: null } });
    const heldB = await mkSearch({ ageDays: 31, latest: true, snapshot: { ageDays: 31, ledger: "uncertain_held" } });
    const settledC = await mkSearch({ ageDays: 31, latest: true, snapshot: { ageDays: 31, ledger: "reconciled" } });
    const freshD = await mkSearch({ ageDays: 29, latest: true, snapshot: { ageDays: 29 } });
    const activeE = await mkSearch({ status: "fetching", ageDays: 31, snapshot: { ageDays: 31 } });
    const dry = await run("dry_run");
    expect(dry.rows.fetch_snapshots).toBe(2);
    expect(dry.searchesSelected).toBe(0);
    const r = await run("apply");
    expect(r.rows.fetch_snapshots).toBe(2);
    expect(await exists("fetch_snapshots", "snapshot_id", keepSearchA.snap as string)).toBe(false);
    expect(await exists("fetch_snapshots", "snapshot_id", settledC.snap as string)).toBe(false);
    expect(await exists("fetch_snapshots", "snapshot_id", heldB.snap as string)).toBe(true);
    expect(await exists("fetch_snapshots", "snapshot_id", freshD.snap as string)).toBe(true);
    expect(await exists("fetch_snapshots", "snapshot_id", activeE.snap as string)).toBe(true);
    for (const s of [keepSearchA, heldB, settledC, freshD, activeE]) expect(await searchExists(s.id)).toBe(true);
  });

  it("a standalone old snapshot of a search with a non-terminal job is kept", async () => {
    const s = await mkSearch({ ageDays: 31, latest: true, jobStatus: "running", snapshot: { ageDays: 31 } });
    const twin = await mkSearch({ ageDays: 31, latest: true, snapshot: { ageDays: 31 } });
    const r = await run("apply");
    expect(r.rows.fetch_snapshots).toBe(1);
    expect(await exists("fetch_snapshots", "snapshot_id", s.snap as string)).toBe(true);
    expect(await exists("fetch_snapshots", "snapshot_id", twin.snap as string)).toBe(false);
  });
});

describe("race between selection and delete", () => {
  it("a non-terminal refresh created after selection protects the search and its children", async () => {
    const victim = await mkSearch({ ageDays: 40 });
    const twin = await mkSearch({ ageDays: 40 });
    let refresh = "";
    const r = await pruneRetention(db, NOW, {
      mode: "apply",
      afterSelect: async () => {
        const o = await mkSearch({ status: "queued", ageDays: 0, previous: victim.id, children: false });
        refresh = o.id;
      },
    });
    expect(r.errors).toEqual([]);
    expect(r.searchesSelected).toBe(2);
    expect(r.rows.searches).toBe(1);
    expect(await searchExists(victim.id)).toBe(true);
    expect(await childCount(victim.id)).toBe(5);
    expect(await searchExists(twin.id)).toBe(false);
    expect(await searchExists(refresh)).toBe(true);
  });

  it("an open hold created after selection protects the search", async () => {
    const victim = await mkSearch({ ageDays: 40, snapshot: { ledger: null } });
    const twin = await mkSearch({ ageDays: 40, snapshot: { ledger: null } });
    const r = await pruneRetention(db, NOW, {
      mode: "apply",
      afterSelect: async () => {
        await insert("budget_ledger", {
          provider: "fake", period_key: PERIOD, entry_id: victim.snap as string, kind: "reservation", state: "uncertain_held",
          snapshot_id: victim.snap as string, units_estimated: 5, units_uncertain: 5, created_at: NOW, updated_at: NOW,
        });
      },
    });
    expect(r.errors).toEqual([]);
    expect(await searchExists(victim.id)).toBe(true);
    expect(await childCount(victim.id)).toBe(5);
    expect(await searchExists(twin.id)).toBe(false);
  });
});

describe("dry run, idempotence, bounds, order", () => {
  it("dry_run writes nothing and reports the same numbers apply then deletes; a rerun deletes 0", async () => {
    for (let i = 0; i < 5; i++) await mkSearch({ ageDays: 40 + i });
    await mkSearch({ ageDays: 31, snapshot: { ageDays: 31 }, key: uid("US|solo|1") }); // latest 31d: search kept, snapshot goes
    for (let i = 0; i < 5; i++) await insert("rate_limit_counters", { counter_key: uid("ip"), count: 1, window_end: NOW - 3 * D });
    const before = await db.prepare("SELECT (SELECT COUNT(*) FROM searches) s, (SELECT COUNT(*) FROM fetch_snapshots) f, (SELECT COUNT(*) FROM rate_limit_counters) r").first();
    const dry = await run("dry_run");
    const after = await db.prepare("SELECT (SELECT COUNT(*) FROM searches) s, (SELECT COUNT(*) FROM fetch_snapshots) f, (SELECT COUNT(*) FROM rate_limit_counters) r").first();
    expect(after).toEqual(before);
    expect(dry.mode).toBe("dry_run");
    expect(dry.rows.searches).toBe(5);
    expect(dry.rows.fetch_snapshots).toBe(6);
    expect(dry.rows.rate_limit_counters).toBe(5);

    const applied = await run("apply");
    expect(applied.mode).toBe("apply");
    expect(applied.rows).toEqual(dry.rows);
    expect(applied.searchesSelected).toBe(dry.searchesSelected);
    expect(applied.protectedSkipped).toEqual(dry.protectedSkipped);
    expect(applied.hasMore).toBe(dry.hasMore);
    expect(applied.statements).toBeLessThanOrEqual(45);
    expect(dry.statements).toBeLessThanOrEqual(45);

    const again = await run("apply");
    expect(Object.values(again.rows).every((n) => n === 0)).toBe(true);
    expect(again.searchesSelected).toBe(0);
    expect(again.hasMore).toBe(false);
  });

  it("100 candidate searches: 40 per run, remainder on later runs, statements <= 45 and equal to the counted calls", async () => {
    for (let i = 0; i < 100; i++) await mkSearch({ ageDays: 40 });
    const sizes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const c = countingDb(db);
      const r = await pruneRetention(c.db, NOW, { mode: "apply" });
      expect(r.errors).toEqual([]);
      expect(r.statements).toBe(c.count());
      expect(c.count()).toBeLessThanOrEqual(45);
      sizes.push(r.rows.searches);
      expect(r.hasMore).toBe(i < 2);
    }
    expect(sizes).toEqual([40, 40, 20]);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM searches").first<{ n: number }>())?.n).toBe(100); // the 100 newer (kept) runs
    expect((await db.prepare("SELECT COUNT(*) AS n FROM search_products").first<{ n: number }>())?.n).toBe(0);
  });

  it("dry_run counts calls equal report.statements", async () => {
    for (let i = 0; i < 3; i++) await mkSearch({ ageDays: 40 });
    const c = countingDb(db);
    const r = await pruneRetention(c.db, NOW, { mode: "dry_run" });
    expect(r.statements).toBe(c.count());
    expect(c.count()).toBeLessThanOrEqual(45);
  });

  it("deletes children before parents: no foreign key violation, foreign_key_check is clean", async () => {
    expect((await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>())?.foreign_keys).toBe(1);
    for (let i = 0; i < 6; i++) await mkSearch({ ageDays: 40 });
    const r = await run("apply");
    expect(r.rows.searches).toBe(6);
    const fk = await db.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
  });

  it("a failing family is reported, never thrown, and a rerun finishes the job", async () => {
    for (let i = 0; i < 3; i++) await mkSearch({ ageDays: 40 });
    let n = 0;
    const flaky: Db = new Proxy(db, {
      get(t, p) {
        if (p === "batch") {
          return async (s: D1PreparedStatement[]) => {
            n++;
            if (n === 1) throw new Error("D1_ERROR: simulated");
            return t.batch(s);
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const r = await pruneRetention(flaky, NOW, { mode: "apply" });
    expect(r.errors.map((e) => e.family)).toEqual(["searches"]);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM searches").first<{ n: number }>())?.n).toBe(6); // 3 + their newer runs; atomic batch: nothing half-deleted
    const ok = await pruneRetention(db, NOW, { mode: "apply" });
    expect(ok.errors).toEqual([]);
    expect(ok.rows.searches).toBe(3);
  });

  it("rejects an unusable clock or mode and a non-positive limit", async () => {
    await expect(pruneRetention(db, 0, { mode: "dry_run" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(pruneRetention(db, NOW, { mode: "nope" as never })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(pruneRetention(db, NOW, { mode: "dry_run", limits: { searches: 0 } })).rejects.toMatchObject({ code: "invalid_input" });
    // limits can only be lowered
    for (let i = 0; i < 45; i++) await mkSearch({ ageDays: 40, children: false });
    const r = await pruneRetention(db, NOW, { mode: "dry_run", limits: { searches: 1000 } });
    expect(r.searchesSelected).toBe(PRUNE_LIMITS.searches);
  });
});

describe("recent_queries and rate_limit_counters", () => {
  async function rq(key: string, requestedDaysAgo: number, o: { curated?: number; completedDaysAgo?: number | null } = {}): Promise<void> {
    await insert("recent_queries", {
      query_key: key, marketplace: "US", query_display: key, last_requested_at: NOW - requestedDaysAgo * D - 0,
      curated: o.curated ?? 0,
      last_completed_at: o.completedDaysAgo === undefined || o.completedDaysAgo === null ? null : NOW - o.completedDaysAgo * D,
    });
  }

  it("keeps newest 200 plus curated plus completed within 365 d; deletes the rest, 100 per run", async () => {
    // 250 plain rows, requested 1..250 minutes ago (newest first)
    for (let i = 0; i < 250; i++) {
      await insert("recent_queries", { query_key: `US|plain-${String(i).padStart(3, "0")}`, marketplace: "US", query_display: "p", last_requested_at: NOW - i * 60_000 });
    }
    // exceptions, all older than the plain rows
    await rq("US|curated-old", 900, { curated: 1 });
    await rq("US|completed-recent", 800, { completedDaysAgo: 100 });
    await rq("US|completed-364", 800, { completedDaysAgo: 364 });
    await rq("US|completed-400", 800, { completedDaysAgo: 400 }); // deletable
    // 3 deletable exceptions-free rows out of the 200 window: plain 200..249 (50) + completed-400 = 51
    const dry = await run("dry_run");
    expect(dry.rows.recent_queries).toBe(51);
    const r = await run("apply");
    expect(r.rows.recent_queries).toBe(51);
    const left = await db.prepare("SELECT query_key FROM recent_queries").all<{ query_key: string }>();
    const keys = new Set(left.results.map((x) => x.query_key));
    expect(keys.size).toBe(200 + 3);
    expect(keys.has("US|plain-199")).toBe(true);
    expect(keys.has("US|plain-200")).toBe(false);
    expect(keys.has("US|curated-old")).toBe(true);
    expect(keys.has("US|completed-recent")).toBe(true);
    expect(keys.has("US|completed-364")).toBe(true);
    expect(keys.has("US|completed-400")).toBe(false);
    expect((await run("apply")).rows.recent_queries).toBe(0);
  });

  it("deletes at most 500 per run (PRUNE_LIMITS.recentQueries)", async () => {
    expect(PRUNE_LIMITS.recentQueries).toBe(500);
    for (let i = 0; i < 750; i++) {
      await insert("recent_queries", { query_key: `US|q-${String(i).padStart(3, "0")}`, marketplace: "US", query_display: "q", last_requested_at: NOW - i * 60_000 });
    }
    const a = await run("apply");
    expect(a.rows.recent_queries).toBe(500);
    expect(a.hasMoreByFamily.recent_queries).toBe(true);
    expect((await run("apply")).rows.recent_queries).toBe(50);
    expect((await run("apply")).rows.recent_queries).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM recent_queries").first<{ n: number }>())?.n).toBe(200);
  });

  it("rate_limit_counters: window_end < now - 2 d deleted (1000 per run), newer kept", async () => {
    expect(PRUNE_LIMITS.rateLimitCounters).toBe(1000);
    for (let i = 0; i < 1050; i++) await insert("rate_limit_counters", { counter_key: `ip:old-${i}`, count: 1, window_end: NOW - 2 * D - 1 - i });
    await insert("rate_limit_counters", { counter_key: "ip:edge", count: 1, window_end: NOW - 2 * D });
    await insert("rate_limit_counters", { counter_key: "ip:fresh", count: 1, window_end: NOW - D });
    await insert("rate_limit_counters", { counter_key: "fail:US|x|1", count: 1, window_end: NOW + 600_000 });
    expect((await run("dry_run")).rows.rate_limit_counters).toBe(1000);
    const a = await run("apply");
    expect(a.rows.rate_limit_counters).toBe(1000);
    expect(a.hasMoreByFamily.rate_limit_counters).toBe(true);
    const b = await run("apply");
    expect(b.rows.rate_limit_counters).toBe(50);
    expect(a.statements).toBeLessThanOrEqual(45);
    const left = await db.prepare("SELECT counter_key FROM rate_limit_counters ORDER BY counter_key").all<{ counter_key: string }>();
    expect(left.results.map((x) => x.counter_key)).toEqual(["fail:US|x|1", "ip:edge", "ip:fresh"]);
  });
});

describe("query plans", () => {
  it("no statement scans search_products or price_observations", async () => {
    for (let i = 0; i < 3; i++) await mkSearch({ ageDays: 40, snapshot: { ageDays: 31 } });
    const seen: Array<{ sql: string; args: unknown[] }> = [];
    // Records every bound statement (batch members included); statements are forwarded unchanged.
    const recorder: Db = {
      prepare: (sql: string) => {
        const st = db.prepare(sql);
        return {
          bind: (...a: unknown[]) => {
            seen.push({ sql, args: a });
            return st.bind(...(a as never[]));
          },
        };
      },
      batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
    } as unknown as Db;
    await pruneRetention(recorder, NOW, { mode: "dry_run" });
    await pruneRetention(recorder, NOW, { mode: "apply" });
    expect(seen.some((x) => /^DELETE FROM search_products WHERE search_id IN/.test(x.sql))).toBe(true);
    expect(seen.some((x) => /FROM search_products WHERE search_id IN/.test(x.sql))).toBe(true);
    expect(seen.length).toBeGreaterThan(15);
    let correlatedSeen = 0;
    for (const { sql, args } of seen) {
      const plan = await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...(args as never[]))
        .all<{ id: number; parent: number; detail: string }>();
      const rows = plan.results;
      for (const row of rows) {
        expect(row.detail, `${sql.slice(0, 80)} -> ${row.detail}`).not.toMatch(/SCAN (search_products|price_observations)\b/);
      }
      // no SCAN (aliased or not) below a CORRELATED subquery: it would be re-run for every outer row
      const below = (id: number): typeof rows => rows.filter((r) => r.parent === id).flatMap((r) => [r, ...below(r.id)]);
      for (const c of rows.filter((r) => /CORRELATED/.test(r.detail))) {
        correlatedSeen++;
        for (const r of below(c.id)) {
          expect(r.detail, `${sql.slice(0, 80)} -> correlated ${c.detail} / ${r.detail}`).not.toMatch(/^SCAN /);
        }
      }
    }
    expect(correlatedSeen).toBeGreaterThan(0); // the latest-run lookup is correlated but index-served: the walk really ran
  });
});
