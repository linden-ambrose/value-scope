// Ledger and budget internals (provider-budget.md section 5.2). INTERNAL.
import type {
  BudgetPeriodKind, CapacityReason, EpochMs, LedgerEntryKind, LedgerEntryState, SearchId, SnapshotId, UsageUnit,
} from "@valuescope/contracts";
import type { QueryClass, SearchProviderId } from "./enums";

export interface BudgetPeriod {
  readonly provider: SearchProviderId;
  readonly periodKey: string; // 'YYYY-MM' (month) or 'YYYY-MM-DD' (day)
  readonly periodKind: BudgetPeriodKind;
  readonly unit: UsageUnit;
  readonly allowance: number;
  readonly safetyMarginPct: number;
  readonly ceiling: number; // floor(allowance * (100 - safetyMarginPct) / 100)
  readonly tripped: boolean;
  readonly tripReason: string | null;
  readonly startsAt: EpochMs;
  readonly endsAt: EpochMs;
}

export interface LedgerEntry {
  readonly provider: SearchProviderId;
  readonly periodKey: string;
  readonly entryId: string;
  readonly kind: LedgerEntryKind;
  readonly state: LedgerEntryState;
  readonly snapshotId: SnapshotId | null;
  readonly searchId: SearchId | null;
  readonly unitsEstimated: number; // immutable
  readonly unitsReserved: number;
  readonly unitsConsumed: number;
  readonly unitsUncertain: number;
  readonly unitsAdjust: number; // signed, manual_adjustment only
  readonly reason: string | null;
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
}

export interface BudgetSummary {
  readonly period: BudgetPeriod;
  readonly reserved: number;
  readonly consumed: number;
  readonly uncertain: number;
  readonly adjust: number;
  readonly used: number; // reserved + consumed + uncertain + adjust
  readonly remainingToCeiling: number;
  readonly usedFraction: number;
}

export interface ReserveRequest {
  readonly provider: SearchProviderId;
  readonly snapshotId: SnapshotId;
  readonly searchId: SearchId;
  readonly units: number;
  readonly queryClass: QueryClass;
  readonly now: EpochMs;
}
export type ReserveResult =
  | { readonly ok: true; readonly entryId: string }
  | { readonly ok: false; readonly reason: CapacityReason; readonly resetsAt: EpochMs };

export interface BudgetLedger {
  ensurePeriod(provider: SearchProviderId, now: EpochMs): Promise<BudgetPeriod>;
  summary(provider: SearchProviderId, periodKey: string): Promise<BudgetSummary>;
  reserve(req: ReserveRequest): Promise<ReserveResult>;
  reconcile(entryId: string, actualUnits: number): Promise<{ changed: boolean; drift: number }>;
  release(entryId: string, reason: string): Promise<boolean>;
  holdUncertain(entryId: string, reason: string, seenUnits?: number): Promise<boolean>;
  resolveUncertain(entryId: string, outcome: { consumed: number } | "released"): Promise<boolean>;
  seed(periodKey: string, consumedExternally: number, note: string): Promise<void>;
  manualReconcile(periodKey: string, authoritativeConsumed: number): Promise<void>;
}
