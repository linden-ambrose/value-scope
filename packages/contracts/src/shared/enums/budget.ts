// Provider budget enums (data-contracts.md section 9; authoritative rules in provider-budget.md).
// 'low_demand' is a stale-serve reason only (provider-budget.md section 8.3).
export const CAPACITY_REASONS = ["allowance_exhausted", "headroom_reserved", "scraping_disabled", "period_boundary", "low_demand"] as const;
export type CapacityReason = (typeof CAPACITY_REASONS)[number];

export const USAGE_UNITS = ["delivered_record", "request"] as const;
export type UsageUnit = (typeof USAGE_UNITS)[number];

export const BUDGET_PERIOD_KINDS = ["month", "day"] as const;
export type BudgetPeriodKind = (typeof BUDGET_PERIOD_KINDS)[number];

export const LEDGER_ENTRY_KINDS = ["reservation", "seed", "manual_adjustment", "boundary_shadow"] as const;
export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

export const RUNTIME_FLAG_NAMES = ["scraping_enabled", "external_trip"] as const;
export type RuntimeFlagName = (typeof RUNTIME_FLAG_NAMES)[number];

export const LEDGER_ENTRY_STATES = ["reserved", "reconciled", "released", "uncertain_held", "expired_unresolved"] as const;
export type LedgerEntryState = (typeof LEDGER_ENTRY_STATES)[number];
