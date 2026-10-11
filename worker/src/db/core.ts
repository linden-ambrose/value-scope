// Shared D1 plumbing for the repository layer (M3). Overseer-owned: specialists import it, never edit it (list NEEDS).
// Rules: named operations only, bound parameters only, explicit column lists, no string-built SQL values, injected clock,
// rule B1 (a statement whose success gates another is its own call, never in the same db.batch).
import type { EpochMs } from "@valuescope/contracts";

export type Db = D1Database;

export interface Clock {
  now(): EpochMs;
}

/** D1 allows 100 bound parameters per statement (database-design.md section 1); chunk id lists well below it. */
export const MAX_IN_CHUNK = 90;

export function chunk<T>(items: readonly T[], size: number = MAX_IN_CHUNK): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError("chunk size must be a positive integer");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Repository failures are typed so callers can fail closed. A thrown D1 error is NEVER interpreted as "zero usage". */
export type DbErrorCode = "constraint" | "unavailable" | "invalid_input" | "corrupt_state";
export class DbError extends Error {
  readonly code: DbErrorCode;
  constructor(code: DbErrorCode, message: string) {
    super(message);
    this.name = "DbError";
    this.code = code;
  }
}

/** One reconciled-ledger row as read for drift evaluation (provider-budget.md section 10, domain/drift.ts). */
export interface ReconciledSample {
  readonly entryId: string;
  readonly unitsEstimated: number;
  readonly unitsConsumed: number;
  /** Closed vocabulary written by the reconcile (domain/drift.ts DELIVERY_CLASSES); null = unclassified (treated as ambiguous). */
  readonly reason: string | null;
  readonly updatedAt: EpochMs;
}
