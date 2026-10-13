// M6 read repository (http/contracts.ts ReadRepo): plain bounded D1 reads for the public/admin HTTP layer. No writes, no provider
// calls, no snapshot/provider/ledger-entry fields in any result. Ledger SQL is reused from ./ledger (never duplicated).
import { MARKETPLACES, NUTRITION_LOOKUP_STATUSES, SEARCH_STATUSES, type EpochMs, type Marketplace, type SearchStatus } from "@valuescope/contracts";
import type { AdminCounters, CapacityState, PublicJobFacts, ReadRepo, RecentQueryRow } from "../http/contracts";
import { periodKey as periodKeyOf } from "../domain/budget";
import { JOB_STATUSES, type SearchProviderId } from "../internal/enums";
import { DbError, type Clock, type Db } from "./core";
import { l2Summary, readFlags } from "./ledger";

/** Hard cap of the public recent-queries list. */
export const RECENT_QUERIES_MAX = 20;

async function guard<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DbError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new DbError("unavailable", `${op}: ${msg}`.slice(0, 300));
  }
}

function corrupt(op: string, what: string): DbError {
  return new DbError("corrupt_state", `${op}: ${what}`);
}
function rInt(op: string, r: Record<string, unknown>, k: string): number {
  const v = r[k];
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  throw corrupt(op, `column ${k} is not a non-negative integer`);
}
function rNullInt(op: string, r: Record<string, unknown>, k: string): number | null {
  return r[k] === null || r[k] === undefined ? null : rInt(op, r, k);
}
function rStr(op: string, r: Record<string, unknown>, k: string): string {
  const v = r[k];
  if (typeof v === "string" && v.length > 0) return v;
  throw corrupt(op, `column ${k} is not a non-empty string`);
}
function rEnum<T extends string>(op: string, r: Record<string, unknown>, k: string, values: readonly T[]): T {
  const v = r[k];
  if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
  throw corrupt(op, `column ${k} holds an unknown value`);
}
function rows(op: string, r: D1Result<Record<string, unknown>>): Record<string, unknown>[] {
  if (r.success !== true) throw corrupt(op, "statement reported failure");
  return r.results;
}
function epoch(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new DbError("invalid_input", `${name} must be a positive integer epoch`);
  return v;
}

export const READ_JOB_SQL =
  "SELECT status, attempts, max_attempts, last_error_code, last_error_at, next_attempt_at, deadline_at FROM jobs WHERE idempotency_key = 'search_fetch:' || ?1";

export const RECENT_QUERIES_SQL =
  `SELECT query_display, marketplace, last_requested_at, request_count FROM recent_queries INDEXED BY idx_recent_queries_last
   WHERE last_completed_at IS NOT NULL ORDER BY last_requested_at DESC, request_count DESC, query_key ASC LIMIT ?1`;

export const QUERY_STATS_SQL = "SELECT curated, requests_since_scrape FROM recent_queries WHERE query_key = ?1";

export interface QueryStatsReader {
  /** One PK read on recent_queries; a missing row is { curated: false, requestsSinceScrape: 0 }. */
  queryStats(queryKey: string): Promise<{ curated: boolean; requestsSinceScrape: number }>;
}

/** budget_ledger.state CHECK vocabulary (migrations/0001_init.sql). */
export const LEDGER_ENTRY_STATES = ["reserved", "reconciled", "released", "uncertain_held", "expired_unresolved"] as const;
export const LEDGER_OPERATION_SQL = "SELECT state, reason FROM budget_ledger WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3";
const LEDGER_PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface LedgerOperationReader {
  /**
   * One PK read of a ledger entry (admin opId idempotency: entries 'seed:<opId>' / 'adj:<opId>'); null when absent.
   * Strict: an unknown state or a non-text reason is corrupt_state. Returns only state + reason (no units, ids or snapshot).
   */
  readLedgerOperation(provider: string, periodKey: string, entryId: string): Promise<{ state: string; reason: string | null } | null>;
}

export function createReadRepo(db: Db, provider: SearchProviderId, _clock?: Clock): ReadRepo & QueryStatsReader & LedgerOperationReader {
  return {
    async readLedgerOperation(prov: string, periodKey: string, entryId: string): Promise<{ state: string; reason: string | null } | null> {
      if (typeof prov !== "string" || prov.length === 0 || prov.length > 64) throw new DbError("invalid_input", "provider is not valid");
      if (typeof periodKey !== "string" || !LEDGER_PERIOD_RE.test(periodKey)) throw new DbError("invalid_input", "periodKey is not valid");
      if (typeof entryId !== "string" || entryId.length === 0 || entryId.length > 200) throw new DbError("invalid_input", "entryId is not valid");
      const op = "readLedgerOperation";
      const r = await guard(op, () => db.prepare(LEDGER_OPERATION_SQL).bind(prov, periodKey, entryId).first<Record<string, unknown>>());
      if (r === null) return null;
      const reason = r["reason"];
      if (reason !== null && reason !== undefined && typeof reason !== "string") throw corrupt(op, "column reason is not text");
      return { state: rEnum(op, r, "state", LEDGER_ENTRY_STATES), reason: typeof reason === "string" ? reason : null };
    },

    async queryStats(queryKey: string): Promise<{ curated: boolean; requestsSinceScrape: number }> {
      if (typeof queryKey !== "string" || queryKey.length === 0 || queryKey.length > 200) throw new DbError("invalid_input", "queryKey is not valid");
      const op = "queryStats";
      const r = await guard(op, () => db.prepare(QUERY_STATS_SQL).bind(queryKey).first<Record<string, unknown>>());
      if (r === null) return { curated: false, requestsSinceScrape: 0 };
      const c = r["curated"];
      if (c !== 0 && c !== 1) throw corrupt(op, "column curated is not 0/1");
      return { curated: c === 1, requestsSinceScrape: rInt(op, r, "requests_since_scrape") };
    },

    async readPublicJob(searchId: string): Promise<PublicJobFacts | null> {
      if (typeof searchId !== "string" || searchId.length === 0 || searchId.length > 200) throw new DbError("invalid_input", "searchId is not a valid id");
      const op = "readPublicJob";
      const r = await guard(op, () => db.prepare(READ_JOB_SQL).bind(searchId).first<Record<string, unknown>>());
      if (r === null) return null;
      const code = r["last_error_code"];
      if (code !== null && code !== undefined && (typeof code !== "string" || code.length === 0)) throw corrupt(op, "last_error_code is not text");
      return {
        status: rEnum(op, r, "status", JOB_STATUSES),
        attempts: rInt(op, r, "attempts"),
        maxAttempts: rInt(op, r, "max_attempts"),
        lastErrorCode: typeof code === "string" ? code : null,
        lastErrorAt: rNullInt(op, r, "last_error_at") as EpochMs | null,
        nextAttemptAt: rNullInt(op, r, "next_attempt_at") as EpochMs | null,
        deadlineAt: rInt(op, r, "deadline_at") as EpochMs,
      };
    },

    async listRecentQueries(limit: number): Promise<RecentQueryRow[]> {
      if (typeof limit !== "number" || Number.isNaN(limit)) throw new DbError("invalid_input", "limit must be a number");
      const lim = Math.min(RECENT_QUERIES_MAX, Math.max(1, Math.floor(limit)));
      const op = "listRecentQueries";
      const res = await guard(op, async () => rows(op, await db.prepare(RECENT_QUERIES_SQL).bind(lim).all<Record<string, unknown>>()));
      return res.map((r) => ({
        query: rStr(op, r, "query_display"),
        marketplace: rEnum<Marketplace>(op, r, "marketplace", MARKETPLACES),
        lastRequestedAt: rInt(op, r, "last_requested_at") as EpochMs,
        requestCount: rInt(op, r, "request_count"),
      }));
    },

    async readCapacityState(nowMs: EpochMs): Promise<CapacityState | null> {
      const key = periodKeyOf(epoch("nowMs", nowMs));
      const s = await l2Summary(db, provider, key);
      if (s === null) return null;
      const flags = await readFlags(db);
      return {
        periodKey: s.period.periodKey,
        startsAt: s.period.startsAt,
        endsAt: s.period.endsAt,
        ceiling: s.period.ceiling,
        used: s.used,
        tripped: s.period.tripped,
        shadowsDone: s.period.shadowsDone,
        scrapingEnabled: flags.scrapingEnabled,
        externalTrip: flags.externalTrip,
      };
    },

    async readAdminCounters(nowMs: EpochMs): Promise<AdminCounters> {
      const now = epoch("nowMs", nowMs);
      const op = "readAdminCounters";
      const hourIdx = Math.floor(now / 3_600_000);
      const searchRows = await guard(op, async () => rows(op, await db.prepare("SELECT status, COUNT(*) AS n FROM searches GROUP BY status").all<Record<string, unknown>>()));
      const lookupRows = await guard(op, async () => rows(op, await db.prepare("SELECT status, COUNT(*) AS n FROM nutrition_lookups GROUP BY status").all<Record<string, unknown>>()));
      // The nutrition consumer keys its hourly window by the UTC hour index (floor(now / 1 h)); the documented yyyymmddhh form
      // is read as well and the larger count wins, so a key-format change can never under-report usage.
      const d = new Date(now);
      const p2 = (n: number): string => String(n).padStart(2, "0");
      const ymdh = `${String(d.getUTCFullYear()).padStart(4, "0")}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}`;
      const usdaRows = await guard(op, async () =>
        rows(op, await db.prepare("SELECT count FROM rate_limit_counters WHERE counter_key IN (?1, ?2)").bind(`usda_fdc:${hourIdx}`, `usda_fdc:${ymdh}`).all<Record<string, unknown>>()),
      );

      const searchesByStatus = Object.fromEntries(SEARCH_STATUSES.map((s) => [s, 0])) as Record<SearchStatus, number>;
      for (const r of searchRows) searchesByStatus[rEnum<SearchStatus>(op, r, "status", SEARCH_STATUSES)] += rInt(op, r, "n");
      const nutritionLookupsByStatus: Record<string, number> = Object.fromEntries(NUTRITION_LOOKUP_STATUSES.map((s) => [s, 0]));
      for (const r of lookupRows) {
        const st = rEnum(op, r, "status", NUTRITION_LOOKUP_STATUSES);
        nutritionLookupsByStatus[st] = (nutritionLookupsByStatus[st] ?? 0) + rInt(op, r, "n");
      }
      let usda = 0;
      for (const r of usdaRows) usda = Math.max(usda, rInt(op, r, "count"));
      return { searchesByStatus, nutritionLookupsByStatus, usdaCallsThisHour: usda };
    },
  };
}
