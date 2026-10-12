// Shared fixtures for the M5 search consumer tests. Not a test file. Real local D1; providers are fakes or the REAL Bright Data
// adapter over a scripted HttpClient / spy fetch. No network: the global fetch guard (test/workers/setup.ts) must stay untouched.
import type { EpochMs } from "@valuescope/contracts";
import type { Alert, DeliveryInfo, SearchConsumerDeps } from "../../../src/app/types";
import type { Db } from "../../../src/db/core";
import type { LedgerCtx } from "../../../src/db/ledger";
import { createSearchAndJob } from "../../../src/db/search";
import type { ProviderResult, SearchProvider } from "../../../src/internal/providers";
import type { FetchLike, HttpClient, HttpRequest, HttpResponse } from "../../../src/providers/http-types";
import { createBrightDataProvider } from "../../../src/providers/search";
import { cleanup, db, openReady, SimClock } from "../db/ledger-helpers";
import { T0 } from "../stages/stage-fixtures";

export { db, T0 };

const ALPH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const rnd = (n: number): string => Array.from({ length: n }, () => ALPH[Math.floor(Math.random() * ALPH.length)]).join("");

export interface QWorld {
  clock: SimClock;
  ctx: LedgerCtx;
  alerts: Alert[];
  logs: { event: string; fields: Record<string, unknown> }[];
}

/** Jobs created by these tests use the `job_q` prefix (job ids must match ^job_[0-9A-Za-z_-]{20}$ to pass validation). */
export async function resetQWorld(provider: "fake" | "brightdata"): Promise<QWorld> {
  await cleanup(provider);
  await db.prepare("DELETE FROM jobs WHERE job_id LIKE 'job_q%'").run();
  await db.prepare("DELETE FROM rate_limit_counters WHERE counter_key LIKE 'late_ingest:%' OR counter_key LIKE 'fail:US|qc %'").run();
  const clock = new SimClock(T0);
  const ctx: LedgerCtx = { db, clock };
  await openReady(ctx, provider);
  return { clock, ctx, alerts: [], logs: [] };
}

export interface QJob {
  readonly searchId: string;
  readonly jobId: string;
  readonly searchKey: string;
  readonly query: string;
}

export async function mkQJob(w: QWorld, pages: 1 | 2 | 3 = 1): Promise<QJob> {
  const searchId = `srch_${rnd(20)}`;
  const jobId = `job_q${rnd(19)}`;
  const query = `qc ${rnd(8).toLowerCase()}`;
  const searchKey = `US|${query}|${pages}`;
  const now = Number(w.clock.now());
  const r = await createSearchAndJob(db, {
    searchId, jobId, searchKey, queryKey: `US|${query}`, marketplace: "US", queryNormalized: query, queryDisplay: query,
    pagesRequested: pages, previousSearchId: null, now: now as EpochMs, deadlineAt: (now + 30 * 60_000) as EpochMs,
  });
  if (!r.created) throw new Error("search not created");
  return { searchId, jobId, searchKey, query };
}

export function message(j: QJob, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1, type: "search.advance", messageId: `m-${rnd(8)}`, idempotencyKey: `search.advance:${j.jobId}`, enqueuedAt: T0,
    origin: "api", traceId: `t-${rnd(8)}`, resend: 0, jobId: j.jobId, searchId: j.searchId, stage: "trigger", ...over,
  };
}

export function info(w: QWorld, attempt = 1, maxDeliveries = 81): DeliveryInfo {
  return { deliveryAttempt: attempt, maxDeliveries, now: Number(w.clock.now()) as EpochMs };
}

/** Records the SQL text of every executed statement (each batch member counts). Optional hang injection = Worker killed. */
export interface SqlLog {
  readonly db: Db;
  sql: string[];
  writes(): string[];
  reset(): void;
  /** When set and a statement's SQL matches, the statement never settles (before it runs). One-shot. */
  hangOn: RegExp | null;
  /** When set and a statement's SQL matches, it throws (before it runs). One-shot. */
  throwOn: { re: RegExp; error: () => unknown } | null;
}

export function sqlLog(inner: Db = db): SqlLog {
  const log: SqlLog = {
    db: undefined as unknown as Db,
    sql: [],
    writes: () => log.sql.filter((s) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(s)),
    reset: () => void (log.sql = []),
    hangOn: null,
    throwOn: null,
  };
  const raw = new WeakMap<object, D1PreparedStatement>();
  const sqlOf = new WeakMap<object, string>();
  const gate = (sql: string): "hang" | "throw" | null => {
    if (log.hangOn !== null && log.hangOn.test(sql)) {
      log.hangOn = null;
      return "hang";
    }
    if (log.throwOn !== null && log.throwOn.re.test(sql)) return "throw";
    return null;
  };
  const exec = <T>(sql: string, run: () => Promise<T>): Promise<T> => {
    const g = gate(sql);
    if (g === "hang") return new Promise<T>(() => undefined);
    if (g === "throw") {
      const t = log.throwOn as { error: () => unknown };
      log.throwOn = null;
      return Promise.reject(t.error());
    }
    log.sql.push(sql);
    return run();
  };
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const o = {
      bind: (...a: unknown[]) => wrap(s.bind(...a), sql),
      first: (c?: string) => exec(sql, () => (c === undefined ? s.first() : s.first(c))),
      run: () => exec(sql, () => s.run()),
      all: () => exec(sql, () => s.all()),
      raw: (x?: unknown) => exec(sql, () => s.raw(x as never)),
    };
    raw.set(o, s);
    sqlOf.set(o, sql);
    return o as unknown as D1PreparedStatement;
  };
  (log as { db: Db }).db = {
    prepare: (sql: string) => wrap(inner.prepare(sql), sql),
    batch: (st: D1PreparedStatement[]) => {
      const sqls = st.map((x) => sqlOf.get(x) ?? "?");
      if (sqls.some((q) => log.hangOn !== null && log.hangOn.test(q))) {
        log.hangOn = null;
        return new Promise(() => undefined);
      }
      log.sql.push(...sqls);
      return inner.batch(st.map((x) => raw.get(x) ?? x));
    },
    exec: (q: string) => exec(q, () => inner.exec(q)),
    dump: () => inner.dump(),
  } as unknown as Db;
  return log;
}

export function consumerDeps(w: QWorld, provider: SearchProvider, config: unknown, target: Db, over: Partial<SearchConsumerDeps> = {}): SearchConsumerDeps {
  return {
    db: target,
    clock: w.clock,
    logger: { log: (event, fields) => void w.logs.push({ event, fields: { ...fields } }) },
    alerts: { alert: (a) => void w.alerts.push(a) },
    signal: new AbortController().signal,
    provider,
    config,
    ledgerCtx: w.ctx,
    ...over,
  };
}

/** Races a delivery against a short real timer: "crashed" when it never settles (hang injected = Worker killed). */
export async function crashes<T>(p: Promise<T>, ms = 100): Promise<T | "crashed"> {
  return Promise.race([p, new Promise<"crashed">((r) => setTimeout(() => r("crashed"), ms))]);
}

// ---------------------------------------------------------------- Bright Data over a scripted HttpClient

export const SECRET = "BD-SECRET-queue-test-90b1c2";
export interface Reply { status: number; body: string }

export interface BdScenario {
  readonly provider: SearchProvider;
  readonly requests: HttpRequest[];
  readonly providerSnapshotId: string;
  /** "running" polls before "ready" */
  running: number;
  /** status of the snapshot download (200 = body) */
  downloadStatus: number;
  body: unknown;
  /** when set, the next POST never settles and is NOT recorded (crash before the request leaves) */
  hangBeforePost: boolean;
}

export function bdScenario(w: QWorld, body: unknown): BdScenario {
  const providerSnapshotId = `s_q_${rnd(10)}`;
  let polls = 0;
  const sc: BdScenario = {
    provider: undefined as unknown as SearchProvider,
    requests: [],
    providerSnapshotId,
    running: 0,
    downloadStatus: 200,
    body,
    hangBeforePost: false,
  };
  const client: HttpClient = {
    async request(req): Promise<ProviderResult<HttpResponse>> {
      if (req.method === "POST" && sc.hangBeforePost) {
        sc.hangBeforePost = false;
        return new Promise(() => undefined);
      }
      sc.requests.push(req);
      const reply = handle(req);
      return { ok: true, value: { status: reply.status, body: reply.body, retryAfterMs: null } };
    },
  };
  const handle = (r: HttpRequest): Reply => {
    if (r.method === "POST" && r.url.includes("/trigger")) return { status: 200, body: JSON.stringify({ snapshot_id: providerSnapshotId }) };
    if (r.url.includes(`/progress/${providerSnapshotId}`)) {
      polls++;
      return { status: 200, body: JSON.stringify({ status: polls <= sc.running ? "running" : "ready" }) };
    }
    if (r.url.includes(`/snapshot/${providerSnapshotId}`)) return sc.downloadStatus === 200 ? { status: 200, body: JSON.stringify(sc.body) } : { status: sc.downloadStatus, body: "" };
    return { status: 404, body: "" };
  };
  (sc as { provider: SearchProvider }).provider = createBrightDataProvider({ http: client, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
  return sc;
}

/** A spy FetchLike (for selectHttpClient) answering like Bright Data for one snapshot id. */
export interface SpyFetch {
  readonly fetch: FetchLike;
  readonly calls: { url: string; method: string }[];
}
export function spyFetch(providerSnapshotId: string, body: unknown): SpyFetch {
  const calls: SpyFetch["calls"] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method });
    const ok = url.includes(`/snapshot/${providerSnapshotId}`);
    const text = ok ? JSON.stringify(body) : "";
    return { status: ok ? 200 : 404, headers: { get: () => null }, text: async () => text };
  };
  return { fetch, calls };
}

export async function jobOf(jobId: string): Promise<{ status: string; stage: string; attempts: number; last_error_code: string | null; last_error_message: string | null; snapshot_id: string | null; trigger_attempts: number } | null> {
  return db.prepare("SELECT status, stage, attempts, last_error_code, last_error_message, snapshot_id, trigger_attempts FROM jobs WHERE job_id = ?1").bind(jobId).first();
}
export async function snapOf(id: string): Promise<{ status: string; provider_ref: string | null; delivered_units: number; records_ingested: number; provider_expires_at: number | null } | null> {
  return db.prepare("SELECT status, provider_ref, delivered_units, records_ingested, provider_expires_at FROM fetch_snapshots WHERE snapshot_id = ?1").bind(id).first();
}
export async function searchOf(id: string): Promise<{ status: string; failure_code: string | null } | null> {
  return db.prepare("SELECT status, failure_code FROM searches WHERE search_id = ?1").bind(id).first();
}
