// Freshness window (data-contracts.md section 12). SHARED type; policy values are INTERNAL.
export interface FreshnessWindow {
  readonly freshMs: number; // age <= freshMs  => 'fresh'
  readonly staleMs: number; // age <= staleMs  => 'stale'; otherwise 'expired'
}
