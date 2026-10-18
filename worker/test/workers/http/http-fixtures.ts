// Shared fixtures for the M6 HTTP tests: HttpAppDeps over the local D1 with fakes only (no provider, no network).
import { env } from "cloudflare:workers";
import type { EpochMs } from "@valuescope/contracts";
import type { QueueProducer } from "../../../src/app/types";
import type { Db } from "../../../src/db/core";
import { ensurePeriod, shadowPass } from "../../../src/db/ledger";
import { createReadRepo } from "../../../src/db/read";
import { DEFAULT_BUDGET_CONFIG } from "../../../src/domain/budget";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { readProviderConfig } from "../../../src/providers/config";
import { newSortableId, type HttpAppDeps, type QueryStats } from "../../../src/http/app-deps";
import { createPublicMapper } from "../../../src/http/map";
import { handleRequest } from "../../../src/http/index";
import type { SearchAdvanceMessage } from "../../../src/internal/queue";
import { countingDb } from "../../../src/stages/statements";

export const rawDb: Db = env.DB;
export const DAY = 86_400_000;
export const T0 = Date.parse("2033-04-10T12:30:00.000Z");
export const BASE = "http://vs.test";
export const LEAK_RE = /brightdata|bright_data|snapshot|provider_ref|ledger|entry_id|CANARY|payload_json|nutrition_id|matcher_version/i;

export class Clock {
  t = T0;
  now(): EpochMs {
    return this.t as EpochMs;
  }
}

export class FakeProducer implements QueueProducer<SearchAdvanceMessage> {
  sent: SearchAdvanceMessage[] = [];
  failures = 0;
  async send(body: SearchAdvanceMessage): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("queue down");
    }
    this.sent.push(body);
  }
}

export interface Harness {
  deps: HttpAppDeps;
  clock: Clock;
  producer: FakeProducer;
  stats: Map<string, QueryStats>;
  logs: string[];
  /** Statements executed by the last `call`. */
  lastCount: number;
  call(path: string, init?: RequestInit & { ip?: string }): Promise<Response>;
  post(body: unknown, ip?: string, extra?: Record<string, string>): Promise<Response>;
}

export function harness(over: Partial<HttpAppDeps> = {}, dbOverride?: Db): Harness {
  const clock = new Clock();
  const producer = new FakeProducer();
  const stats = new Map<string, QueryStats>();
  const logs: string[] = [];
  let n = 0;
  const h: Harness = {
    deps: undefined as unknown as HttpAppDeps,
    clock, producer, stats, logs, lastCount: 0,
    async call(path, init = {}) {
      const c = countingDb(dbOverride ?? rawDb);
      const deps: HttpAppDeps = { ...h.deps, db: c.db, readRepo: createReadRepo(c.db, h.deps.providerId, clock), ledgerCtx: { db: c.db, clock }, ...over };
      const headers = new Headers(init.headers);
      if (init.ip !== undefined) headers.set("CF-Connecting-IP", init.ip);
      const { ip: _ip, ...rest } = init;
      const res = await handleRequest(new Request(`${BASE}${path}`, { ...rest, headers }), deps);
      h.lastCount = c.count();
      return res;
    },
    post(body, ip = "203.0.113.7", extra = {}) {
      return h.call("/api/searches", {
        method: "POST", ip, headers: { "Content-Type": "application/json", ...extra }, body: typeof body === "string" ? body : JSON.stringify(body),
      });
    },
  };
  h.deps = {
    db: rawDb,
    clock,
    ids: {
      requestId: () => `req-${++n}`,
      searchId: () => newSortableId("srch_", clock.t),
      jobId: () => newSortableId("job_", clock.t),
      messageId: () => `msg-${n}`,
      traceId: () => `trace-${n}`,
    },
    searchProducer: producer,
    ledgerCtx: { db: rawDb, clock },
    providerId: "fake",
    scrapingConfigEnabled: true,
    freshness: DEFAULT_FRESHNESS_POLICY,
    budget: DEFAULT_BUDGET_CONFIG,
    readRepo: createReadRepo(rawDb, "fake", clock),
    mapper: createPublicMapper(),
    version: "test",
    adminToken: null,
    ipHashSalt: "test-client-secret",
    logger: { log: (e) => void logs.push(e) },
    alerts: { alert: () => undefined },
    dailyClientLimit: 10,
    jobDeadlineMs: 30 * 60_000,
    queryStats: async (k) => stats.get(k) ?? null,
    // production-shaped closed gate: SCRAPING_ENABLED is not "true" and the live transport is unwired
    providerConfig: readProviderConfig({ SCRAPING_ENABLED: "false" }),
    liveTransportWired: false,
    lateIngestDeps: () => {
      throw new Error("lateIngestDeps must not be reached in this test");
    },
    ...over,
  };
  return h;
}

export async function resetDb(): Promise<void> {
  for (const t of ["label_evidence", "search_results", "page_fetch_state", "jobs", "searches", "recent_queries", "rate_limit_counters", "price_observations", "nutrition_matches", "nutrition_records", "products"]) {
    await rawDb.prepare(`DELETE FROM ${t}`).run();
  }
  await rawDb.prepare("DELETE FROM budget_ledger WHERE provider = 'fake'").run();
  await rawDb.prepare("DELETE FROM budget_periods WHERE provider = 'fake'").run();
  await setFlags(true, false);
}

export async function setFlags(scraping: boolean, externalTrip: boolean): Promise<void> {
  await rawDb.prepare("UPDATE runtime_flags SET value = ?1 WHERE flag = 'scraping_enabled'").bind(scraping ? 1 : 0).run();
  await rawDb.prepare("UPDATE runtime_flags SET value = ?1 WHERE flag = 'external_trip'").bind(externalTrip ? 1 : 0).run();
}

/** Opens the current period for provider 'fake' at `at` and runs the shadow pass so capacity admits. */
export async function openPeriod(at: number = T0): Promise<void> {
  const clock = { now: () => at as EpochMs };
  const s = await ensurePeriod({ db: rawDb, clock }, "fake");
  await shadowPass({ db: rawDb, clock }, "fake", s.period.periodKey);
}

let seq = 0;
export function sid(): string {
  seq += 1;
  return `srch_${String(seq).padStart(6, "0")}aaaaaaaaaaaaaa`;
}

export function payload(asOf: number, canary = false): string {
  const item = (i: number) => ({
    productId: `asin:US:B0ABC1234${i}`,
    product: {
      productId: `asin:US:B0ABC1234${i}`, marketplace: "US", asin: `B0ABC1234${i}`, identityConfidence: "high", title: `Bar ${i}`, brand: "Acme",
      imageUrl: null, productUrl: null, page: 1, position: i + 1, ...(canary ? { provider_ref: "CANARY_ref", snapshotId: "snap_CANARY" } : {}),
    },
    price: { amountMinor: 1000 + i, currency: "USD", listPriceMinor: null, availability: "in_stock", state: "verified", observedAt: asOf, ...(canary ? { brightdata: "CANARY" } : {}) },
    nutrition: null,
    outcome: {
      rankStatus: "ranked",
      metrics: { totalProteinG: 200 + i, proteinPerDollar: 10 + i, costPerGramProteinMinor: 5, productGramsPerDollar: null, ...(canary ? { ledger: "CANARY" } : {}) },
      computation: {
        formula: "per_serving_x_servings", proteinGPerBasis: 20, netQuantityG: null, netQuantityMl: null, servingsTotal: 10, packCount: 1,
        packCountState: "verified", quantityState: "verified", notes: [], ...(canary ? { entry_id: "CANARY" } : {}),
      },
    },
    pageAttributionUnknown: false,
    ...(canary ? { raw: { provider_ref: "CANARY", snapshot_id: "CANARY" } } : {}),
  });
  return JSON.stringify({
    rankingVersion: "r1", computedAt: asOf, asOf, items: [0, 1, 2].map(item),
    ...(canary ? { providerRef: "CANARY", snapshot_id: "CANARY_snap", ledgerEntry: "CANARY" } : {}),
  });
}

export interface SeedOpts {
  readonly query?: string;
  readonly pages?: 1 | 2 | 3;
  readonly status?: "complete" | "partial" | "queued" | "fetching" | "enriching" | "failed";
  readonly asOf?: number | null;
  readonly productsTotal?: number;
  readonly version?: number;
  readonly previous?: string | null;
  readonly blob?: boolean;
  readonly canary?: boolean;
  readonly failureCode?: string | null;
  readonly capacityReason?: string | null;
  readonly id?: string;
  readonly completedQuery?: boolean;
}

/** Inserts one search (+ blob, page 1 state, recent_queries row) and returns its id. */
export async function seedSearch(o: SeedOpts = {}): Promise<string> {
  const id = o.id ?? sid();
  const query = o.query ?? "protein bars";
  const pages = o.pages ?? 1;
  const status = o.status ?? "complete";
  const asOf = o.asOf === undefined ? T0 - DAY : o.asOf;
  const terminal = status === "complete" || status === "partial";
  const failed = status === "failed";
  await rawDb
    .prepare(
      `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status, failure_code, capacity_reason,
         listing_stage, nutrition_stage, products_total, nutrition_resolved, page_coverage, ranking_version, previous_search_id, version, as_of,
         requested_at, completed_at, updated_at)
       VALUES (?1, ?2, 'US', ?3, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?16)`,
    )
    .bind(
      id, `US|${query}|${pages}`, query, pages, status, failed ? (o.failureCode ?? "upstream_failed") : null, o.capacityReason ?? null,
      failed ? "failed" : asOf !== null ? "done" : "pending", terminal ? "done" : "pending", o.productsTotal ?? (asOf !== null ? 3 : 0),
      asOf !== null ? "full" : null, asOf !== null && o.blob !== false ? "r1" : null, o.previous ?? null, o.version ?? 3, asOf,
      asOf ?? T0 - 60_000, terminal ? (asOf ?? T0) : null,
    )
    .run();
  if (asOf !== null && o.blob !== false) {
    await rawDb
      .prepare(`INSERT INTO search_results (search_id, ranking_version, input_version, computed_at, ranked_count, unverified_count, unrankable_count, payload_json)
                VALUES (?1, 'r1', 1, ?2, 3, 0, 0, ?3)`)
      .bind(id, asOf, payload(asOf, o.canary === true))
      .run();
    await rawDb
      .prepare(`INSERT INTO page_fetch_state (search_id, page, state, record_count, evidence_kind, fetched_at, expires_at)
                VALUES (?1, 1, 'fetched_with_results', 3, 'single_page_request', ?2, ?3)`)
      .bind(id, asOf, asOf + 7 * DAY)
      .run();
  }
  await rawDb
    .prepare(`INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, last_completed_at, request_count)
              VALUES (?1, 'US', ?2, ?3, ?4, 1) ON CONFLICT (query_key) DO NOTHING`)
    .bind(`US|${query}`, query, T0 - 2 * DAY, terminal || o.completedQuery === true ? T0 - 2 * DAY : null)
    .run();
  return id;
}

export async function seedJob(searchId: string, over: Record<string, string | number | null> = {}): Promise<string> {
  const jobId = `job_${searchId.slice(5)}`;
  const done = over["status"] === "failed" || over["status"] === "succeeded" || over["status"] === "canceled";
  const row: Record<string, string | number | null> = {
    ...(done ? { finished_at: T0 - 500 } : {}),
    job_id: jobId, type: "search_fetch", search_id: searchId, idempotency_key: `search_fetch:${searchId}`, status: "queued", stage: "trigger",
    attempts: 0, max_attempts: 60, wake_at: T0, deadline_at: T0 + 30 * 60_000, created_at: T0, updated_at: T0, ...over,
  };
  const cols = Object.keys(row);
  await rawDb.prepare(`INSERT INTO jobs (${cols.join(", ")}) VALUES (${cols.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...cols.map((c) => row[c] ?? null)).run();
  return jobId;
}

export async function rows<T = Record<string, unknown>>(sql: string, ...binds: (string | number)[]): Promise<T[]> {
  return (await rawDb.prepare(sql).bind(...binds).all<T>()).results;
}

/** Scans the full response (status line headers + body) for provider/ledger/canary tokens. */
export async function leakScan(res: Response): Promise<string> {
  const text = res.status === 304 ? "" : await res.clone().text();
  let h = "";
  res.headers.forEach((v, k) => (h += `${k}:${v}\n`));
  return LEAK_RE.test(text + h) ? `${h}\n${text}` : "";
}

/** D1 wrapper that adds malicious extra columns to every returned row (an allowlist mapper must drop them). */
export function poisonedDb(inner: Db): Db {
  const extra = { provider_ref: "CANARY_ref", snapshot_id: "snap_CANARY", entry_id: "CANARY_entry", brightdata_key: "CANARY_key", ledger_note: "CANARY" };
  const poison = (r: unknown): unknown => (r !== null && typeof r === "object" && !Array.isArray(r) ? { ...(r as object), ...extra } : r);
  const raw = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const w = {
      bind: (...a: unknown[]) => wrap(s.bind(...a)),
      first: async (col?: string) => (col === undefined ? poison(await s.first()) : s.first(col)),
      all: async () => {
        const r = await s.all();
        return { ...r, results: r.results.map(poison) };
      },
      run: () => s.run(),
      raw: (o?: { columnNames?: boolean }) => s.raw(o as never),
    };
    raw.set(w, s);
    return w as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrap(inner.prepare(sql)),
    batch: async (stmts: D1PreparedStatement[]) => {
      const res = await inner.batch(stmts.map((s) => raw.get(s) ?? s));
      return res.map((r) => ({ ...r, results: (r.results ?? []).map(poison) }));
    },
    exec: (q: string) => inner.exec(q),
    dump: () => inner.dump(),
  } as unknown as Db;
}
