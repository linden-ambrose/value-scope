import { env } from "cloudflare:workers";
import type { EpochMs } from "@valuescope/contracts";
import type { Clock, Db } from "../../../src/db/core";
import { ensurePeriod, shadowPass, type LedgerCtx } from "../../../src/db/ledger";
import type { SearchProviderId } from "../../../src/internal/enums";

export const db: Db = env.DB;
export const MIN = 60_000;
export const H = 3_600_000;

export function at(iso: string): number {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`bad iso ${iso}`);
  return t;
}

export class SimClock implements Clock {
  private t: number;
  constructor(start: number) {
    this.t = start;
  }
  now(): EpochMs {
    return this.t as EpochMs;
  }
  set(t: number): void {
    this.t = t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export function makeCtx(provider: SearchProviderId, clock: Clock, target: Db = db): LedgerCtx {
  void provider;
  return { db: target, clock };
}

let n = 0;
export function uid(prefix: string): string {
  n += 1;
  return `${prefix}-${n}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Removes every row a ledger test wrote for `provider` (tests use providers no other test file touches). */
export async function cleanup(provider: SearchProviderId): Promise<void> {
  await db.prepare("DELETE FROM budget_ledger WHERE provider = ?1").bind(provider).run();
  await db.prepare("DELETE FROM fetch_snapshots WHERE provider = ?1").bind(provider).run();
  await db.prepare("DELETE FROM jobs WHERE job_id LIKE 'ledt-%'").run();
  await db.prepare("DELETE FROM budget_periods WHERE provider = ?1").bind(provider).run();
  await db.prepare("UPDATE runtime_flags SET value = 0, reason = NULL WHERE flag = 'external_trip'").run();
  await db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run();
}

export async function restoreFlags(): Promise<void> {
  await db.prepare("UPDATE runtime_flags SET value = 0, reason = NULL WHERE flag IN ('external_trip','scraping_enabled')").run();
}

let searchId: string | null = null;
export async function theSearch(): Promise<string> {
  if (searchId !== null) {
    const r = await db.prepare("SELECT 1 AS x FROM searches WHERE search_id = ?1").bind(searchId).first();
    if (r !== null) return searchId;
  }
  searchId = uid("ledt-search");
  await db
    .prepare(
      `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status,
                             listing_stage, nutrition_stage, requested_at, updated_at)
       VALUES (?1, ?2, 'US', 'protein bars', 'Protein Bars', 1, 'queued', 'pending', 'pending', 1, 1)`,
    )
    .bind(searchId, uid("ledt-key"))
    .run();
  return searchId;
}

export interface SnapOpts {
  readonly id?: string;
  readonly provider: SearchProviderId;
  readonly status?: "requested" | "triggered" | "ready" | "ingested" | "failed" | "canceled";
  readonly requestedAt?: number;
  readonly triggeredAt?: number | null;
  readonly readyAt?: number | null;
  readonly delivered?: number;
  readonly jobId?: string;
}

export async function mkSnapshot(o: SnapOpts): Promise<string> {
  const id = o.id ?? uid("ledt-snap");
  const status = o.status ?? "requested";
  const needsRef = !(status === "requested" || status === "failed" || status === "canceled");
  await db
    .prepare(
      `INSERT INTO fetch_snapshots (snapshot_id, search_id, job_id, provider, provider_ref, status, pages_requested, requested_at,
                                    triggered_at, ready_at, delivered_units)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?10)`,
    )
    .bind(
      id,
      await theSearch(),
      o.jobId ?? uid("ledt-job"),
      o.provider,
      needsRef || status === "failed" ? uid("ref") : null,
      status,
      o.requestedAt ?? 1,
      o.triggeredAt ?? null,
      o.readyAt ?? null,
      o.delivered ?? 0,
    )
    .run();
  return id;
}

export async function setSnapshot(id: string, patch: Record<string, string | number | null>): Promise<void> {
  const cols = Object.keys(patch);
  const sql = `UPDATE fetch_snapshots SET ${cols.map((c, i) => `${c} = ?${i + 2}`).join(", ")} WHERE snapshot_id = ?1`;
  await db.prepare(sql).bind(id, ...cols.map((c) => patch[c] ?? null)).run();
}

export async function mkJob(jobId: string, status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "canceled", at: number): Promise<void> {
  const terminal = status === "succeeded" || status === "failed" || status === "canceled";
  await db
    .prepare(
      `INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, deadline_at, wake_at, created_at, updated_at, finished_at)
       VALUES (?1, 'search_fetch', ?2, ?3, ?4, 'poll', ?5, ?6, ?7, ?7, ?8)`,
    )
    .bind(jobId, await theSearch(), uid("ledt-idem"), status, at + H, terminal ? null : at, at, terminal ? at : null)
    .run();
}

export interface EntryRow {
  entry_id: string;
  period_key: string;
  kind: string;
  state: string;
  units_estimated: number;
  units_reserved: number;
  units_consumed: number;
  units_uncertain: number;
  units_adjust: number;
  reason: string | null;
  updated_at: number;
}

export async function entry(provider: SearchProviderId, periodKey: string, entryId: string): Promise<EntryRow | null> {
  return db
    .prepare(
      `SELECT entry_id, period_key, kind, state, units_estimated, units_reserved, units_consumed, units_uncertain, units_adjust, reason, updated_at
       FROM budget_ledger WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3`,
    )
    .bind(provider, periodKey, entryId)
    .first<EntryRow>();
}

export async function ledgerCount(provider: SearchProviderId, periodKey?: string): Promise<number> {
  const r =
    periodKey === undefined
      ? await db.prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE provider = ?1").bind(provider).first<{ n: number }>()
      : await db.prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE provider = ?1 AND period_key = ?2").bind(provider, periodKey).first<{ n: number }>();
  return r?.n ?? -1;
}

export async function usedOf(provider: SearchProviderId, periodKey: string): Promise<number> {
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(units_reserved + units_consumed + units_uncertain + units_adjust), 0) AS u
       FROM budget_ledger WHERE provider = ?1 AND period_key = ?2`,
    )
    .bind(provider, periodKey)
    .first<{ u: number }>();
  return r?.u ?? -1;
}

export async function periodRowOf(provider: SearchProviderId, periodKey: string): Promise<{ tripped: number; shadows_done: number; ceiling: number; safety_margin_pct: number } | null> {
  return db
    .prepare("SELECT tripped, shadows_done, ceiling, safety_margin_pct FROM budget_periods WHERE provider = ?1 AND period_key = ?2")
    .bind(provider, periodKey)
    .first();
}

/** Opens the current period and runs the (empty) first shadow pass so L3 admits. */
export async function openReady(ctx: LedgerCtx, provider: SearchProviderId): Promise<string> {
  const s = await ensurePeriod(ctx, provider);
  await shadowPass(ctx, provider, s.period.periodKey);
  return s.period.periodKey;
}

/** Test-only D1 wrapper: the `failAt`-th statement execution (1-based) throws, before or after it ran. */
export class FailingDb {
  count = 0;
  constructor(
    private readonly inner: Db,
    private readonly failAt: number,
    private readonly mode: "before" | "after",
  ) {}
  prepare(sql: string): unknown {
    const st = this.inner.prepare(sql);
    const self = this;
    const wrap = (stmt: D1PreparedStatement): unknown => ({
      bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
      run: () => self.tick(() => stmt.run()),
      all: () => self.tick(() => stmt.all()),
      first: (c?: string) => self.tick(() => (c === undefined ? stmt.first() : stmt.first(c))),
    });
    return wrap(st);
  }
  private async tick<T>(fn: () => Promise<T>): Promise<T> {
    this.count += 1;
    const mine = this.count;
    if (mine === this.failAt && this.mode === "before") throw new Error("injected D1 failure (before)");
    const out = await fn();
    if (mine === this.failAt && this.mode === "after") throw new Error("injected D1 failure (after)");
    return out;
  }
  asDb(): Db {
    return this as unknown as Db;
  }
}
