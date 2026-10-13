import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Alert, AlertSink, QueueProducer } from "../../../src/app/types";
import { CAPACITY_REASONS } from "@valuescope/contracts";
import { reserve, type ReserveRequest } from "../../../src/db/ledger";
import {
  AUTO_TRIP_WORST_STATEMENTS,
  LEDGER_SWEEP_WORST_STATEMENTS,
  MAX_NUTRITION_SWEEP_PRODUCTS,
  ENRICHING_PAST_DEADLINE_SQL,
  NUTRITION_STUCK_SQL,
  ownerSql,
  OPEN_SEARCH_FAILED_JOB_SQL,
  SWEEP_STATEMENT_BUDGET,
  runDailySweep,
  runFiveMinuteSweep,
  runHourlySweep,
  type FiveMinuteSweepResult,
  type SweepDeps,
} from "../../../src/scheduled";
import { validateQueueMessage } from "../../../src/internal/validate-queue";
import type { NutritionLookupMessage, SearchAdvanceMessage } from "../../../src/internal/queue";
import { countingDb } from "../../../src/stages/statements";
import { FailingDb, H, MIN, SimClock, at, db, entry, ledgerCount, mkSnapshot, openReady, periodRowOf, uid } from "../db/ledger-helpers";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { insert, productRow } from "../db/schema-helpers";

const P = "brightdata" as const;
const KEY = "2036-03";
const APR = "2036-04";
const T0 = at("2036-03-10T12:00:00Z");
const B = at("2036-04-01T00:00:00Z");

let clock: SimClock;
let n = 0;
const pad = (i: number): string => String(i).padStart(17, "0"); // `swp` + 17 digits = the 20-char id body
const PERIOD_KEYS = ["2036-02", "2036-03", "2036-04"];

class Collect<T> implements QueueProducer<T> {
  readonly sent: T[] = [];
  failing = false;
  async send(body: T): Promise<void> {
    if (this.failing) throw new Error("queue down");
    this.sent.push(body);
  }
}
class Alerts implements AlertSink {
  readonly all: Alert[] = [];
  alert(a: Alert): void {
    this.all.push(a);
  }
}

let search: Collect<SearchAdvanceMessage>;
/** Messages for THIS file's jobs only: the shared D1 may hold due rows of other test files, which a global sweep also sends. */
const ownSent = (): SearchAdvanceMessage[] => search.sent.filter((m) => m.jobId.startsWith("job_swp"));
let nutr: Collect<NutritionLookupMessage>;
let alerts: Alerts;

function deps(over: Partial<SweepDeps> = {}): SweepDeps {
  let i = 0;
  return {
    db,
    clock,
    alerts,
    provider: P,
    searchProducer: search,
    nutritionProducer: nutr,
    ids: { messageId: () => `msg-${++i}`, traceId: () => `trace-${i}` },
    materialise: { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as never, rankingVersion: "ranking-v1" },
    ...over,
  };
}

async function mkSearch(): Promise<string> {
  n += 1;
  const id = `srch_swp${pad(n)}`;
  await db
    .prepare(
      `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status,
                             listing_stage, nutrition_stage, requested_at, updated_at)
       VALUES (?1, ?2, 'US', 'protein bars', 'Protein Bars', 1, 'fetching', 'running', 'pending', 1, 1)`,
    )
    .bind(id, uid("swp-key"))
    .run();
  return id;
}

interface JobOpts {
  status?: "queued" | "running" | "waiting" | "succeeded" | "failed" | "canceled";
  stage?: "trigger" | "poll" | "ingest" | "finalize";
  wakeAt?: number;
  leaseUntil?: number | null;
  deadlineAt?: number;
  attempts?: number;
  resendCount?: number;
}
async function mkJob(o: JobOpts = {}): Promise<string> {
  n += 1;
  const id = `job_swp${pad(n)}`;
  const status = o.status ?? "queued";
  const terminal = status === "succeeded" || status === "failed" || status === "canceled";
  const sid = await mkSearch();
  await db
    .prepare(
      `INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, attempts, max_attempts, resend_count,
                         lease_until, wake_at, deadline_at, created_at, updated_at, finished_at)
       VALUES (?1, 'search_fetch', ?2, ?3, ?4, ?5, ?6, 60, ?7, ?8, ?9, ?10, ?11, ?11, ?12)`,
    )
    .bind(
      id,
      sid,
      `search_fetch:${sid}`,
      status,
      o.stage ?? "poll",
      o.attempts ?? 1,
      o.resendCount ?? 0,
      o.leaseUntil ?? null,
      terminal ? null : (o.wakeAt ?? T0 - MIN),
      o.deadlineAt ?? T0 + 30 * MIN,
      T0 - 10 * MIN,
      terminal ? T0 - MIN : null,
    )
    .run();
  return id;
}

interface JobRow {
  status: string;
  wake_at: number | null;
  resend_count: number;
  last_error_code: string | null;
  search_id: string;
}
async function jobRow(id: string): Promise<JobRow> {
  const r = await db.prepare("SELECT status, wake_at, resend_count, last_error_code, search_id FROM jobs WHERE job_id = ?1").bind(id).first<JobRow>();
  if (r === null) throw new Error("job missing");
  return r;
}

/** Wraps D1 so that right before the statement starting with `prefix` runs, a "newer claim" bumps the job's attempts. */
function racingDb(prefix: string, jobId: string): typeof db {
  const wrapStmt = (st: D1PreparedStatement, hit: boolean): unknown => {
    const bump = async (): Promise<void> => {
      if (hit) await db.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE job_id = ?1").bind(jobId).run();
    };
    return {
      bind: (...a: unknown[]) => wrapStmt(st.bind(...a), hit),
      run: async () => (await bump(), st.run()),
      all: async () => (await bump(), st.all()),
      first: async (c?: string) => (await bump(), c === undefined ? st.first() : st.first(c)),
    };
  };
  return { prepare: (sql: string) => wrapStmt(db.prepare(sql), sql.startsWith(prefix)) } as unknown as typeof db;
}

async function searchRow(id: string): Promise<{ status: string; failure_code: string | null; version: number }> {
  const r = await db.prepare("SELECT status, failure_code, version FROM searches WHERE search_id = ?1").bind(id).first<{ status: string; failure_code: string | null; version: number }>();
  if (r === null) throw new Error("search missing");
  return r;
}

const req = (id: string, units = 80): ReserveRequest => ({ provider: P, snapshotId: id, searchId: "s", units, queryClass: "curated", configEnabled: true });
const ek = (entryId: string, periodKey = KEY) => ({ provider: P, periodKey, entryId });

/** A reserved ledger entry for `id` (the entry id is the snapshot id). */
async function reservedEntry(id: string): Promise<void> {
  const r = await reserve({ db, clock }, req(id));
  expect(r.ok).toBe(true);
}

/** Removes only the rows THIS file created (id prefixes and this file's period keys); never a global delete. */
async function wipe(): Promise<void> {
  const keys = PERIOD_KEYS.map((_, i) => `?${i + 2}`).join(", ");
  await db.prepare("DELETE FROM nutrition_lookups WHERE product_id LIKE 'asin:US:SW%'").run();
  await db.prepare("DELETE FROM search_results WHERE search_id LIKE 'srch_swp%'").run();
  await db.prepare("DELETE FROM search_products WHERE search_id LIKE 'srch_swp%'").run();
  await db.prepare("DELETE FROM page_fetch_state WHERE search_id LIKE 'srch_swp%'").run();
  await db.prepare("DELETE FROM products WHERE product_id LIKE 'asin:US:SW%'").run();
  await db.prepare(`DELETE FROM budget_ledger WHERE provider = ?1 AND period_key IN (${keys})`).bind(P, ...PERIOD_KEYS).run();
  await db.prepare("DELETE FROM fetch_snapshots WHERE snapshot_id LIKE 'swp-%'").run();
  await db.prepare("DELETE FROM jobs WHERE job_id LIKE 'job_swp%'").run();
  await db.prepare("DELETE FROM recent_queries WHERE query_key LIKE 'US|swp %'").run();
  await db.prepare("DELETE FROM searches WHERE search_id LIKE 'srch_swp%'").run();
  await db.prepare(`DELETE FROM budget_periods WHERE provider = ?1 AND period_key IN (${keys})`).bind(P, ...PERIOD_KEYS).run();
}

let savedFlags: { flag: string; value: number; reason: string | null }[] = [];
beforeAll(async () => {
  // the ledger reserve path needs scraping_enabled = 1 and no external trip; restored in afterAll
  savedFlags = (await db.prepare("SELECT flag, value, reason FROM runtime_flags WHERE flag IN ('scraping_enabled','external_trip')").all<{ flag: string; value: number; reason: string | null }>()).results;
  await db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run();
  await db.prepare("UPDATE runtime_flags SET value = 0, reason = NULL WHERE flag = 'external_trip'").run();
});
beforeEach(async () => {
  await wipe();
  clock = new SimClock(T0);
  search = new Collect();
  nutr = new Collect();
  alerts = new Alerts();
  await openReady({ db, clock }, P);
});
afterAll(async () => {
  await wipe();
  for (const f of savedFlags) await db.prepare("UPDATE runtime_flags SET value = ?2, reason = ?3 WHERE flag = ?1").bind(f.flag, f.value, f.reason).run();
});

describe("jobs: re-send, producer failure, exhaustion", () => {
  it("a due job is re-sent exactly once under two concurrent sweeps (ticket), with a valid sweeper message", async () => {
    const job = await mkJob({ status: "waiting", stage: "poll" });
    const [a, b] = await Promise.all([runFiveMinuteSweep(deps()), runFiveMinuteSweep(deps())]);
    expect(ownSent()).toHaveLength(1);
    const m = ownSent()[0] as SearchAdvanceMessage;
    expect(m).toMatchObject({ v: 1, type: "search.advance", jobId: job, origin: "sweeper", resend: 1, stage: "poll", idempotencyKey: `search.advance:${job}`, enqueuedAt: T0 });
    expect(validateQueueMessage(m).ok).toBe(true);
    expect(await jobRow(job)).toMatchObject({ status: "waiting", wake_at: T0 + 120_000, resend_count: 1 });
    // not due any more: a third sweep sends nothing
    await runFiveMinuteSweep(deps());
    expect(ownSent()).toHaveLength(1);
  });

  it("a producer failure leaves the job re-armable (never marked sent) and stops further sends in the run", async () => {
    const j1 = await mkJob({ wakeAt: T0 - 2 * MIN });
    const j2 = await mkJob({ wakeAt: T0 - MIN });
    search.failing = true;
    const r = await runFiveMinuteSweep(deps());
    expect(r.jobs).toMatchObject({ resent: 0, producerFailed: 1 });
    expect(r.remaining).toBeGreaterThanOrEqual(1); // j2 not armed: stays due
    expect(ownSent()).toHaveLength(0);
    expect(await jobRow(j1)).toMatchObject({ wake_at: T0 + 120_000, resend_count: 1, status: "queued" });
    expect(await jobRow(j2)).toMatchObject({ wake_at: T0 - MIN, resend_count: 0 });
    expect(alerts.all.some((x) => x.code === "sweep_producer_failed")).toBe(true);
    // later, healthy producer: j1 is due again after the push and is re-sent with resend = 2
    search.failing = false;
    clock.advance(121_000);
    const r2 = await runFiveMinuteSweep(deps());
    expect(ownSent()).toHaveLength(2);
    expect(ownSent().map((m) => [m.jobId, m.resend]).sort()).toEqual([[j1, 2], [j2, 1]].sort());
  });

  it("a job out of re-sends fails internal_error and sends nothing", async () => {
    const job = await mkJob({ resendCount: 5 });
    const r = await runFiveMinuteSweep(deps());
    expect(r.jobs.exhaustedFailed).toBeGreaterThanOrEqual(1);
    expect(ownSent()).toHaveLength(0);
    expect(await jobRow(job)).toMatchObject({ status: "failed", last_error_code: "internal_error", wake_at: null });
  });

  it("a not-yet-due or terminal job is not touched", async () => {
    const early = await mkJob({ wakeAt: T0 + 5 * MIN });
    const done = await mkJob({ status: "succeeded" });
    const r = await runFiveMinuteSweep(deps());
    expect(ownSent()).toHaveLength(0);
    expect((await jobRow(early)).resend_count).toBe(0);
    expect((await jobRow(done)).status).toBe("succeeded");
  });

  it("a claim that moved on after the select (attempts fence) is skipped: no send, no fail", async () => {
    const job = await mkJob({ status: "running", leaseUntil: T0 - MIN, wakeAt: T0 - MIN, attempts: 3 });
    const r = await runFiveMinuteSweep(deps({ db: racingDb("UPDATE jobs SET wake_at", job) }));
    expect(ownSent()).toHaveLength(0);
    expect(r.jobs).toMatchObject({ resent: 0, staleSkipped: 1, exhaustedFailed: 0 });
    expect(await jobRow(job)).toMatchObject({ status: "running", resend_count: 0 });
  });
});

describe("jobs: deadline and the ledger hold path", () => {
  it("a job past deadline before ready fails snapshot_deadline_exceeded and its entry is HELD, not released", async () => {
    const job = await mkJob({ status: "running", stage: "poll", leaseUntil: T0 + MIN, wakeAt: T0 - MIN, deadlineAt: T0 - 1 });
    await reservedEntry("swp-d1");
    await mkSnapshot({ id: "swp-d1", provider: P, status: "triggered", requestedAt: T0 - 40 * MIN, triggeredAt: T0 - 40 * MIN, jobId: job });
    const r = await runFiveMinuteSweep(deps());
    expect(r.jobs).toMatchObject({ deadlineFailed: 1, resent: 0 });
    expect(ownSent()).toHaveLength(0);
    expect(await jobRow(job)).toMatchObject({ status: "failed", last_error_code: "snapshot_deadline_exceeded" });
    expect(await entry(P, KEY, "swp-d1")).toMatchObject({ state: "uncertain_held", units_reserved: 0, units_uncertain: 80, reason: "job_terminal_unreconciled" });
    expect(r.ledger[0]).toMatchObject({ periodKey: KEY, held: 1 });
    expect(alerts.all.some((x) => x.code === "ledger_entries_held")).toBe(true);
  });

  it("past deadline after ready (ingest/finalize) fails ingest_failed; the entry is held with delivered units counted", async () => {
    const job = await mkJob({ status: "running", stage: "ingest", leaseUntil: T0 - MIN, wakeAt: T0 - MIN, deadlineAt: T0 - 1 });
    await reservedEntry("swp-d2");
    await mkSnapshot({ id: "swp-d2", provider: P, status: "ready", requestedAt: T0 - 40 * MIN, triggeredAt: T0 - 40 * MIN, readyAt: T0 - 20 * MIN, delivered: 30, jobId: job });
    await runFiveMinuteSweep(deps());
    expect(await jobRow(job)).toMatchObject({ status: "failed", last_error_code: "ingest_failed" });
    expect(await entry(P, KEY, "swp-d2")).toMatchObject({ state: "uncertain_held", units_consumed: 30, units_uncertain: 50, units_reserved: 0 });
  });

  it("the deadline fail is fenced: a newer claim between select and fail is left alone", async () => {
    const job = await mkJob({ status: "running", leaseUntil: T0 - MIN, wakeAt: T0 - MIN, deadlineAt: T0 - 1, attempts: 2 });
    const r = await runFiveMinuteSweep(deps({ db: racingDb("UPDATE jobs SET status = 'failed'", job) }));
    expect(r.jobs).toMatchObject({ deadlineFailed: 0, staleSkipped: 1 });
    expect(await jobRow(job)).toMatchObject({ status: "running" });
  });
});

describe("ledger: orphans, terminal jobs, reconciliation", () => {
  it("an orphan (no snapshot row) is released only after 10 minutes; an entry WITH a snapshot row never is", async () => {
    await reservedEntry("swp-orphan");
    await reservedEntry("swp-live");
    const job = await mkJob({ status: "running", stage: "trigger", leaseUntil: T0 + 30 * MIN, wakeAt: T0 + 30 * MIN });
    await mkSnapshot({ id: "swp-live", provider: P, status: "requested", requestedAt: T0, jobId: job });

    clock.advance(9 * MIN);
    await runFiveMinuteSweep(deps());
    expect(await entry(P, KEY, "swp-orphan")).toMatchObject({ state: "reserved" });

    clock.advance(2 * MIN); // 11 min
    const r = await runFiveMinuteSweep(deps());
    expect(r.ledger[0]).toMatchObject({ orphansReleased: 1 });
    expect(await entry(P, KEY, "swp-orphan")).toMatchObject({ state: "released", units_reserved: 0, reason: "orphan_no_snapshot" });
    expect(await entry(P, KEY, "swp-live")).toMatchObject({ state: "reserved", units_reserved: 80 });
  });

  it("a terminal (failed) job's reserved entry is held (L12), never left reserved or released", async () => {
    const job = await mkJob({ status: "failed" });
    await reservedEntry("swp-t1");
    await mkSnapshot({ id: "swp-t1", provider: P, status: "triggered", requestedAt: T0, triggeredAt: T0, jobId: job });
    const r = await runFiveMinuteSweep(deps());
    expect(r.ledger[0]).toMatchObject({ held: 1 });
    expect(await entry(P, KEY, "swp-t1")).toMatchObject({ state: "uncertain_held", units_uncertain: 80, reason: "job_terminal_unreconciled" });
  });

  it("a succeeded job's reserved entry is reconciled (L13) with delivered units", async () => {
    const job = await mkJob({ status: "succeeded" });
    await reservedEntry("swp-s1");
    await mkSnapshot({ id: "swp-s1", provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0 + MIN, delivered: 66, jobId: job });
    const r = await runFiveMinuteSweep(deps());
    expect(r.ledger[0]).toMatchObject({ reconciled: 1 });
    expect(await entry(P, KEY, "swp-s1")).toMatchObject({ state: "reconciled", units_consumed: 66, units_reserved: 0 });
  });

  it("an ingested snapshot with a FAILED job is reconciled (L12b), not held", async () => {
    const job = await mkJob({ status: "failed" });
    await reservedEntry("swp-b1");
    await mkSnapshot({ id: "swp-b1", provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0 + MIN, delivered: 40, jobId: job });
    const r = await runFiveMinuteSweep(deps());
    expect(r.ledger[0]).toMatchObject({ reconciledAfterFailedJob: 1, held: 0 });
    expect(await entry(P, KEY, "swp-b1")).toMatchObject({ state: "reconciled", units_consumed: 40, units_reserved: 0 });
  });

  it("a D1 error in the ledger read stops the ledger steps and is recorded, never read as zero usage", async () => {
    const failing = {
      prepare: (sql: string) => {
        const st = db.prepare(sql);
        if (!/budget_ledger/.test(sql)) return st;
        const boom = (): never => {
          throw new Error("injected D1 failure");
        };
        const w = { bind: () => w, run: boom, all: boom, first: boom };
        return w;
      },
    } as unknown as typeof db;
    const r = await runFiveMinuteSweep(deps({ db: failing }));
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ step: "ledger.sweep" });
    expect(r.ledger).toHaveLength(0);
    expect(alerts.all.map((a) => a.code)).toContain("sweep_step_failed");
    expect(JSON.stringify(alerts.all)).not.toMatch(/SELECT|UPDATE/);
  });

  it("the previous period is swept for 48 h after the boundary, and not after", async () => {
    // a March entry whose job failed after the boundary
    clock.set(B - 2 * H);
    await reservedEntry("swp-p1");
    const job = await mkJob({ status: "failed" });
    await mkSnapshot({ id: "swp-p1", provider: P, status: "triggered", requestedAt: B - 2 * H, triggeredAt: B - 2 * H, jobId: job });
    clock.set(B + 5 * H);
    await openReady({ db, clock }, P);
    const r = await runFiveMinuteSweep(deps());
    expect(r.ledger.map((l) => l.periodKey)).toEqual([APR, KEY]);
    expect(await entry(P, KEY, "swp-p1")).toMatchObject({ state: "uncertain_held" });

    // beyond 48 h with shadows done: the previous period is not probed
    await db.prepare("UPDATE budget_ledger SET state = 'reserved', units_reserved = units_estimated, units_uncertain = 0 WHERE entry_id = 'swp-p1'").run();
    clock.set(B + 3 * 24 * H);
    const r2 = await runFiveMinuteSweep(deps());
    expect(r2.ledger.map((l) => l.periodKey)).toEqual([APR]);
    expect(await entry(P, KEY, "swp-p1")).toMatchObject({ state: "reserved" });
  });
});

describe("search repair", () => {
  it("a search left fetching with a failed job is repaired exactly once; a succeeded job's search is untouched", async () => {
    const failed = await mkJob({ status: "failed" });
    await db.prepare("UPDATE jobs SET last_error_code = 'snapshot_failed' WHERE job_id = ?1").bind(failed).run();
    const ok = await mkJob({ status: "succeeded" });
    const failedSearch = (await jobRow(failed)).search_id;
    const okSearch = (await jobRow(ok)).search_id;
    const v0 = (await searchRow(failedSearch)).version;

    const r = await runFiveMinuteSweep(deps());
    expect(r.searches.repaired).toBeGreaterThanOrEqual(1);
    expect(await searchRow(failedSearch)).toMatchObject({ status: "failed", failure_code: "upstream_failed", version: v0 + 1 });
    expect(await searchRow(okSearch)).toMatchObject({ status: "fetching", failure_code: null });

    const again = await runFiveMinuteSweep(deps());
    expect((await searchRow(failedSearch)).version).toBe(v0 + 1);
  });

  it("a deadline-failed job repairs its search in the same run with upstream_timeout", async () => {
    const job = await mkJob({ status: "running", stage: "poll", leaseUntil: T0 - MIN, wakeAt: T0 - MIN, deadlineAt: T0 - 1 });
    const r = await runFiveMinuteSweep(deps());
    expect(r.jobs.deadlineFailed).toBeGreaterThanOrEqual(1);
    expect(await searchRow((await jobRow(job)).search_id)).toMatchObject({ status: "failed", failure_code: "upstream_timeout" });
  });

  it("exhausted re-sends map to internal_error", async () => {
    const ex = await mkJob({ resendCount: 5 });
    await runFiveMinuteSweep(deps());
    expect(await searchRow((await jobRow(ex)).search_id)).toMatchObject({ status: "failed", failure_code: "internal_error" });
  });

  async function capacityFailed(message: string | null): Promise<{ job: string; sid: string }> {
    const job = await mkJob({ status: "failed" });
    await db.prepare("UPDATE jobs SET last_error_code = 'search_capacity_reached', last_error_message = ?2 WHERE job_id = ?1").bind(job, message).run();
    return { job, sid: (await jobRow(job)).search_id };
  }
  const capRow = async (sid: string): Promise<{ status: string; failure_code: string | null; capacity_reason: string | null; version: number }> =>
    (await db.prepare("SELECT status, failure_code, capacity_reason, version FROM searches WHERE search_id = ?1").bind(sid).first()) as never;

  it("a capacity-failed job with a still-open search is repaired with the reason parsed from its message; a replay is a no-op", async () => {
    const { sid } = await capacityFailed("refused:allowance_exhausted");
    const v0 = (await searchRow(sid)).version;
    const r = await runFiveMinuteSweep(deps());
    expect(r.errors).toEqual([]);
    expect(await capRow(sid)).toMatchObject({ status: "failed", failure_code: "search_capacity_reached", capacity_reason: "allowance_exhausted", version: v0 + 1 });
    await runFiveMinuteSweep(deps());
    expect(await capRow(sid)).toMatchObject({ status: "failed", capacity_reason: "allowance_exhausted", version: v0 + 1 });
  });

  it("every capacity reason round-trips; closed gate, unrecognised and missing messages fall back to scraping_disabled", async () => {
    const cases: [string | null, string][] = [
      ...CAPACITY_REASONS.map((x): [string | null, string] => [`refused:${x}`, x]),
      ["gate_closed:kill_switch", "scraping_disabled"],
      ["refused:not_a_reason", "scraping_disabled"],
      ["garbage", "scraping_disabled"],
      [null, "scraping_disabled"],
    ];
    for (const [message, expected] of cases) {
      const { sid } = await capacityFailed(message);
      await runFiveMinuteSweep(deps());
      expect(await capRow(sid), String(message)).toMatchObject({ status: "failed", failure_code: "search_capacity_reached", capacity_reason: expected });
    }
  });

  it("a capacity-failed job whose search is not queued/fetching is left alone", async () => {
    const { sid } = await capacityFailed("refused:low_demand");
    await db.prepare("UPDATE searches SET status = 'enriching', as_of = 1 WHERE search_id = ?1").bind(sid).run();
    const v0 = (await searchRow(sid)).version;
    await runFiveMinuteSweep(deps());
    expect(await capRow(sid)).toMatchObject({ status: "enriching", failure_code: null, capacity_reason: null, version: v0 });
  });

  it("the discovery select is index-driven (no full SCAN of jobs)", async () => {
    const p = await db.prepare(`EXPLAIN QUERY PLAN ${OPEN_SEARCH_FAILED_JOB_SQL}`).bind(3).all<{ detail: string }>();
    const text = p.results.map((x) => x.detail).join(" | ");
    expect(text).not.toMatch(/SCAN jobs/);
  });
});

describe("statement budget", () => {
  async function manyDue(count: number): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < count; i++) out.push(await mkJob({ wakeAt: T0 - (count - i) * 1000 }));
    return out;
  }

  it("never exceeds 45 counted statements with many due jobs, reports stoppedEarly/remaining, and the rest is done next run", async () => {
    await manyDue(25);
    const outer = countingDb(db);
    const r = await runFiveMinuteSweep(deps({ db: outer.db }));
    expect(r.statements).toBe(outer.count()); // the sweep's own count equals an independent count
    expect(r.statements).toBeLessThanOrEqual(SWEEP_STATEMENT_BUDGET);
    expect(r.jobs.selectedDue).toBe(20); // LIMIT-clamped
    expect(r.stoppedEarly).toBe(true);
    expect(r.remaining).toBeGreaterThanOrEqual(20 - r.jobs.resent); // other files' due rows can only add to it
    expect(r.jobs.resent).toBeGreaterThan(0);
    expect(r.ledger).toHaveLength(1); // the ledger step kept its reserved room
    const sentFirst = ownSent().length;
    expect(ownSent().length).toBeLessThanOrEqual(r.jobs.resent);

    clock.advance(MIN);
    const r2 = await runFiveMinuteSweep(deps());
    expect(r2.statements).toBeLessThanOrEqual(SWEEP_STATEMENT_BUDGET);
    expect(ownSent().length).toBeGreaterThan(sentFirst);
    // no job was re-sent twice in the two runs (tickets): each job id appears once
    const ids = ownSent().map((m) => m.jobId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a lowered budget is honoured (ledger worst case reserved, no job action fits)", async () => {
    await manyDue(5);
    const r = await runFiveMinuteSweep(deps({ statementBudget: 25 }));
    expect(r.statements).toBeLessThanOrEqual(25);
    expect(r.stoppedEarly).toBe(true);
    expect(r.jobs.resent).toBe(0);
    expect(r.remaining).toBeGreaterThanOrEqual(5);
    expect(r.ledger).toHaveLength(1);
  });

  it("the documented reservations are consistent with the hard limit", () => {
    // 3 selects + nutrition select + one job action + the ledger worst case must fit (the previous period is checked at run time)
    expect(3 + 1 + 2 + LEDGER_SWEEP_WORST_STATEMENTS).toBeLessThanOrEqual(SWEEP_STATEMENT_BUDGET);
    expect(AUTO_TRIP_WORST_STATEMENTS).toBeLessThan(SWEEP_STATEMENT_BUDGET);
  });
});

describe("nutrition stuck lookups", () => {
  async function lookup(i: number, status: string, wake: number, round: number, lease: number | null): Promise<string> {
    const id = `asin:US:SW${String(i).padStart(8, "0")}`;
    await insert("products", productRow({ pid: id, sid: "", nid: "", period: "" }));
    await insert("nutrition_lookups", {
      product_id: id, status, round, attempts: 1, lease_until: lease, next_attempt_at: status === "retry_wait" ? wake : null,
      wake_at: wake, updated_at: T0 - H,
    });
    return id;
  }

  it("re-sends expired in_progress leases and due retry_wait rows, bounded (<= 5 ids, <= 25 products), read-only", async () => {
    const stuck: string[] = [];
    for (let i = 0; i < 14; i++) stuck.push(await lookup(i, "in_progress", T0 - H + i, 1, T0 - H + i));
    for (let i = 14; i < 28; i++) stuck.push(await lookup(i, "retry_wait", T0 - MIN + i, 2, null));
    const live: string[] = [];
    for (let i = 28; i < 34; i++) live.push(await lookup(i, "in_progress", T0 + 5 * MIN, 1, T0 + 5 * MIN));
    const before = await db.prepare("SELECT product_id, status, round, attempts, wake_at, updated_at FROM nutrition_lookups WHERE product_id LIKE 'asin:US:SW%' ORDER BY product_id").all();

    const r = await runFiveMinuteSweep(deps());
    expect(r.nutrition.candidates).toBe(MAX_NUTRITION_SWEEP_PRODUCTS);
    expect(nutr.sent.length).toBeLessThanOrEqual(5);
    expect(nutr.sent.length).toBe(r.nutrition.messages);
    const all: string[] = [];
    for (const m of nutr.sent) {
      expect(m.productIds.length).toBeGreaterThanOrEqual(1);
      expect(m.productIds.length).toBeLessThanOrEqual(5);
      expect(new Set(m.productIds).size).toBe(m.productIds.length);
      expect(m).toMatchObject({ origin: "sweeper", searchId: null, resend: 0 });
      expect([1, 2]).toContain(m.round);
      expect(validateQueueMessage(m).ok).toBe(true);
      all.push(...m.productIds);
    }
    expect(all.length).toBeLessThanOrEqual(25);
    expect(new Set(all).size).toBe(all.length);
    for (const id of all) {
      expect(stuck).toContain(id);
      expect(live).not.toContain(id);
    }
    // the sweep claims nothing: expired leases only move to retry_wait (due now, attempts/round untouched); live leases unchanged
    expect(r.nutrition.released).toBe(14);
    const after = await db.prepare("SELECT product_id, status, round, attempts, wake_at, updated_at FROM nutrition_lookups WHERE product_id LIKE 'asin:US:SW%' ORDER BY product_id").all<{ product_id: string; status: string; round: number; attempts: number }>();
    const b = before.results as { product_id: string; status: string; round: number; attempts: number }[];
    expect(after.results.map((x) => [x.product_id, x.round, x.attempts])).toEqual(b.map((x) => [x.product_id, x.round, x.attempts]));
    for (const x of after.results) if (live.includes(x.product_id)) expect(x.status).toBe("in_progress");
    for (const id of stuck) expect((after.results.find((x) => x.product_id === id) as { status: string }).status).toBe("retry_wait");
  });

  it("a nutrition producer failure is recorded and stops the step; the job re-sends still happened", async () => {
    await lookup(1, "retry_wait", T0 - MIN, 1, null);
    await mkJob();
    nutr.failing = true;
    const r = await runFiveMinuteSweep(deps());
    expect(r.nutrition).toMatchObject({ messages: 0, producerFailed: 1 });
    expect(r.jobs.resent).toBe(1);
    expect(r.errors).toEqual([]);
  });

  it("the select is index-served (idx_nutrition_lookups_wake) without a temp sort on the wake order", async () => {
    const p = await db.prepare(`EXPLAIN QUERY PLAN ${NUTRITION_STUCK_SQL}`).bind(T0, 25).all<{ detail: string }>();
    const text = p.results.map((x) => x.detail).join(" | ");
    expect(text).toContain("idx_nutrition_lookups_wake");
  });
});

describe("idempotent replay of the whole sweep", () => {
  it("a second identical sweep changes nothing and sends nothing", async () => {
    const dueJob = await mkJob({ wakeAt: T0 - MIN });
    const deadJob = await mkJob({ status: "running", leaseUntil: T0 - MIN, wakeAt: T0 - MIN, deadlineAt: T0 - 1 });
    const okJob = await mkJob({ status: "succeeded" });
    await reservedEntry("swp-r1");
    await mkSnapshot({ id: "swp-r1", provider: P, status: "triggered", requestedAt: T0 - 40 * MIN, triggeredAt: T0 - 40 * MIN, jobId: deadJob });
    await reservedEntry("swp-r2");
    await mkSnapshot({ id: "swp-r2", provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0, delivered: 50, jobId: okJob });
    await reservedEntry("swp-r3"); // orphan
    clock.advance(11 * MIN);

    const first: FiveMinuteSweepResult = await runFiveMinuteSweep(deps());
    expect(first.errors).toEqual([]);
    const snapshot = async (): Promise<string> => {
      const l = await db.prepare("SELECT entry_id, state, units_reserved, units_consumed, units_uncertain, reason FROM budget_ledger WHERE provider = ?1 ORDER BY entry_id").bind(P).all();
      const j = await db.prepare("SELECT job_id, status, resend_count, wake_at FROM jobs ORDER BY job_id").all();
      return JSON.stringify([l.results, j.results]);
    };
    const state1 = await snapshot();
    const sent1 = ownSent().length;
    const second = await runFiveMinuteSweep(deps());
    expect(second.errors).toEqual([]);
    expect(await snapshot()).toBe(state1);
    expect(ownSent().length).toBe(sent1);
    expect(second.jobs).toMatchObject({ resent: 0, deadlineFailed: 0, exhaustedFailed: 0 });
    expect(second.ledger[0]).toMatchObject({ orphansReleased: 0, held: 0, reconciled: 0, reconciledAfterFailedJob: 0 });
    expect(await jobRow(dueJob)).toMatchObject({ resend_count: 1 });
    expect(await entry(P, KEY, "swp-r1")).toMatchObject({ state: "uncertain_held" });
    expect(await entry(P, KEY, "swp-r2")).toMatchObject({ state: "reconciled", units_consumed: 50 });
    expect(await entry(P, KEY, "swp-r3")).toMatchObject({ state: "released" });
  });
});

describe("hourly sweep: month boundary", () => {
  async function marchScrape(id: string, triggeredAt: number): Promise<void> {
    clock.set(triggeredAt);
    await openReady({ db, clock }, P);
    await reservedEntry(id);
    await mkSnapshot({ id, provider: P, status: "triggered", requestedAt: triggeredAt, triggeredAt });
  }

  it("shadow pass precedes close-out; shadows_done only with the shadow written; replay changes nothing", async () => {
    await marchScrape("swp-h1", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    const r = await runHourlySweep(deps());
    expect(r.errors).toEqual([]);
    expect(r.boundary).toMatchObject({ periodKey: APR, shadowed: 1, markedDone: true, closed: 1 });
    expect(await entry(P, APR, "shadow:swp-h1")).toMatchObject({ kind: "boundary_shadow", state: "uncertain_held", units_uncertain: 80 });
    expect(await entry(P, KEY, "swp-h1")).toMatchObject({ state: "expired_unresolved" });
    expect((await periodRowOf(P, APR))?.shadows_done).toBe(1);
    expect(r.autoTrip).toMatchObject({ periodKey: APR, trip: false });
    expect(r.statements).toBeLessThanOrEqual(SWEEP_STATEMENT_BUDGET);

    const again = await runHourlySweep(deps());
    expect(again.boundary).toMatchObject({ shadowed: 0, closed: 0, shadowsReconciled: 0, shadowsReleased: 0 });
    expect(await ledgerCount(P, APR)).toBe(1);
  });

  it("an injected D1 failure at any statement never leaves shadows_done = 1 without the shadow, and a clean run converges once", async () => {
    let injected = 0;
    for (const mode of ["before", "after"] as const) {
      for (let failAt = 1; failAt <= 40; failAt++) {
        await wipe();
        await marchScrape("swp-h2", B - 31 * MIN);
        clock.set(B + 31 * MIN);
        const f = new FailingDb(db, failAt, mode);
        const r = await runHourlySweep(deps({ db: f.asDb() }));
        if (r.errors.length > 0) injected += 1;
        const reached = f.count >= failAt; // false once failAt is beyond every statement of a healthy pass: stop (bounded loop)
        const done = (await periodRowOf(P, APR))?.shadows_done === 1;
        const shadow = await entry(P, APR, "shadow:swp-h2");
        if (done) expect(shadow).not.toBeNull();
        // heal
        const healed = await runHourlySweep(deps());
        expect(healed.errors).toEqual([]);
        expect(await ledgerCount(P, APR)).toBe(1);
        expect((await periodRowOf(P, APR))?.shadows_done).toBe(1);
        expect(await entry(P, APR, "shadow:swp-h2")).toMatchObject({ units_uncertain: 80 });
        expect(await entry(P, KEY, "swp-h2")).toMatchObject({ state: "expired_unresolved" });
        if (!reached) break;
      }
    }
    expect(injected).toBeGreaterThan(0);
    // ~15 statements x 2 modes, each with arrange + heal: slow under parallel load, so the timeout is explicit (not a determinism issue)
  }, 120_000);

  it("autoTrip is skipped when the boundary pass failed (fail closed) and alerts carry no SQL", async () => {
    clock.set(B + 31 * MIN);
    const f = new FailingDb(db, 1, "before");
    const r = await runHourlySweep(deps({ db: f.asDb() }));
    expect(r.boundary).toBeNull();
    expect(r.autoTrip).toBeNull();
    expect(r.errors[0]).toMatchObject({ step: "ledger.boundary" });
    expect(alerts.all).toEqual([{ code: "sweep_step_failed", fields: { step: "ledger.boundary", code: "unavailable" } }]);
  });
});

describe("enriching searches: deadline, lost fan-out, owning search", () => {
  let pn = 0;
  async function mkProduct(): Promise<string> {
    pn += 1;
    const id = `asin:US:SX${String(pn).padStart(8, "0")}`;
    await insert("products", productRow({ pid: id, sid: "", nid: "", period: "" }));
    return id;
  }
  interface EnrichOpts {
    products?: number;
    deadlineAt?: number;
    listingDoneAt?: number;
    status?: string;
  }
  async function mkEnriching(o: EnrichOpts = {}): Promise<{ sid: string; pids: string[]; queryKey: string }> {
    n += 1;
    const sid = `srch_swp${pad(n)}`;
    const q = `swp q${n}`;
    const count = o.products ?? 2;
    await db
      .prepare(
        `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status,
                               listing_stage, nutrition_stage, requested_at, updated_at, page_coverage, as_of, products_total,
                               listing_done_at, nutrition_deadline_at)
         VALUES (?1, ?2, 'US', ?3, ?3, 1, ?4, 'done', 'running', ?5, ?5, 'full', ?5, ?6, ?7, ?8)`,
      )
      .bind(sid, uid("swp-key"), q, o.status ?? "enriching", T0 - H, count, o.listingDoneAt ?? T0 - 5 * MIN, o.deadlineAt ?? T0 + 25 * MIN)
      .run();
    await db
      .prepare("INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at) VALUES (?1, 'US', ?2, ?3)")
      .bind(`US|${q}`, q, T0 - H)
      .run();
    const pids: string[] = [];
    for (let i = 1; i <= count; i++) {
      const pid = await mkProduct();
      pids.push(pid);
      await insert("search_products", { search_id: sid, position: i, product_id: pid, page: 1, position_on_page: i, attribution: "single_page_request", snapshot_id: "snap" });
    }
    return { sid, pids, queryKey: `US|${q}` };
  }
  async function results(sid: string): Promise<number> {
    return (await db.prepare("SELECT COUNT(*) AS c FROM search_results WHERE search_id = ?1").bind(sid).first<{ c: number }>())?.c ?? -1;
  }
  async function completedAt(key: string): Promise<number | null> {
    return (await db.prepare("SELECT last_completed_at AS t FROM recent_queries WHERE query_key = ?1").bind(key).first<{ t: number | null }>())?.t ?? null;
  }

  it("past nutrition_deadline_at: materialised once, set partial, recent_queries stamped; replay is a no-op", async () => {
    const e = await mkEnriching({ deadlineAt: T0 - MIN });
    const r = await runFiveMinuteSweep(deps());
    expect(r.errors).toEqual([]);
    expect(r.deadline.expired).toBeGreaterThanOrEqual(1);
    expect(r.deadline.completed).toBeGreaterThanOrEqual(1);
    expect(await searchRow(e.sid)).toMatchObject({ status: "partial" });
    expect(await results(e.sid)).toBe(1);
    expect(await completedAt(e.queryKey)).toBe(T0);
    const v1 = (await searchRow(e.sid)).version;

    const again = await runFiveMinuteSweep(deps());
    expect(await results(e.sid)).toBe(1);
    expect((await searchRow(e.sid)).version).toBe(v1);
    expect(await completedAt(e.queryKey)).toBe(T0);
  });

  it("before the deadline nothing is materialised or flipped; a superseded materialise is never marked done", async () => {
    const e = await mkEnriching({ deadlineAt: T0 + 10 * MIN });
    const r = await runFiveMinuteSweep(deps());
    expect(await searchRow(e.sid)).toMatchObject({ status: "enriching" });
    expect(await results(e.sid)).toBe(0);

    // a writer bumps searches.version between the sweeper's read and write (both attempts): superseded, status unchanged
    const late = await mkEnriching({ deadlineAt: T0 - MIN });
    const racing = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        await db.prepare("UPDATE searches SET version = version + 1 WHERE search_id = ?1").bind(late.sid).run();
        return db.batch(stmts);
      },
    } as unknown as typeof db;
    const r2 = await runFiveMinuteSweep(deps({ db: racing }));
    expect(r2.deadline.superseded).toBeGreaterThanOrEqual(1);
    expect(await searchRow(late.sid)).toMatchObject({ status: "enriching" });
    expect(await completedAt(late.queryKey)).toBeNull();
    // the next (healthy) run finishes it
    const r3 = await runFiveMinuteSweep(deps());
    expect(r3.deadline.expired).toBeGreaterThanOrEqual(1);
    expect(r3.deadline.completed).toBeGreaterThanOrEqual(1);
    expect(await searchRow(late.sid)).toMatchObject({ status: "partial" });
  });

  it("lost fan-out: after the grace the missing lookups are re-sent in one <= 5 message with the search id; not before; not once claimed", async () => {
    const young = await mkEnriching({ products: 3, listingDoneAt: T0 - 5 * MIN });
    const lost = await mkEnriching({ products: 7, listingDoneAt: T0 - 11 * MIN });
    const r = await runFiveMinuteSweep(deps());
    expect(r.nutrition).toMatchObject({ fanoutSearches: 1, fanoutMessages: 1, fanoutProducts: 5 });
    const m = nutr.sent.filter((x) => x.searchId === lost.sid);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ origin: "sweeper", round: 1, resend: 0, productIds: lost.pids.slice(0, 5), idempotencyKey: `nutrition.lookup:${lost.sid}:0:1` });
    expect(validateQueueMessage(m[0]).ok).toBe(true);
    expect(nutr.sent.some((x) => x.searchId === young.sid)).toBe(false);

    // the consumer claims the first five: the next sweep re-sends only the two still missing
    for (const pid of lost.pids.slice(0, 5)) {
      await insert("nutrition_lookups", { product_id: pid, status: "in_progress", round: 1, attempts: 1, lease_until: T0 + 10 * MIN, wake_at: T0 + 10 * MIN, updated_at: T0 });
    }
    nutr.sent.length = 0;
    await runFiveMinuteSweep(deps());
    const m2 = nutr.sent.filter((x) => x.searchId === lost.sid);
    expect(m2).toHaveLength(1);
    expect(m2[0]?.productIds).toEqual(lost.pids.slice(5));
  });

  it("stuck lookups carry the owning enriching search id only when exactly one enriching search contains the product", async () => {
    const a = await mkEnriching({ products: 1 });
    const b = await mkEnriching({ products: 1 });
    const done = await mkEnriching({ products: 1, status: "partial" });
    const shared = await mkProduct();
    for (const sid of [a.sid, b.sid]) {
      await insert("search_products", { search_id: sid, position: 2, product_id: shared, page: 1, position_on_page: 2, attribution: "single_page_request", snapshot_id: "snap" });
    }
    const orphan = await mkProduct();
    const ids = [a.pids[0] as string, shared, orphan, done.pids[0] as string];
    for (const pid of ids) {
      await insert("nutrition_lookups", { product_id: pid, status: "retry_wait", round: 1, attempts: 1, next_attempt_at: T0 - MIN, wake_at: T0 - MIN, updated_at: T0 - H });
    }
    await runFiveMinuteSweep(deps());
    const ownerOf = (pid: string): string | null | undefined => nutr.sent.find((m) => m.productIds.includes(pid as never))?.searchId;
    expect(ownerOf(a.pids[0] as string)).toBe(a.sid); // unambiguous
    expect(ownerOf(shared)).toBeNull(); // two enriching searches: ambiguous
    expect(ownerOf(orphan)).toBeNull(); // no search
    expect(ownerOf(done.pids[0] as string)).toBeNull(); // its search is not enriching
    for (const m of nutr.sent) {
      expect(validateQueueMessage(m).ok).toBe(true);
      expect(new Set(m.productIds.map((p) => ownerOfSearch(m, p))).size).toBe(1);
    }
    function ownerOfSearch(m: NutritionLookupMessage, _p: string): string | null {
      return m.searchId;
    }
  });

  it("an enriching search with a failed job is neither selected nor modified (no repair statements)", async () => {
    const e = await mkEnriching({ deadlineAt: T0 + 20 * MIN });
    await db
      .prepare(
        `INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, attempts, max_attempts, resend_count,
                           wake_at, deadline_at, last_error_code, created_at, updated_at, finished_at)
         VALUES (?1, 'search_fetch', ?2, ?3, 'failed', 'finalize', 1, 60, 0, NULL, ?4, 'ingest_failed', ?5, ?5, ?5)`,
      )
      .bind(`job_swp${pad(++n)}`, e.sid, `search_fetch:${e.sid}`, T0 + MIN, T0 - MIN)
      .run();
    const v = (await searchRow(e.sid)).version;
    await runFiveMinuteSweep(deps());
    expect(await searchRow(e.sid)).toMatchObject({ status: "enriching", failure_code: null, version: v });
  });

  it("the owner and deadline selects are index-driven (no full SCAN of search_products / searches)", async () => {
    const plan = async (sql: string, ...b: (string | number)[]): Promise<string> =>
      (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...b).all<{ detail: string }>()).results.map((x) => x.detail).join(" | ");
    const o = await plan(ownerSql(3), "a", "b", "c");
    expect(o).not.toMatch(/SCAN sp/);
    expect(o).toContain("uq_searches_active");
    const d = await plan(ENRICHING_PAST_DEADLINE_SQL, T0, 3);
    expect(d).toContain("uq_searches_active");
  });
});

describe("daily sweep", () => {
  it("runs the dry-run prune by default (detailed drills in daily-ops.test.ts)", async () => {
    expect((await runDailySweep(deps())).mode).toBe("dry_run");
  });
});
