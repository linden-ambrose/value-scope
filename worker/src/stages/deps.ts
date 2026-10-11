// Injected dependencies shared by the trigger and ingest stages (M4 P4). Nothing here constructs a provider or a transport.
import type { Clock, Db } from "../db/core";
import type { RecordTriggeredOptions } from "../db/jobs";
import { autoTrip, holdUncertain, reconcile, type LedgerCtx } from "../db/ledger";
import type { ProviderSignal, SearchProvider } from "../internal/providers";
import type { ProviderLogger } from "../providers/http-types";
import { createD1RunStore, type RunStore } from "./run-store";

/** Ledger operations the stages call; injectable so tests can spy on ordering. Defaults are the db/ledger functions. */
export interface BudgetOps {
  readonly reconcile: typeof reconcile;
  readonly autoTrip: typeof autoTrip;
  readonly holdUncertain: typeof holdUncertain;
}

export interface StageDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly provider: SearchProvider;
  /** A ProviderConfig (providers/config.readProviderConfig). Anything else closes the live gate. */
  readonly config: unknown;
  readonly ledgerCtx: LedgerCtx;
  readonly logger: ProviderLogger;
  readonly signal: ProviderSignal;
  readonly budget?: Partial<BudgetOps>;
  readonly recordTriggeredOptions?: RecordTriggeredOptions;
}

export function budgetOps(deps: StageDeps): BudgetOps {
  return {
    reconcile: deps.budget?.reconcile ?? reconcile,
    autoTrip: deps.budget?.autoTrip ?? autoTrip,
    holdUncertain: deps.budget?.holdUncertain ?? holdUncertain,
  };
}

/** Upper bound for any provider-supplied retry delay (Retry-After) the stages pass on: 15 minutes. */
export const MAX_RETRY_DELAY_MS = 15 * 60_000;
export function clampDelay(ms: unknown, min: number): number {
  const v = typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(min, v));
}

/**
 * Re-binds every D1 user of one invocation (repositories, ledger context, run store) to `db` (the counting wrapper), so all
 * statements of the delivery are counted. The stages use deps.db for everything; deps.ledgerCtx.db is replaced.
 */
export function withDb(deps: StageDeps, db: Db): BoundDeps {
  return { ...deps, db, ledgerCtx: { ...deps.ledgerCtx, db }, runs: createD1RunStore(db, deps.clock) };
}

/** Deps of ONE invocation: db, ledger context and run store all go through the same counting wrapper (no injection). */
export interface BoundDeps extends StageDeps {
  readonly runs: RunStore;
}

export function runStore(deps: BoundDeps): RunStore {
  return deps.runs;
}

/** Logging must never break a stage. Only non-secret scalar fields are passed. */
export function safeLog(deps: StageDeps, event: string, fields: Readonly<Record<string, string | number | boolean | null>>): void {
  try {
    deps.logger.log(event, fields);
  } catch {
    /* logging is best effort */
  }
}

/** Short stable token from provider error codes (never a URL, message or secret). */
export function codeToken(v: unknown): string {
  return typeof v === "string" && /^[a-z0-9_]{1,40}$/.test(v) ? v : "unknown";
}
