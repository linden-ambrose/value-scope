// Provider-budget ledger repository (M3). SQL L1-L14 of provider-budget.md section 5.3, named and bound.
// Rules: every statement is its own D1 call (rule B1: L3 never shares a db.batch with a statement it gates);
// every transition is guarded by WHERE state = ... so a replay changes zero rows; a thrown/failed D1 call is NEVER
// read as "zero usage" (it surfaces as DbError, and `reserve` turns it into a typed refusal); no statement is built
// from string values (bound parameters only). Pure policy comes from domain/budget.ts and is called, not copied.
import type { CapacityReason, EpochMs } from "@valuescope/contracts";
import {
  DEFAULT_BUDGET_CONFIG,
  ceiling as computeCeiling,
  decideCapacity,
  evaluateAutoTrip,
  inGuardWindow,
  isCloseOutDue,
  periodBounds,
  shadowExpiryCutoff,
  shadowWindowStart,
  usedFraction as computeUsedFraction,
  validateBudgetConfig,
  type AutoTripReason,
  type BudgetPolicyConfig,
} from "../domain/budget";
import { QUERY_CLASSES, SEARCH_PROVIDER_IDS, type QueryClass, type SearchProviderId } from "../internal/enums";
import {
  classifyDelivery,
  decodeDeliveryClass,
  DELIVERY_CLASS_PREFIX,
  encodeDeliveryClass,
  evaluateDriftTrip,
  type DeliveryEvidence,
  type DriftTripReason,
  type DriftTripResult,
} from "../domain/drift";
import { DbError, type Clock, type Db, type ReconciledSample } from "./core";
import { readDeliveryEvidence, type DeliveryEvidenceRow } from "./ingest";

// ---------------------------------------------------------------- constants and types

/** L11: at most this many orphan releases (L5) per sweeper run; the remainder waits for the next tick. */
export const MAX_ORPHAN_RELEASES_PER_RUN = 5;
/** L11 age threshold: a reservation without a snapshot row older than this is an orphan (outcome row 2). */
export const ORPHAN_AGE_MS = 10 * 60_000;
/** readRecentReconciled hard bound (drift needs 5; never more than 20 rows). */
export const MAX_RECONCILED_SAMPLES = 20;
/** Rows read for drift evidence (legit empties are skipped and back-filled from older rows); the hard bound of 20. */
export const DRIFT_LOOKBACK = MAX_RECONCILED_SAMPLES;
/** The hourly sweeper opens the next period row at most this long before the boundary (section 11). */
export const EARLY_OPEN_WINDOW_MS = 48 * 3_600_000;

export interface LedgerCtx {
  readonly db: Db;
  readonly clock: Clock;
  /** Defaults to DEFAULT_BUDGET_CONFIG; validated (validateBudgetConfig) before it is used to open a period. */
  readonly config?: BudgetPolicyConfig;
}

export interface BudgetPeriod {
  readonly provider: SearchProviderId;
  readonly periodKey: string;
  readonly periodKind: "month" | "day";
  readonly unit: "delivered_record" | "request";
  readonly allowance: number;
  readonly safetyMarginPct: number;
  readonly ceiling: number;
  readonly tripped: boolean;
  readonly tripReason: string | null;
  readonly shadowsDone: boolean;
  readonly startsAt: EpochMs;
  readonly endsAt: EpochMs;
}

export interface BudgetSummary {
  readonly period: BudgetPeriod;
  readonly reserved: number;
  readonly consumed: number;
  readonly uncertain: number;
  readonly adjust: number;
  readonly used: number;
  readonly remainingToCeiling: number;
  /** used / ceiling; null when the ceiling is 0 (domain usedFraction). */
  readonly usedFraction: number | null;
}

export interface ReserveRequest {
  readonly provider: SearchProviderId;
  readonly snapshotId: string;
  readonly searchId: string;
  readonly units: number;
  readonly queryClass: QueryClass;
  /** The SCRAPING_ENABLED configuration switch (the runtime flags and trips are read from D1 here). */
  readonly configEnabled: boolean;
}

export type ReserveResult =
  | { readonly ok: true; readonly entryId: string; readonly periodKey: string; readonly replayed: boolean }
  | {
      readonly ok: false;
      readonly reason: CapacityReason;
      readonly resetsAt: EpochMs;
      /** Set when the refusal is a fail-closed reaction to a D1 error or invalid input (never a capacity verdict). */
      readonly error?: DbError;
    };

export interface ReconcileResult {
  readonly changed: boolean;
  readonly estimated: number;
  readonly consumed: number;
  /** consumed - estimated (positive = under-estimate). 0 when unchanged. */
  readonly drift: number;
}

export interface OrphanCandidate {
  readonly entryId: string;
  readonly state: string;
  readonly snapshotStatus: string | null;
  readonly providerRef: string | null;
}

// ---------------------------------------------------------------- guards and D1 plumbing

const REASON_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
/** Trip reasons may be a comma-joined list of closed-vocabulary reasons (several rules can fire at once). */
const TRIP_REASON_RE = /^[A-Za-z0-9_.:,-]{1,200}$/;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function bad(msg: string): never {
  throw new DbError("invalid_input", msg);
}
function checkNonNeg(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) bad(`${name} must be a non-negative integer`);
  return v;
}
function checkPos(name: string, v: unknown): number {
  const n = checkNonNeg(name, v);
  if (n === 0) bad(`${name} must be a positive integer`);
  return n;
}
/** A leading 'dc:' (any case) is reserved for delivery classes written by the classifier; other writers get 'x:'. */
function neutralizeDc(t: string): string {
  return t.slice(0, DELIVERY_CLASS_PREFIX.length).toLowerCase() === DELIVERY_CLASS_PREFIX ? `x:${t.slice(DELIVERY_CLASS_PREFIX.length)}` : t;
}

/**
 * Auxiliary free-text fields (trip, hold and release reasons) must NEVER block a safety action: unusable input is
 * sanitised (disallowed characters become '_', truncated) or replaced by the fixed token 'invalid_reason'. A leading
 * 'dc:' is rewritten to 'x:' so such a reason can never decode as a delivery class.
 */
export function sanitizeReason(v: unknown, max = 200): string {
  if (typeof v !== "string") return "invalid_reason";
  const t = neutralizeDc(v.replace(/[^A-Za-z0-9_.:,-]/g, "_")).slice(0, max);
  return t.length === 0 ? "invalid_reason" : t;
}

/** Writers of a delivery class accept ONLY an encoded `dc:<DeliveryClass>` token (never a free-form reason). */
function checkClassToken(v: unknown): string {
  if (typeof v !== "string" || decodeDeliveryClass(v) === null) bad("reason must be an encoded delivery class (dc:<class>)");
  return v;
}

function checkText(name: string, v: unknown, re: RegExp = REASON_RE): string {
  if (typeof v !== "string" || !re.test(v)) bad(`${name} is not a valid token`);
  return v;
}
function checkId(name: string, v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > 200 || /[\u0000-\u001f]/.test(v)) bad(`${name} is not a valid id`);
  return v;
}
function checkProvider(v: unknown): SearchProviderId {
  if (typeof v !== "string" || !(SEARCH_PROVIDER_IDS as readonly string[]).includes(v)) bad("unknown provider");
  return v as SearchProviderId;
}
function checkPeriodKey(v: unknown): string {
  if (typeof v !== "string" || !PERIOD_RE.test(v)) bad("periodKey must be YYYY-MM");
  return v;
}

/** Reads the injected clock once per operation; an unusable instant fails closed. */
function nowOf(clock: Clock): EpochMs {
  const n: unknown = clock.now();
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) bad("clock returned an unusable instant");
  try {
    periodBounds(n);
  } catch {
    bad("clock instant out of the supported range");
  }
  return n as EpochMs;
}

function configOf(ctx: LedgerCtx): BudgetPolicyConfig {
  const cfg = ctx.config ?? DEFAULT_BUDGET_CONFIG;
  const v = validateBudgetConfig(cfg);
  if (!v.ok) bad(`invalid budget configuration: ${v.errors.join("; ")}`);
  return cfg;
}

async function d1<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DbError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    const code = /constraint|CHECK|UNIQUE|FOREIGN KEY/i.test(msg) ? "constraint" : "unavailable";
    throw new DbError(code, `${op}: ${msg}`.slice(0, 300));
  }
}

/** One standalone statement; returns the number of rows changed. */
async function exec(db: Db, op: string, sql: string, binds: readonly (string | number | null)[]): Promise<number> {
  return d1(op, async () => {
    const r = await db.prepare(sql).bind(...binds).run();
    if (r.success !== true) throw new Error("statement reported failure");
    return r.meta.changes;
  });
}

/** One standalone statement; returns the result rows (SELECT or RETURNING). */
async function query<T>(db: Db, op: string, sql: string, binds: readonly (string | number | null)[]): Promise<T[]> {
  return d1(op, async () => {
    const r = await db.prepare(sql).bind(...binds).all<T>();
    if (r.success !== true) throw new Error("statement reported failure");
    return r.results;
  });
}

function int(row: Record<string, unknown>, k: string): number {
  const v = row[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new DbError("corrupt_state", `column ${k} is not an integer`);
  return v;
}

// ---------------------------------------------------------------- L1 / L2: period and summary

export interface OpenPeriodParams {
  readonly provider: SearchProviderId;
  readonly periodKey: string;
  readonly allowance: number;
  readonly safetyMarginPct: number;
  readonly ceiling: number;
  readonly startsAt: number;
  readonly endsAt: number;
  readonly createdAt: number;
}

/** L1. INSERT OR IGNORE: an existing row (and its ceiling) is never rewritten. Returns true when a row was created. */
export async function l1OpenPeriod(db: Db, p: OpenPeriodParams): Promise<boolean> {
  checkProvider(p.provider);
  checkPeriodKey(p.periodKey);
  const allowance = checkNonNeg("allowance", p.allowance);
  const ceilingUnits = checkNonNeg("ceiling", p.ceiling);
  if (ceilingUnits > allowance) bad("ceiling exceeds allowance");
  const changed = await exec(
    db,
    "L1",
    `INSERT OR IGNORE INTO budget_periods (provider, period_key, period_kind, unit, allowance, safety_margin_pct, ceiling,
                                           tripped, shadows_done, starts_at, ends_at, created_at)
     VALUES (?1, ?2, 'month', 'delivered_record', ?3, ?4, ?5, 0, 0, ?6, ?7, ?8)`,
    [p.provider, p.periodKey, allowance, checkNonNeg("safetyMarginPct", p.safetyMarginPct), ceilingUnits, checkNonNeg("startsAt", p.startsAt), checkNonNeg("endsAt", p.endsAt), checkNonNeg("createdAt", p.createdAt)],
  );
  return changed > 0;
}

interface SummaryRow {
  [k: string]: unknown;
}

/**
 * L2. Same statement as the doc plus the explicit period columns this repository needs (period_kind, unit,
 * safety_margin_pct, trip_reason, shadows_done, starts_at). Returns null when the period row does not exist.
 */
export async function l2Summary(db: Db, provider: SearchProviderId, periodKey: string): Promise<BudgetSummary | null> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const rows = await query<SummaryRow>(
    db,
    "L2",
    `SELECT bp.period_kind, bp.unit, bp.ceiling, bp.allowance, bp.safety_margin_pct, bp.tripped, bp.trip_reason,
            bp.shadows_done, bp.starts_at, bp.ends_at,
            COALESCE(SUM(CASE WHEN l.state='reserved' THEN l.units_reserved END),0) AS reserved,
            COALESCE(SUM(l.units_consumed),0)                                       AS consumed,
            COALESCE(SUM(l.units_uncertain),0)                                      AS uncertain,
            COALESCE(SUM(l.units_adjust),0)                                         AS adjust
     FROM budget_periods bp
     LEFT JOIN budget_ledger l ON l.provider = bp.provider AND l.period_key = bp.period_key
     WHERE bp.provider = ?1 AND bp.period_key = ?2
     GROUP BY bp.provider, bp.period_key`,
    [provider, periodKey],
  );
  const r = rows[0];
  if (rows.length === 0 || r === undefined) return null;
  const kind = r["period_kind"];
  const unit = r["unit"];
  const tripped = int(r, "tripped");
  const shadows = int(r, "shadows_done");
  if ((kind !== "month" && kind !== "day") || (unit !== "delivered_record" && unit !== "request")) {
    throw new DbError("corrupt_state", "unknown period kind or unit");
  }
  if ((tripped !== 0 && tripped !== 1) || (shadows !== 0 && shadows !== 1)) throw new DbError("corrupt_state", "flag column out of range");
  const ceilingUnits = int(r, "ceiling");
  const reserved = int(r, "reserved");
  const consumed = int(r, "consumed");
  const uncertain = int(r, "uncertain");
  const adjust = int(r, "adjust");
  const used = reserved + consumed + uncertain + adjust;
  const tripReason = r["trip_reason"];
  return {
    period: {
      provider,
      periodKey,
      periodKind: kind,
      unit,
      allowance: int(r, "allowance"),
      safetyMarginPct: int(r, "safety_margin_pct"),
      ceiling: ceilingUnits,
      tripped: tripped === 1,
      tripReason: typeof tripReason === "string" ? tripReason : null,
      shadowsDone: shadows === 1,
      startsAt: int(r, "starts_at") as EpochMs,
      endsAt: int(r, "ends_at") as EpochMs,
    },
    reserved,
    consumed,
    uncertain,
    adjust,
    used,
    remainingToCeiling: Math.max(0, ceilingUnits - used),
    usedFraction: computeUsedFraction(used, ceilingUnits),
  };
}

/**
 * Opens (idempotently) the period containing `at` (default: now) and returns its summary row. `at` may be at most 48 h
 * in the future (hourly sweeper early open, section 11). The period's allowance/margin come from the validated config
 * ONLY when the row is created; an existing row is authoritative.
 */
export async function ensurePeriod(ctx: LedgerCtx, provider: SearchProviderId, at?: number): Promise<BudgetSummary> {
  checkProvider(provider);
  const now = nowOf(ctx.clock);
  const cfg = configOf(ctx);
  const target = at ?? now;
  if (!Number.isSafeInteger(target) || target <= 0 || target > now + EARLY_OPEN_WINDOW_MS) bad("period instant outside the allowed window");
  let b;
  try {
    b = periodBounds(target);
  } catch {
    return bad("period instant out of range");
  }
  await l1OpenPeriod(ctx.db, {
    provider,
    periodKey: b.periodKey,
    allowance: cfg.allowance,
    safetyMarginPct: cfg.safetyMarginPct,
    ceiling: computeCeiling(cfg.allowance, cfg.safetyMarginPct),
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    createdAt: now,
  });
  const s = await l2Summary(ctx.db, provider, b.periodKey);
  if (s === null) throw new DbError("corrupt_state", "period row missing after L1");
  return s;
}

export async function summary(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string): Promise<BudgetSummary | null> {
  return l2Summary(ctx.db, provider, periodKey);
}

// ---------------------------------------------------------------- runtime flags (L10 reads)

export interface RuntimeFlags {
  /** null = row missing or unusable: callers treat it as "off" (fail closed). */
  readonly scrapingEnabled: boolean | null;
  readonly externalTrip: boolean | null;
}

export async function readFlags(db: Db): Promise<RuntimeFlags> {
  const rows = await query<{ flag: string; value: number }>(db, "flags", "SELECT flag, value FROM runtime_flags WHERE flag IN ('scraping_enabled','external_trip')", []);
  const get = (f: string): boolean | null => {
    const r = rows.find((x) => x.flag === f);
    if (r === undefined || (r.value !== 0 && r.value !== 1)) return null;
    return r.value === 1;
  };
  return { scrapingEnabled: get("scraping_enabled"), externalTrip: get("external_trip") };
}

// ---------------------------------------------------------------- L3: check-and-reserve

export interface L3Params {
  readonly provider: SearchProviderId;
  readonly periodKey: string;
  readonly entryId: string;
  readonly searchId: string;
  readonly units: number;
  readonly now: number;
  /** Integer class limit computed by the app (domain classLimit); no floats in SQL. */
  readonly classLimit: number;
}

/**
 * L3. Atomic check-and-reserve; NEVER place this in a db.batch with another statement (rule B1). Returns true only
 * when a row was inserted. False means refused OR already reserved for this snapshot (the caller reads the entry).
 */
export async function l3CheckAndReserve(db: Db, p: L3Params): Promise<boolean> {
  checkProvider(p.provider);
  checkPeriodKey(p.periodKey);
  checkId("entryId", p.entryId);
  checkId("searchId", p.searchId);
  const units = checkPos("units", p.units);
  const limit = checkNonNeg("classLimit", p.classLimit);
  const now = checkNonNeg("now", p.now);
  const rows = await query<{ entry_id: string }>(
    db,
    "L3",
    `INSERT INTO budget_ledger (provider, period_key, entry_id, kind, state, snapshot_id, search_id,
                                units_estimated, units_reserved, units_consumed, units_uncertain, units_adjust, created_at, updated_at)
     SELECT ?1, ?2, ?3, 'reservation', 'reserved', ?3, ?4, ?5, ?5, 0, 0, 0, ?6, ?6
     WHERE EXISTS (
       SELECT 1 FROM budget_periods bp
       WHERE bp.provider = ?1 AND bp.period_key = ?2 AND bp.tripped = 0 AND bp.shadows_done = 1
         AND (SELECT COALESCE(SUM(l.units_reserved + l.units_consumed + l.units_uncertain + l.units_adjust), 0)
              FROM budget_ledger l WHERE l.provider = ?1 AND l.period_key = ?2) + ?5 <= ?7 AND ?7 <= bp.ceiling
     )
     ON CONFLICT (provider, period_key, entry_id) DO NOTHING
     RETURNING entry_id`,
    [p.provider, p.periodKey, p.entryId, p.searchId, units, now, limit],
  );
  return rows.length > 0;
}

async function readEntryState(db: Db, provider: SearchProviderId, periodKey: string, entryId: string): Promise<string | null> {
  const rows = await query<{ state: string }>(
    db,
    "entry-read",
    "SELECT state FROM budget_ledger WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3",
    [provider, periodKey, entryId],
  );
  return rows[0]?.state ?? null;
}

function nextBoundary(now: number): EpochMs {
  try {
    return periodBounds(now).endsAt;
  } catch {
    return 0 as EpochMs;
  }
}

/**
 * Full reserve flow of H7 steps 1-3 (kill switch, idempotency read, L3, refusal classification). Never throws: any D1
 * error or invalid input becomes a typed refusal `scraping_disabled` carrying `error` (fail closed). A reservation that
 * may have committed before the error stays `reserved` and is released/held by the sweeper (over-count only).
 */
export async function reserve(ctx: LedgerCtx, req: ReserveRequest): Promise<ReserveResult> {
  let fallbackReset: EpochMs = 0 as EpochMs;
  try {
    const now = nowOf(ctx.clock);
    fallbackReset = nextBoundary(now);
    const cfg = configOf(ctx);
    const provider = checkProvider(req.provider);
    const entryId = checkId("snapshotId", req.snapshotId);
    const searchId = checkId("searchId", req.searchId);
    const units = checkPos("units", req.units);
    if (!(QUERY_CLASSES as readonly string[]).includes(req.queryClass)) bad("unknown query class");
    if (typeof req.configEnabled !== "boolean") bad("configEnabled must be boolean");

    let s = await ensurePeriod(ctx, provider);
    const flags = await readFlags(ctx.db);
    const switchesOf = (sum: BudgetSummary) => ({
      configEnabled: req.configEnabled,
      runtimeEnabled: flags.scrapingEnabled,
      externalTrip: flags.externalTrip,
      periodTripped: sum.period.tripped,
      shadowsDone: sum.period.shadowsDone,
    });

    // Lazy shadow pass (L9a + L9f) before reserving, but never inside the boundary guard (nothing reserves there).
    if (!s.period.shadowsDone && !inGuardWindow(now, s.period.startsAt, cfg.boundaryGuardMin) && now >= s.period.startsAt) {
      await shadowPass(ctx, provider, s.period.periodKey);
      s = await ensurePeriod(ctx, provider);
    }

    // Idempotency read (H7 step 2): an existing entry is never reserved a second time.
    const existing = await readEntryState(ctx.db, provider, s.period.periodKey, entryId);
    if (existing !== null) {
      const sw = decideCapacity({
        now,
        units: 1,
        queryClass: "curated",
        switches: { ...switchesOf(s), shadowsDone: true },
        period: { startsAt: s.period.startsAt, endsAt: s.period.endsAt, ceiling: Math.max(s.period.ceiling, 1) },
        used: 0,
        config: cfg,
      });
      if (!sw.ok) return { ok: false, reason: sw.reason, resetsAt: sw.resetsAt };
      if (existing === "reserved") return { ok: true, entryId, periodKey: s.period.periodKey, replayed: true };
      return {
        ok: false,
        reason: "scraping_disabled",
        resetsAt: fallbackReset,
        error: new DbError("constraint", `ledger entry already exists in state ${existing}`),
      };
    }

    const decision = decideCapacity({
      now,
      units,
      queryClass: req.queryClass,
      switches: switchesOf(s),
      period: { startsAt: s.period.startsAt, endsAt: s.period.endsAt, ceiling: s.period.ceiling },
      used: s.used,
      config: cfg,
    });
    if (!decision.ok) return { ok: false, reason: decision.reason, resetsAt: decision.resetsAt };

    const inserted = await l3CheckAndReserve(ctx.db, {
      provider,
      periodKey: s.period.periodKey,
      entryId,
      searchId,
      units,
      now,
      classLimit: decision.classLimit,
    });
    if (inserted) return { ok: true, entryId, periodKey: s.period.periodKey, replayed: false };

    // No row: replay of a concurrent identical reserve, or a true refusal. Re-read, then classify with fresh L2.
    const after = await readEntryState(ctx.db, provider, s.period.periodKey, entryId);
    if (after === "reserved") return { ok: true, entryId, periodKey: s.period.periodKey, replayed: true };
    const fresh = await l2Summary(ctx.db, provider, s.period.periodKey);
    if (fresh === null) throw new DbError("corrupt_state", "period row vanished");
    const reclass = decideCapacity({
      now,
      units,
      queryClass: req.queryClass,
      switches: switchesOf(fresh),
      period: { startsAt: fresh.period.startsAt, endsAt: fresh.period.endsAt, ceiling: fresh.period.ceiling },
      used: fresh.used,
      config: cfg,
    });
    if (!reclass.ok) return { ok: false, reason: reclass.reason, resetsAt: reclass.resetsAt };
    // L3 refused although the pure decision admits: unknown state, fail closed.
    return { ok: false, reason: "allowance_exhausted", resetsAt: fallbackReset };
  } catch (e) {
    const err = e instanceof DbError ? e : new DbError("unavailable", e instanceof Error ? e.message.slice(0, 300) : "unknown error");
    return { ok: false, reason: "scraping_disabled", resetsAt: fallbackReset, error: err };
  }
}

// ---------------------------------------------------------------- L4 - L7b: transitions of one entry

interface EntryKey {
  readonly provider: SearchProviderId;
  readonly periodKey: string;
  readonly entryId: string;
}
function checkEntry(k: EntryKey): void {
  checkProvider(k.provider);
  checkPeriodKey(k.periodKey);
  checkId("entryId", k.entryId);
}

/**
 * L4. Delivered count known; `consumed` is UNCAPPED (delivered > estimated is recorded as is). `reason` is the encoded
 * delivery class `dc:<class>` (anything else is rejected) or NULL (unclassified: anomalous drift evidence).
 */
export async function l4Reconcile(db: Db, k: EntryKey, consumed: number, now: number, reason: string | null = null): Promise<{ estimated: number; consumed: number } | null> {
  checkEntry(k);
  const n = checkNonNeg("consumed", consumed);
  const rows = await query<{ units_estimated: number; units_consumed: number }>(
    db,
    "L4",
    `UPDATE budget_ledger
     SET state = 'reconciled', units_consumed = ?4, units_reserved = 0, units_uncertain = 0, updated_at = ?5, reason = ?6
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state IN ('reserved','uncertain_held')
     RETURNING units_estimated, units_consumed`,
    [k.provider, k.periodKey, k.entryId, n, checkNonNeg("now", now), reason === null ? null : checkClassToken(reason)],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return { estimated: r.units_estimated, consumed: r.units_consumed };
}

/** Evidence of an unknown snapshot: never healthy (delivered > 0 => incomplete, otherwise ambiguous_empty). */
function unknownEvidence(delivered: number | null, estimated: number | null): DeliveryEvidence {
  return {
    snapshotStatus: null,
    providerReportedReady: false,
    deliveredUnits: delivered,
    estimatedUnits: estimated,
    pagesRequested: null,
    evidenceKind: null,
    unattributedCount: null,
    recordCount: null,
    partsTotal: null,
    partsDone: null,
    recordsIngested: null,
    payloadInvalid: null as unknown as boolean, // unknown flag: classifyDelivery falls back, never healthy
    nonObjectEntries: null,
    page1State: null,
    provenEmptyPages: null,
  };
}

function evidenceFromRow(row: DeliveryEvidenceRow, delivered: number, estimated: number | null): DeliveryEvidence {
  return {
    snapshotStatus: row.snapshotStatus,
    providerReportedReady: row.providerReportedReady,
    deliveredUnits: delivered,
    estimatedUnits: estimated,
    pagesRequested: row.pagesRequested,
    evidenceKind: row.evidenceKind,
    unattributedCount: row.unattributedCount,
    recordCount: row.recordCount,
    partsTotal: row.partsTotal,
    partsDone: row.partsDone,
    recordsIngested: row.recordsIngested,
    payloadInvalid: false, // an ingested snapshot passed payload validation; failed/canceled are classified by status
    // N5: de-duplication can leave record_count < delivered; that is labelled 'incomplete' (safe: it is evaluated as drift).
    // delivered counts every returned entry, so entries that were not objects are delivered minus the ingested record count
    nonObjectEntries: row.recordCount !== null && delivered >= row.recordCount ? delivered - row.recordCount : null,
    page1State: row.page1State,
    provenEmptyPages: row.provenEmptyPages,
  };
}

/** Reads the snapshot's delivery evidence from D1 once; a read failure is "unknown" (never healthy). */
async function readEvidenceRow(db: Db, snapshotId: string): Promise<DeliveryEvidenceRow | null> {
  try {
    return await readDeliveryEvidence(db, snapshotId);
  } catch {
    return null;
  }
}

/**
 * Pure classification of one entry from the evidence row read from D1 (never from caller input). A snapshot whose own
 * delivered_units disagrees with the figure being reconciled is 'incomplete'; unknown evidence is never healthy.
 */
function classifyRow(row: DeliveryEvidenceRow | null, delivered: number | null, estimated: number | null): string {
  if (row === null || delivered === null) return encodeDeliveryClass(classifyDelivery(unknownEvidence(delivered, estimated)));
  if (row.deliveredUnits !== delivered) return encodeDeliveryClass("incomplete");
  return encodeDeliveryClass(classifyDelivery(evidenceFromRow(row, delivered, estimated)));
}

/**
 * L4 with the delivery class persisted in budget_ledger.reason. The evidence is ALWAYS read from D1 by snapshot id (the
 * entry id of a reservation is its snapshot id); callers cannot supply it. Statements: entry read, evidence read, L4.
 */
export async function reconcile(ctx: LedgerCtx, k: EntryKey, actualUnits: number): Promise<ReconcileResult> {
  checkEntry(k);
  const now = nowOf(ctx.clock);
  const delivered = checkNonNeg("actualUnits", actualUnits);
  const est = await query<{ units_estimated: number }>(
    ctx.db,
    "entry-estimate",
    "SELECT units_estimated FROM budget_ledger WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state IN ('reserved','uncertain_held')",
    [k.provider, k.periodKey, k.entryId],
  );
  const first = est[0];
  if (first === undefined) return { changed: false, estimated: 0, consumed: 0, drift: 0 }; // nothing to reconcile (replay)
  const row = await readEvidenceRow(ctx.db, k.entryId);
  const cls = classifyRow(row, delivered, first.units_estimated);
  // never record LESS than the snapshot says was delivered (under-counting must not win); class stays 'incomplete' on a mismatch
  const consumed = row === null ? delivered : Math.max(delivered, row.deliveredUnits);
  const r = await l4Reconcile(ctx.db, k, consumed, now, cls);
  if (r === null) return { changed: false, estimated: 0, consumed: 0, drift: 0 };
  return { changed: true, estimated: r.estimated, consumed: r.consumed, drift: r.consumed - r.estimated };
}

/**
 * Seam D4: a snapshot the provider may have accepted (ref stored, units delivered, or ready/ingested) makes an entry
 * non-releasable by L5: such units are held/reconciled, never forgotten. A `requested` snapshot with a NULL ref (row 4:
 * refused before acceptance) does not block. l5ReleaseOrphan keeps its own stricter guard (no snapshot row at all).
 */
const NO_ACCEPTED_SNAPSHOT = `NOT EXISTS (SELECT 1 FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id
       AND (s.provider_ref IS NOT NULL OR s.delivered_units > 0 OR s.status IN ('ready','ingested')))`;

/**
 * L5. Refuses to release an entry with consumed > 0 (a partial download is reconciled, never released) or whose snapshot
 * may have been accepted by the provider (NO_ACCEPTED_SNAPSHOT). The reason is sanitised like a hold reason: a
 * free-form value never throws and never leaves the entry reserved.
 */
export async function l5Release(db: Db, k: EntryKey, reason: string, now: number): Promise<boolean> {
  checkEntry(k);
  const rows = await query<{ entry_id: string }>(
    db,
    "L5",
    `UPDATE budget_ledger SET state = 'released', units_reserved = 0, units_uncertain = 0, reason = ?4, updated_at = ?5
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state IN ('reserved','uncertain_held') AND units_consumed = 0
       AND ${NO_ACCEPTED_SNAPSHOT}
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, sanitizeReason(reason, 100), checkNonNeg("now", now)],
  );
  return rows.length > 0;
}

export async function release(ctx: LedgerCtx, k: EntryKey, reason: string): Promise<boolean> {
  return l5Release(ctx.db, k, reason, nowOf(ctx.clock));
}

export type ReleaseRefusal = "accepted_snapshot" | "not_releasable";

/**
 * L5 variant guarded `state = 'reserved'` ONLY: never releases an `uncertain_held` entry (its units stay held until L7/L8
 * or close-out); consumed must still be 0; never releases an entry whose snapshot may have been accepted
 * (NO_ACCEPTED_SNAPSHOT); the reason is sanitised. A replay changes zero rows. When nothing changed, one read tells
 * `refused`: 'accepted_snapshot' (still reserved, accepted snapshot: hold it instead) or 'not_releasable' (any other
 * state, including an already released replay).
 */
export async function releaseReserved(
  ctx: LedgerCtx,
  k: EntryKey,
  reason: string,
): Promise<{ readonly changed: boolean; readonly refused?: ReleaseRefusal }> {
  checkEntry(k);
  const rows = await query<{ entry_id: string }>(
    ctx.db,
    "L5-reserved",
    `UPDATE budget_ledger SET state = 'released', units_reserved = 0, reason = ?4, updated_at = ?5
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'reserved' AND units_consumed = 0
       AND ${NO_ACCEPTED_SNAPSHOT}
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, sanitizeReason(reason, 100), nowOf(ctx.clock)],
  );
  if (rows.length > 0) return { changed: true };
  const blocked = await query<{ entry_id: string }>(
    ctx.db,
    "L5-reserved-why",
    `SELECT entry_id FROM budget_ledger
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'reserved' AND NOT ${NO_ACCEPTED_SNAPSHOT}`,
    [k.provider, k.periodKey, k.entryId],
  );
  return { changed: false, refused: blocked.length > 0 ? "accepted_snapshot" : "not_releasable" };
}

/** L6. `seenUnits` null/undefined = hold everything; otherwise records actually seen (uncapped) and the rest held. */
export async function l6HoldUncertain(db: Db, k: EntryKey, reason: string, seenUnits: number | null, now: number): Promise<boolean> {
  checkEntry(k);
  const seen = seenUnits === null ? null : checkNonNeg("seenUnits", seenUnits);
  const rows = await query<{ entry_id: string }>(
    db,
    "L6",
    `UPDATE budget_ledger
     SET state = 'uncertain_held',
         units_consumed  = CASE WHEN ?5 IS NULL THEN 0 ELSE ?5 END,
         units_uncertain = CASE WHEN ?5 IS NULL THEN units_reserved ELSE MAX(units_estimated - ?5, 0) END,
         units_reserved  = 0, reason = ?4, updated_at = ?6
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'reserved'
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, sanitizeReason(reason, 100), seen, checkNonNeg("now", now)],
  );
  return rows.length > 0;
}

export async function holdUncertain(ctx: LedgerCtx, k: EntryKey, reason: string, seenUnits?: number | null): Promise<boolean> {
  return l6HoldUncertain(ctx.db, k, reason, seenUnits ?? null, nowOf(ctx.clock));
}

/** L7 (both variants). Only an `uncertain_held` entry can be resolved. */
export async function resolveUncertain(ctx: LedgerCtx, k: EntryKey, outcome: { readonly consumed: number } | "released"): Promise<boolean> {
  checkEntry(k);
  const now = nowOf(ctx.clock);
  if (outcome === "released") {
    const rows = await query<{ entry_id: string }>(
      ctx.db,
      "L7-released",
      `UPDATE budget_ledger SET state = 'released', units_uncertain = 0, units_consumed = 0, updated_at = ?4
       WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'uncertain_held' RETURNING entry_id`,
      [k.provider, k.periodKey, k.entryId, now],
    );
    return rows.length > 0;
  }
  const consumed = checkNonNeg("consumed", outcome.consumed);
  const rows = await query<{ entry_id: string }>(
    ctx.db,
    "L7-consumed",
    `UPDATE budget_ledger SET state = 'reconciled', units_consumed = ?4, units_uncertain = 0, updated_at = ?5
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'uncertain_held' RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, consumed, now],
  );
  return rows.length > 0;
}

/** L7b. Late audit figure for a CLOSED period entry; never touches the current period. */
export async function lateAudit(ctx: LedgerCtx, k: EntryKey, consumed: number): Promise<boolean> {
  checkEntry(k);
  const rows = await query<{ entry_id: string }>(
    ctx.db,
    "L7b",
    `UPDATE budget_ledger SET units_consumed = ?4, reason = 'late_resolved_audit', updated_at = ?5
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND kind = 'reservation' AND state = 'expired_unresolved'
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, checkNonNeg("consumed", consumed), nowOf(ctx.clock)],
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------- L8: seed and authoritative reconciliation

async function requirePeriod(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string): Promise<BudgetSummary> {
  const s = await l2Summary(ctx.db, provider, periodKey);
  if (s === null) bad("period is not open");
  return s;
}

/** L8 opening balance. `key` makes the call idempotent (entry 'seed:<key>'). Returns false on a replay. */
export async function seed(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string, key: string, consumedExternally: number, note: string): Promise<boolean> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const k = checkText("key", key, KEY_RE);
  const n = checkNonNeg("consumedExternally", consumedExternally);
  const reason = neutralizeDc(checkText("note", note));
  const now = nowOf(ctx.clock);
  await requirePeriod(ctx, provider, periodKey);
  const changed = await exec(
    ctx.db,
    "L8-seed",
    `INSERT OR IGNORE INTO budget_ledger (provider, period_key, entry_id, kind, state, units_estimated, units_reserved, units_consumed,
                                          units_uncertain, units_adjust, reason, created_at, updated_at)
     VALUES (?1, ?2, 'seed:' || ?3, 'seed', 'reconciled', 0, 0, ?4, 0, 0, ?5, ?6, ?6)`,
    [provider, periodKey, k, n, reason, now],
  );
  return changed > 0;
}

/** L8 step 1: fold every uncertain entry of the period into the authoritative figure. Returns rows folded. */
export async function l8FoldUncertain(db: Db, provider: SearchProviderId, periodKey: string, key: string, now: number): Promise<number> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  checkText("key", key, KEY_RE);
  return exec(
    db,
    "L8-fold",
    `UPDATE budget_ledger SET state = 'reconciled', units_uncertain = 0, updated_at = ?3
     WHERE provider = ?1 AND period_key = ?2 AND state = 'uncertain_held'
       AND NOT EXISTS (SELECT 1 FROM budget_ledger a WHERE a.provider = ?1 AND a.period_key = ?2 AND a.entry_id = 'adj:' || ?4)`,
    [provider, periodKey, checkNonNeg("now", now), key],
  );
}

/** L8 step 2 (its own statement): adjust so SUM(consumed + adjust) over non-reserved entries = authoritative. */
export async function l8AdjustAuthoritative(db: Db, provider: SearchProviderId, periodKey: string, key: string, authoritative: number, now: number, reason: string = "authoritative"): Promise<boolean> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const changed = await exec(
    db,
    "L8-adjust",
    `INSERT INTO budget_ledger (provider, period_key, entry_id, kind, state, units_estimated, units_reserved, units_consumed,
                                units_uncertain, units_adjust, reason, created_at, updated_at)
     SELECT ?1, ?2, 'adj:' || ?3, 'manual_adjustment', 'reconciled', 0, 0, 0, 0,
            ?4 - COALESCE((SELECT SUM(units_consumed + units_adjust) FROM budget_ledger WHERE provider = ?1 AND period_key = ?2 AND state <> 'reserved'), 0),
            ?6, ?5, ?5
     WHERE true
     ON CONFLICT (provider, period_key, entry_id) DO NOTHING`,
    [provider, periodKey, checkText("key", key, KEY_RE), checkNonNeg("authoritative", authoritative), checkNonNeg("now", now), checkText("reason", reason)],
  );
  return changed > 0;
}

/**
 * Authoritative reconciliation (authoritativeConsumed = allowance - remaining from the billing page), then the
 * auto-trip evaluation with rule (d). Idempotent per `key`: replays fold nothing and insert nothing.
 */
export async function manualReconcile(
  ctx: LedgerCtx,
  provider: SearchProviderId,
  periodKey: string,
  key: string,
  authoritativeConsumed: number,
  reason: string = "authoritative",
): Promise<{ readonly adjusted: boolean; readonly foldedUncertain: number; readonly trip: LedgerAutoTripDecision }> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const auth = checkNonNeg("authoritativeConsumed", authoritativeConsumed);
  checkText("key", key, KEY_RE);
  checkText("reason", reason); // before step 1 writes anything
  const now = nowOf(ctx.clock);
  await requirePeriod(ctx, provider, periodKey);
  const foldedUncertain = await l8FoldUncertain(ctx.db, provider, periodKey, key, now); // step 1 (no-op once adj:<key> exists)
  const adjusted = await l8AdjustAuthoritative(ctx.db, provider, periodKey, key, auth, now, checkText("reason", reason)); // step 2: separate call
  const trip = await autoTrip(ctx, provider, periodKey, auth);
  return { adjusted, foldedUncertain, trip };
}

// ---------------------------------------------------------------- L9: boundary shadows, close-out, resolution

export interface L9aParams {
  readonly provider: SearchProviderId;
  readonly newPeriodKey: string;
  readonly endedPeriodKey: string;
  readonly now: number;
  /** boundary - BOUNDARY_SHADOW_WINDOW_MIN minutes (domain shadowWindowStart). */
  readonly windowStart: number;
}

/** L9a. Shadows only entries that can still be delivered after the boundary. INSERT OR IGNORE: replays add nothing. */
export async function l9aShadow(db: Db, p: L9aParams): Promise<number> {
  checkProvider(p.provider);
  checkPeriodKey(p.newPeriodKey);
  checkPeriodKey(p.endedPeriodKey);
  return exec(
    db,
    "L9a",
    `INSERT OR IGNORE INTO budget_ledger (provider, period_key, entry_id, kind, state, snapshot_id, search_id, units_estimated,
                                          units_reserved, units_consumed, units_uncertain, units_adjust, reason, created_at, updated_at)
     SELECT l.provider, ?2, 'shadow:' || l.entry_id, 'boundary_shadow', 'uncertain_held', l.snapshot_id, l.search_id, l.units_estimated,
            0, 0, l.units_reserved + l.units_uncertain, 0, 'period_boundary', ?3, ?3
     FROM budget_ledger l JOIN fetch_snapshots s ON s.snapshot_id = l.snapshot_id
     WHERE l.provider = ?1 AND l.period_key = ?4 AND l.kind = 'reservation' AND l.state IN ('reserved','uncertain_held')
       AND s.status IN ('requested','triggered')
       AND COALESCE(s.triggered_at, s.requested_at) >= ?5`,
    [p.provider, p.newPeriodKey, checkNonNeg("now", p.now), p.endedPeriodKey, checkNonNeg("windowStart", p.windowStart)],
  );
}

/** L9b. Close-out of an ended period; run only after L9a of the same sweep (see closeOutPeriod). */
export async function l9bCloseOut(db: Db, provider: SearchProviderId, endedPeriodKey: string, now: number): Promise<number> {
  checkProvider(provider);
  checkPeriodKey(endedPeriodKey);
  return exec(
    db,
    "L9b",
    `UPDATE budget_ledger
     SET state = 'expired_unresolved', units_reserved = 0, units_uncertain = 0, reason = COALESCE(reason, 'period_closed'), updated_at = ?3
     WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation' AND state IN ('reserved','uncertain_held')`,
    [provider, endedPeriodKey, checkNonNeg("now", now)],
  );
}

/** L9c (ready at/after the boundary): shadow reconciled in the NEW period with COALESCE(NULLIF(delivered,0), estimated). */
export async function l9cShadowDelivered(db: Db, provider: SearchProviderId, periodKey: string, now: number, startsAt: number): Promise<number> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  return exec(
    db,
    "L9c-delivered",
    `UPDATE budget_ledger
     SET state = 'reconciled', units_uncertain = 0, updated_at = ?3,
         units_consumed = (SELECT COALESCE(NULLIF(s.delivered_units, 0), budget_ledger.units_estimated) FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id)
     WHERE provider = ?1 AND period_key = ?2 AND kind = 'boundary_shadow' AND state = 'uncertain_held'
       AND snapshot_id IN (SELECT snapshot_id FROM fetch_snapshots WHERE status IN ('ready','ingested') AND ready_at >= ?4)`,
    [provider, periodKey, checkNonNeg("now", now), checkNonNeg("startsAt", startsAt)],
  );
}

/** L9c (ready before the boundary): the charge belongs to the closed period; the shadow is released. */
export async function l9cShadowEarly(db: Db, provider: SearchProviderId, periodKey: string, now: number, startsAt: number): Promise<number> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  return exec(
    db,
    "L9c-early",
    `UPDATE budget_ledger
     SET state = 'released', units_uncertain = 0, updated_at = ?3
     WHERE provider = ?1 AND period_key = ?2 AND kind = 'boundary_shadow' AND state = 'uncertain_held'
       AND snapshot_id IN (SELECT snapshot_id FROM fetch_snapshots WHERE status IN ('ready','ingested') AND ready_at < ?4)`,
    [provider, periodKey, checkNonNeg("now", now), checkNonNeg("startsAt", startsAt)],
  );
}

/**
 * L9d. TTL expiry of shadows whose snapshot never reached ready (or ended failed/canceled). `ttlMs` is bound as ?4.
 * Addition to the doc SQL (?5 = period starts_at): a shadow whose snapshot has ready_at >= starts_at is NEVER expired,
 * even if the snapshot ended failed/canceled afterwards (the delivery may have been charged: keep it held).
 */
export async function l9dExpireShadows(db: Db, provider: SearchProviderId, periodKey: string, now: number, ttlMs: number, startsAt: number): Promise<number> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  return exec(
    db,
    "L9d",
    `UPDATE budget_ledger SET state = 'expired_unresolved', units_uncertain = 0, updated_at = ?3
     WHERE provider = ?1 AND period_key = ?2 AND kind = 'boundary_shadow' AND state = 'uncertain_held' AND created_at <= ?3 - ?4
       AND snapshot_id IN (SELECT snapshot_id FROM fetch_snapshots WHERE status IN ('requested','triggered','failed','canceled'))
       AND snapshot_id NOT IN (SELECT snapshot_id FROM fetch_snapshots WHERE ready_at IS NOT NULL AND ready_at >= ?5)`,
    [provider, periodKey, checkNonNeg("now", now), checkPos("ttlMs", ttlMs), checkNonNeg("startsAt", startsAt)],
  );
}

/** L9e. Late post-boundary deliveries from earlier periods are counted (conservatively) in the current period. */
export async function l9eLatePostBoundary(db: Db, provider: SearchProviderId, currentPeriodKey: string, now: number, startsAt: number): Promise<number> {
  checkProvider(provider);
  checkPeriodKey(currentPeriodKey);
  return exec(
    db,
    "L9e",
    `INSERT OR IGNORE INTO budget_ledger (provider, period_key, entry_id, kind, state, snapshot_id, search_id, units_estimated,
                                          units_reserved, units_consumed, units_uncertain, units_adjust, reason, created_at, updated_at)
     SELECT l.provider, ?2, 'shadow:' || l.entry_id, 'boundary_shadow', 'reconciled', l.snapshot_id, l.search_id, l.units_estimated,
            0, COALESCE(NULLIF(s.delivered_units, 0), l.units_estimated), 0, 0, 'late_post_boundary_delivery', ?3, ?3
     FROM budget_ledger l JOIN fetch_snapshots s ON s.snapshot_id = l.snapshot_id
     WHERE l.provider = ?1 AND l.period_key < ?2 AND l.kind = 'reservation' AND l.state IN ('reserved','uncertain_held','expired_unresolved')
       AND s.status IN ('ready','ingested') AND s.ready_at >= ?4`,
    [provider, currentPeriodKey, checkNonNeg("now", now), checkNonNeg("startsAt", startsAt)],
  );
}

/** L9f. Marks the period's shadow pass done; never before the boundary (starts_at <= now). */
export async function l9fMarkShadowsDone(db: Db, provider: SearchProviderId, periodKey: string, now: number): Promise<boolean> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const changed = await exec(
    db,
    "L9f",
    "UPDATE budget_periods SET shadows_done = 1 WHERE provider = ?1 AND period_key = ?2 AND shadows_done = 0 AND starts_at <= ?3",
    [provider, periodKey, checkNonNeg("now", now)],
  );
  return changed > 0;
}

function previousPeriodKey(startsAt: number): string {
  return periodBounds(startsAt - 1).periodKey;
}

/**
 * Shadow pass for `periodKey` (lazy path and sweeper): L9a for the previous period, THEN L9f. `shadows_done = 1` is
 * written only after L9a resolved; if L9a throws, L9f never runs and L3 keeps refusing. A crash between the two is
 * repaired by the retry: L9a is INSERT OR IGNORE (no second shadow), L9f then marks the period.
 */
export async function shadowPass(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string): Promise<{ readonly shadowed: number; readonly marked: boolean }> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const cfg = configOf(ctx);
  const now = nowOf(ctx.clock);
  const cur = await requirePeriod(ctx, provider, periodKey);
  if (cur.period.startsAt > now) return { shadowed: 0, marked: false }; // never before its boundary
  const shadowed = await l9aShadow(ctx.db, {
    provider,
    newPeriodKey: periodKey,
    endedPeriodKey: previousPeriodKey(cur.period.startsAt),
    now,
    windowStart: shadowWindowStart(cur.period.startsAt, cfg.boundaryShadowWindowMin),
  });
  const marked = await l9fMarkShadowsDone(ctx.db, provider, periodKey, now);
  return { shadowed, marked };
}

/**
 * Close-out of an ended period (L9a then L9b), only at or after ends_at + BOUNDARY_GUARD_MIN. Shadows land in the
 * period containing `now`. `closed` = entries moved to expired_unresolved.
 */
export async function closeOutPeriod(ctx: LedgerCtx, provider: SearchProviderId, endedPeriodKey: string): Promise<{ readonly due: boolean; readonly shadowed: number; readonly closed: number }> {
  checkProvider(provider);
  checkPeriodKey(endedPeriodKey);
  const cfg = configOf(ctx);
  const now = nowOf(ctx.clock);
  const ended = await l2Summary(ctx.db, provider, endedPeriodKey);
  if (ended === null || !isCloseOutDue(now, ended.period.endsAt, cfg.boundaryGuardMin)) return { due: false, shadowed: 0, closed: 0 };
  const cur = await ensurePeriod(ctx, provider);
  const shadowed = await l9aShadow(ctx.db, {
    provider,
    newPeriodKey: cur.period.periodKey,
    endedPeriodKey,
    now,
    windowStart: shadowWindowStart(ended.period.endsAt, cfg.boundaryShadowWindowMin),
  });
  const closed = await l9bCloseOut(ctx.db, provider, endedPeriodKey, now); // only reached if L9a resolved
  return { due: true, shadowed, closed };
}

export interface HourlyResult {
  readonly periodKey: string;
  readonly shadowed: number;
  readonly markedDone: boolean;
  readonly closed: number;
  readonly shadowsReconciled: number;
  readonly shadowsReleased: number;
  readonly shadowsExpired: number;
  readonly latePostBoundary: number;
}

/** Hourly sweeper pass around the boundary: L1, L9a+L9f, L9b, L9c, L9d, L9e (each its own statement, in this order). */
export async function sweepBoundary(ctx: LedgerCtx, provider: SearchProviderId): Promise<HourlyResult> {
  checkProvider(provider);
  const cfg = configOf(ctx);
  const now = nowOf(ctx.clock);
  const cur = await ensurePeriod(ctx, provider);
  if (cur.period.endsAt - now <= EARLY_OPEN_WINDOW_MS) await ensurePeriod(ctx, provider, cur.period.endsAt);

  const pass = await shadowPass(ctx, provider, cur.period.periodKey);
  const prevKey = previousPeriodKey(cur.period.startsAt);
  const close = await closeOutPeriod(ctx, provider, prevKey);

  const startsAt = cur.period.startsAt;
  const key = cur.period.periodKey;
  const shadowsReconciled = await l9cShadowDelivered(ctx.db, provider, key, now, startsAt);
  const shadowsReleased = await l9cShadowEarly(ctx.db, provider, key, now, startsAt);
  const ttlMs = now - shadowExpiryCutoff(now, cfg.boundaryShadowTtlH);
  const shadowsExpired = await l9dExpireShadows(ctx.db, provider, key, now, ttlMs, startsAt);
  const latePostBoundary = await l9eLatePostBoundary(ctx.db, provider, key, now, startsAt);
  return {
    periodKey: key,
    shadowed: pass.shadowed + close.shadowed,
    markedDone: pass.marked,
    closed: close.closed,
    shadowsReconciled,
    shadowsReleased,
    shadowsExpired,
    latePostBoundary,
  };
}

// ---------------------------------------------------------------- L10: trips

/** Ledger-derived trip of one period (ends with the period). Returns true when it changed (was not tripped). */
export async function tripPeriod(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string, reason: string): Promise<boolean> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  return (
    (await exec(ctx.db, "L10-trip", "UPDATE budget_periods SET tripped = 1, trip_reason = ?3 WHERE provider = ?1 AND period_key = ?2 AND tripped = 0", [
      provider,
      periodKey,
      sanitizeReason(reason, 200),
    ])) > 0
  );
}

/** Admin only. */
export async function untripPeriod(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string): Promise<boolean> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  return (
    (await exec(ctx.db, "L10-untrip", "UPDATE budget_periods SET tripped = 0, trip_reason = NULL WHERE provider = ?1 AND period_key = ?2 AND tripped = 1", [
      provider,
      periodKey,
    ])) > 0
  );
}

/**
 * Non-ledger trip; lives in runtime_flags and survives the rollover. A safety action: it never depends on the clock (an
 * unusable or throwing clock keeps the row's previous updated_at) nor on the reason text (sanitised).
 */
export async function setExternalTrip(ctx: LedgerCtx, reason: string): Promise<void> {
  let now: number | null = null;
  try {
    now = nowOf(ctx.clock);
  } catch {
    now = null;
  }
  const n = await exec(
    ctx.db,
    "L10-ext-trip",
    "UPDATE runtime_flags SET value = 1, reason = ?1, updated_at = COALESCE(?2, updated_at) WHERE flag = 'external_trip'",
    [sanitizeReason(reason, 200), now],
  );
  if (n !== 1) throw new DbError("corrupt_state", "runtime flag external_trip is missing");
}

/** Admin only. */
export async function clearExternalTrip(ctx: LedgerCtx): Promise<void> {
  const now = nowOf(ctx.clock);
  const n = await exec(ctx.db, "L10-ext-untrip", "UPDATE runtime_flags SET value = 0, reason = NULL, updated_at = ?1 WHERE flag = 'external_trip'", [now]);
  if (n !== 1) throw new DbError("corrupt_state", "runtime flag external_trip is missing");
}

export interface LedgerAutoTripDecision {
  readonly trip: boolean;
  /** evaluateAutoTrip reasons (a, c, d, unknown_state) followed by the drift rule reasons (empty_streak, drift_ratio). */
  readonly reasons: readonly (AutoTripReason | DriftTripReason)[];
  readonly drift: DriftTripResult;
}

/**
 * Evaluates the auto-trip rules against the period's buckets and trips the period (L10) when needed. Rules (a), (c), (d)
 * and unknown_state come from domain evaluateAutoTrip, fed NO drift samples so its mean-drift rule (b) is never applied;
 * drift comes only from domain evaluateDriftTrip over the CURRENT period's reconciled entries (empty_streak, drift_ratio).
 * `manualReconcileConsumed` enables rule (d).
 */
export async function autoTrip(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string, manualReconcileConsumed?: number | null): Promise<LedgerAutoTripDecision> {
  const cfg = configOf(ctx);
  const s = await requirePeriod(ctx, provider, periodKey);
  // CURRENT period only, newest first; up to 20 rows so that legit empties (skipped) can back-fill the 5 evaluable samples.
  const recent = await readRecentReconciledInPeriod(ctx.db, provider, periodKey, DRIFT_LOOKBACK);
  const drift = evaluateDriftTrip(recent, cfg);
  const base = evaluateAutoTrip({
    allowance: s.period.allowance,
    ceiling: s.period.ceiling,
    used: s.used,
    uncertain: s.uncertain,
    recentDrift: [], // fewer than 5 samples: evaluateAutoTrip's own mean-drift rule never fires (replaced by evaluateDriftTrip)
    manualReconcileConsumed: manualReconcileConsumed ?? null,
    config: cfg,
  });
  const reasons: (AutoTripReason | DriftTripReason)[] = [...base.reasons, ...drift.reasons];
  const trip = base.trip || drift.trip;
  if (trip) await tripPeriod(ctx, provider, periodKey, reasons.join(",").slice(0, 200) || "unknown_state");
  return { trip, reasons, drift };
}

// ---------------------------------------------------------------- L11 - L13: sweeper

/**
 * L11: orphan candidates = reserved reservations older than `olderThan` that have NO fetch_snapshots row, oldest first
 * (deterministic order, LIMIT 5). Entries that have a snapshot belong to L12/L13/L12b and can never starve an orphan.
 */
export async function l11OrphanCandidates(db: Db, provider: SearchProviderId, periodKey: string, olderThan: number): Promise<OrphanCandidate[]> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const rows = await query<{ entry_id: string; state: string; snapshot_status: string | null; provider_ref: string | null }>(
    db,
    "L11",
    `SELECT l.entry_id, l.state, s.status AS snapshot_status, s.provider_ref
     FROM budget_ledger l LEFT JOIN fetch_snapshots s ON s.snapshot_id = l.snapshot_id
     WHERE l.provider = ?1 AND l.period_key = ?2 AND l.kind = 'reservation' AND l.state = 'reserved' AND l.updated_at < ?3
       AND s.snapshot_id IS NULL
     ORDER BY l.created_at, l.entry_id LIMIT 5`,
    [provider, periodKey, checkNonNeg("olderThan", olderThan)],
  );
  return rows.map((r) => ({ entryId: r.entry_id, state: r.state, snapshotStatus: r.snapshot_status ?? null, providerRef: r.provider_ref ?? null }));
}

/**
 * L5 for an orphan. Same statement as L5 plus a NOT EXISTS guard on fetch_snapshots, so an orphan is never released if
 * the snapshot row appeared between the L11 select and this release (a provider call may follow the snapshot row).
 */
export async function l5ReleaseOrphan(db: Db, k: EntryKey, now: number): Promise<boolean> {
  checkEntry(k);
  const rows = await query<{ entry_id: string }>(
    db,
    "L5-orphan",
    `UPDATE budget_ledger SET state = 'released', units_reserved = 0, units_uncertain = 0, reason = 'orphan_no_snapshot', updated_at = ?4
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state IN ('reserved','uncertain_held') AND units_consumed = 0
       AND NOT EXISTS (SELECT 1 FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id)
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, checkNonNeg("now", now)],
  );
  return rows.length > 0;
}

/** L11 + L5: releases at most 5 orphans (outcome row 2) older than 10 minutes. Returns the released entry ids. */
export async function releaseOrphans(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string): Promise<string[]> {
  const now = nowOf(ctx.clock);
  const candidates = await l11OrphanCandidates(ctx.db, provider, periodKey, now - ORPHAN_AGE_MS);
  const released: string[] = [];
  for (const c of candidates.slice(0, MAX_ORPHAN_RELEASES_PER_RUN)) {
    if (c.snapshotStatus !== null || c.providerRef !== null) continue; // has a snapshot: L12/L13 or the job owns it
    if (await l5ReleaseOrphan(ctx.db, { provider, periodKey, entryId: c.entryId }, now)) released.push(c.entryId);
  }
  return released;
}

/** L12. Terminal (failed/canceled) job whose entry is still `reserved` moves to uncertain_held; delivered count wins. */
export async function l12HoldTerminalJobs(db: Db, provider: SearchProviderId, periodKey: string, now: number): Promise<string[]> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const rows = await query<{ entry_id: string }>(
    db,
    "L12",
    `UPDATE budget_ledger
     SET state = 'uncertain_held',
         units_consumed  = COALESCE((SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id), 0),
         units_uncertain = MAX(units_reserved - COALESCE((SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id), 0), 0),
         units_reserved  = 0, reason = 'job_terminal_unreconciled', updated_at = ?3
     WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation' AND state = 'reserved'
       AND snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id
                           WHERE j.status IN ('failed','canceled') AND s.status <> 'ingested')
     RETURNING entry_id`,
    [provider, periodKey, checkNonNeg("now", now)],
  );
  return rows.map((r) => r.entry_id);
}

/** Max entries reconciled per sweeper run for each of L13 / L12b (each costs an evidence read plus one guarded update). */
export const MAX_SWEEP_RECONCILES_PER_RUN = 3;
/**
 * sweepOrphansAndTerminal statement budget (worst case, all caps hit): L11 select 1 + orphan L5 up to 5 + L12 1 +
 * L13 select 1 + 3 x (evidence read + update) = 6 + L12b select 1 + 3 x 2 = 6 -> 21 statements per run (<= 30).
 * Remainders wait for the next 5-minute tick.
 */
interface SweepCandidate {
  readonly entryId: string;
  readonly estimated: number;
}

/** L13 candidates: succeeded job, ingested snapshot, entry still `reserved`. */
export async function l13Candidates(db: Db, provider: SearchProviderId, periodKey: string): Promise<SweepCandidate[]> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const rows = await query<{ entry_id: string; units_estimated: number }>(
    db,
    "L13-select",
    `SELECT l.entry_id, l.units_estimated FROM budget_ledger l
     WHERE l.provider = ?1 AND l.period_key = ?2 AND l.kind = 'reservation' AND l.state = 'reserved'
       AND l.snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id WHERE j.status = 'succeeded' AND s.status = 'ingested')
     ORDER BY l.created_at, l.entry_id LIMIT ?3`,
    [provider, periodKey, MAX_SWEEP_RECONCILES_PER_RUN],
  );
  return rows.map((r) => ({ entryId: r.entry_id, estimated: r.units_estimated }));
}

/** L12b candidates: failed/canceled job, ingested snapshot, entry still `reserved` (the hole between L12 and L13). */
export async function l12bCandidates(db: Db, provider: SearchProviderId, periodKey: string): Promise<SweepCandidate[]> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const rows = await query<{ entry_id: string; units_estimated: number }>(
    db,
    "L12b-select",
    `SELECT l.entry_id, l.units_estimated FROM budget_ledger l
     WHERE l.provider = ?1 AND l.period_key = ?2 AND l.kind = 'reservation' AND l.state = 'reserved'
       AND l.snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id WHERE j.status IN ('failed','canceled') AND s.status = 'ingested')
     ORDER BY l.created_at, l.entry_id LIMIT ?3`,
    [provider, periodKey, MAX_SWEEP_RECONCILES_PER_RUN],
  );
  return rows.map((r) => ({ entryId: r.entry_id, estimated: r.units_estimated }));
}

/** L13 for one entry: guarded by state = 'reserved' and the succeeded/ingested predicate; `reason` must be `dc:<class>`. */
export async function l13ReconcileOne(db: Db, k: EntryKey, now: number, reason: string): Promise<boolean> {
  checkEntry(k);
  const rows = await query<{ entry_id: string }>(
    db,
    "L13",
    `UPDATE budget_ledger
     SET state = 'reconciled', units_consumed = (SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id),
         units_reserved = 0, units_uncertain = 0, reason = ?5, updated_at = ?4
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND kind = 'reservation' AND state = 'reserved'
       AND snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id WHERE j.status = 'succeeded' AND s.status = 'ingested')
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, checkNonNeg("now", now), checkClassToken(reason)],
  );
  return rows.length > 0;
}

/** L12b for one entry: same effect as L13 but for a failed/canceled job whose snapshot was ingested; `reason` must be `dc:<class>`. */
export async function l12bReconcileOne(db: Db, k: EntryKey, now: number, reason: string): Promise<boolean> {
  checkEntry(k);
  const rows = await query<{ entry_id: string }>(
    db,
    "L12b",
    `UPDATE budget_ledger
     SET state = 'reconciled', units_consumed = (SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id),
         units_reserved = 0, units_uncertain = 0, reason = ?5, updated_at = ?4
     WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND kind = 'reservation' AND state = 'reserved'
       AND snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id WHERE j.status IN ('failed','canceled') AND s.status = 'ingested')
     RETURNING entry_id`,
    [k.provider, k.periodKey, k.entryId, checkNonNeg("now", now), checkClassToken(reason)],
  );
  return rows.length > 0;
}

async function reconcileCandidates(
  db: Db,
  provider: SearchProviderId,
  periodKey: string,
  now: number,
  candidates: readonly SweepCandidate[],
  one: (db: Db, k: EntryKey, now: number, reason: string) => Promise<boolean>,
): Promise<string[]> {
  const done: string[] = [];
  for (const c of candidates) {
    // delivered count comes from the snapshot row itself; unreadable evidence classifies as ambiguous_empty (never healthy)
    const row = await readEvidenceRow(db, c.entryId); // the only evidence read for this entry
    const cls = classifyRow(row, row === null ? null : row.deliveredUnits, c.estimated);
    if (await one(db, { provider, periodKey, entryId: c.entryId }, now, cls)) done.push(c.entryId);
  }
  return done;
}

export interface SweepResult {
  readonly orphansReleased: readonly string[];
  readonly held: readonly string[];
  /** L13: succeeded job. */
  readonly reconciled: readonly string[];
  /** L12b: failed/canceled job whose snapshot was ingested. */
  readonly reconciledAfterFailedJob: readonly string[];
}

/** 5-minute sweeper ledger work: L11 + L5 (max 5), L12, L13, L12b, each a standalone statement. */
export async function sweepOrphansAndTerminal(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string): Promise<SweepResult> {
  const now = nowOf(ctx.clock);
  const orphansReleased = await releaseOrphans(ctx, provider, periodKey);
  const held = await l12HoldTerminalJobs(ctx.db, provider, periodKey, now);
  const reconciled = await reconcileCandidates(ctx.db, provider, periodKey, now, await l13Candidates(ctx.db, provider, periodKey), l13ReconcileOne);
  const reconciledAfterFailedJob = await reconcileCandidates(ctx.db, provider, periodKey, now, await l12bCandidates(ctx.db, provider, periodKey), l12bReconcileOne);
  return { orphansReleased, held, reconciled, reconciledAfterFailedJob };
}

// ---------------------------------------------------------------- L14

/**
 * Lowers the current period's ceiling (admin only). The new ceiling is computed with the domain `ceiling()`; the
 * statement itself refuses anything that is not strictly lower or above the allowance.
 */
export async function lowerCeiling(ctx: LedgerCtx, provider: SearchProviderId, periodKey: string, safetyMarginPct: number): Promise<boolean> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const pct = checkNonNeg("safetyMarginPct", safetyMarginPct);
  if (pct > 100) bad("safetyMarginPct must be 0..100");
  const s = await requirePeriod(ctx, provider, periodKey);
  const newCeiling = computeCeiling(s.period.allowance, pct);
  return (
    (await exec(
      ctx.db,
      "L14",
      "UPDATE budget_periods SET safety_margin_pct = ?3, ceiling = ?4 WHERE provider = ?1 AND period_key = ?2 AND ?4 < ceiling AND ?4 <= allowance",
      [provider, periodKey, pct, newCeiling],
    )) > 0
  );
}

// ---------------------------------------------------------------- drift read

/**
 * Reconciled reservation entries of a provider, newest first (kind = 'reservation' AND state = 'reconciled'), bound to
 * at most 20 rows, for the drift policy. A D1 error throws DbError (never "no samples").
 */
export async function readRecentReconciled(db: Db, provider: SearchProviderId, limit: number): Promise<ReconciledSample[]> {
  checkProvider(provider);
  const n = checkPos("limit", limit);
  const bound = Math.min(n, MAX_RECONCILED_SAMPLES);
  const rows = await query<{ entry_id: string; units_estimated: number; units_consumed: number; reason: string | null; updated_at: number }>(
    db,
    "recent-reconciled",
    `SELECT entry_id, units_estimated, units_consumed, reason, updated_at
     FROM budget_ledger
     WHERE provider = ?1 AND kind = 'reservation' AND state = 'reconciled'
     ORDER BY updated_at DESC, entry_id DESC LIMIT ?2`,
    [provider, bound],
  );
  return rows.map((r) => ({
    entryId: r.entry_id,
    unitsEstimated: r.units_estimated,
    unitsConsumed: r.units_consumed,
    reason: r.reason ?? null,
    updatedAt: r.updated_at as EpochMs,
  }));
}

/** Same as readRecentReconciled but restricted to one period (PK-prefix served); drift never mixes periods. */
export async function readRecentReconciledInPeriod(db: Db, provider: SearchProviderId, periodKey: string, limit: number): Promise<ReconciledSample[]> {
  checkProvider(provider);
  checkPeriodKey(periodKey);
  const bound = Math.min(checkPos("limit", limit), MAX_RECONCILED_SAMPLES);
  const rows = await query<{ entry_id: string; units_estimated: number; units_consumed: number; reason: string | null; updated_at: number }>(
    db,
    "recent-reconciled-period",
    `SELECT entry_id, units_estimated, units_consumed, reason, updated_at
     FROM budget_ledger
     WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation' AND state = 'reconciled'
     ORDER BY updated_at DESC, entry_id DESC LIMIT ?3`,
    [provider, periodKey, bound],
  );
  return rows.map((r) => ({
    entryId: r.entry_id,
    unitsEstimated: r.units_estimated,
    unitsConsumed: r.units_consumed,
    reason: r.reason ?? null,
    updatedAt: r.updated_at as EpochMs,
  }));
}
