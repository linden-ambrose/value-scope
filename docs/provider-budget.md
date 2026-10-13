# Provider budget, usage ledger, and temporary-provider strategy

Status: DESIGN ONLY, authoritative for every budget rule. The other documents reference this one and do not duplicate it: [architecture.md](architecture.md), [data-contracts.md](data-contracts.md) (enums and error codes), [queue-lifecycle.md](queue-lifecycle.md) (where the ledger steps sit in the flow), [database-design.md](database-design.md) (DDL), [nutrition-normalization.md](nutrition-normalization.md), [implementation-plan.md](implementation-plan.md) (gates and milestones). `UNVERIFIED (Un)` refers to the registry in [architecture.md section 14](architecture.md#14-unverified-registry-and-recommended-checks).

## 1. Binding MVP decisions (user)

1. Use ONLY Bright Data's free monthly allowance: 5,000 delivered records per month. No paid usage, no overages.
2. There is no daily trigger cap. The budget unit is the DELIVERED RECORD per calendar month (UTC), not the trigger or the search.
3. Default 1 Amazon results page per search. The maximum is configurable; MVP recommendation: 3 (`MAX_PAGES`).
4. Cache aggressively to conserve the allowance.
5. Stop new Bright Data requests before the monthly allowance could be exceeded.
6. Keep serving cached results when the allowance is exhausted.
7. Bright Data is a TEMPORARY provider. When official Amazon API access exists, the app switches provider by changing adapters and configuration only: no change to public API contracts, ranking logic, queue lifecycle stages, or the ledger. The official Amazon API is NOT assumed to provide nutrition labels. A label-extraction provider may later supplement USDA and Open Food Facts (section 15).

## 2. Verified facts (verified 2026-10-09 by the Overseer from official Bright Data pages)

Sources: `docs.brightdata.com/general/account/billing-and-pricing/free-tier`; `brightdata.com/products/web-scraper/amazon`; `brightdata.com/pricing/web-scraper`.

| # | Fact (verified 2026-10-09) |
|---|---|
| V1 | Free tier = 5,000 credits per month; ONE shared pool across Web Unlocker API, SERP API, Web Scraper API, Scraper Studio and Browser API (proxy products excluded) |
| V2 | The Web Scraper API costs 1 credit per DELIVERED record (FAQ wording "one delivered record") |
| V3 | Credits reset to 5,000 on the 1st of each month; unused credits are forfeited (no rollover) |
| V4 | Exhaustion on an UNFUNDED account: requests return an error and the account is prompted to add funds (a hard stop, no surprise bill). On a FUNDED account (deposited balance) usage moves to the deposited balance at pay-as-you-go rates with no interruption (reference only: $1.5 per 1,000 records PAYG; Scale plan $499/month for 384,000 records). Adding a card is "a verification step only"; auto-recharge is optional and triggers when the balance drops below 85 percent of the configured amount |
| V5 | NOT eligible for the free tier: accounts on pre-commit (subscription) plans or custom PAYG pricing. Upgrading to pre-commit ends the recurring monthly free credits |
| V6 | The pricing page says "Only pay for what's successfully delivered... no charges for failed deliveries"; the free-tier page is silent on failed-record charging; empty results are not addressed |
| V7 | The Amazon Scraper API page lists "Amazon products - Collects products by specific keywords" (our dataset `gd_lwdb4vjm1ehb499uxs`) and says the free credits are usable on the Amazon Scraper API |
| V8 | The pricing page describes a spend control for PAYG (funded) accounts only; nothing verified applies to an unfunded free-tier account |

Statements from the same pages that are NOT in the verified list and are therefore UNVERIFIED (U32): that no payment card is required to start, that the Amazon Scraper API has "no specific usage limits", that a call may carry up to 5,000 target URLs, that a "Set monthly spend limits" control exists (PAYG), and that a zone-level daily "Usage spent limit" (suspends the zone, evaluated every 15 minutes so it can overshoot) applies to zone-based products and possibly to the Web Scraper API. None of the design depends on them being true.

Observed in the prototype cache (relayed by the Overseer; not independently verified by me): one results page is about 62 to 69 delivered records (69, 62, 62 over a 3-page scrape).

PAYG and Scale-plan prices (V4) are REFERENCE ONLY. This MVP never enters paid usage, so no cost model in these documents uses them.

UNVERIFIED items specific to this budget (registered in architecture.md section 14 with checks): U21 account tier and balance, U22 reset timezone, U23 charging of failed/empty/partial deliveries, U24 whether sponsored/banner/duplicate records count, U25 a per-input record cap, U26 a usage/remaining-credits endpoint, U27 scraper-level spend limits, U28 credit-versus-record mapping, U29 credits already consumed this month, U30 Creators API quotas and units, U31 label-extraction inputs, rights and cost, U32 the unlisted page statements above.

## 3. Capacity arithmetic and what it means

Definitions: allowance A = 5,000 (`BUDGET_ALLOWANCE`); safety margin m = 10 percent (`BUDGET_SAFETY_MARGIN_PCT`: the pool is shared with manual and prototype use, and the per-search count is an estimate); usable ceiling C = floor(A x (100 - m) / 100) = floor(5,000 x 0.9) = **4,500**.

Cold searches per month = floor(C / (pagesRequested x records per page)) when the ledger is charged the actual delivered count.

| Records per page | 1 page | 2 pages | 3 pages | 5 pages |
|---|---|---|---|---|
| 62 (observed low) | 4,500 / 62 = **72** | 36 | 24 | 14 |
| 69 (observed high) | 4,500 / 69 = **65** | 32 | 21 (4,500 / 207 = 21.7) | 13 |
| 80 (reservation estimate) | 4,500 / 80 = **56** | 28 | 18 | 11 |
| 69 with no margin (A = 5,000) | 5,000 / 69 = **72** | 36 | 24 | 14 |

Observed 3-page scrape: 69 + 62 + 62 = 193 records, so 4,500 / 193 = **23** cold 3-page searches per month (5,000 / 193 = 25 without margin).

State it plainly: **the allowance, not Cloudflare, is the binding constraint.** The MVP can afford roughly 55 to 72 cold 1-page searches per MONTH, about two per day on average, and NO fixed searches-per-day number is imposed (the earlier "30 per day" cap is removed; pacing is an optional, derived, default-off feature, section 16). Consequences for the product:

- Cache hits are the product; cold searches are a scarce resource. Search results live for days, not hours (section 8).
- A broad public free-text search box cannot be served from a 5,000-record pool. Popular-query curation matters: an admin seeds a list of high-value queries (protein bars, whey protein, greek yogurt, ...), and public users mostly read cached results. Uncached public queries are accepted only while headroom lasts, and a share of headroom is reserved for repeat and curated queries (section 8.4).
- First-time public queries are restricted to **1 page** (`PUBLIC_NEW_PAGES`); only `curated` queries and refreshes of an already cached key may use up to `MAX_PAGES`. A public request for `pages > 1` on a new key gets `invalid_request` (details: "pages above 1 are not available for new queries").
- Multi-page is expensive and cumulative: the keyword scraper exposes `pages_to_search` only (verified), so "page 2" means scraping pages 1 and 2 again (about 138 records, not 62 to 69). "Load more" therefore costs the full N-page price; keep `MAX_PAGES` at 3 for the MVP and do not sell it as incremental.
- When the allowance is used up, the app keeps serving every cached result (labelled fresh, stale or expired) and refuses uncached queries with `search_capacity_reached` until the next UTC month starts (section 8.5).

## 4. Configuration (names only; Worker `vars`, none secret)

| Name | Default | Meaning |
|---|---|---|
| `SCRAPING_ENABLED` | `false` | master switch in config; must be true AND the runtime flag (section 10) must be on for any new trigger. Default OFF until the pre-live gate (section 12) passes |
| `BUDGET_ALLOWANCE` | 5000 | provider units per period (Bright Data free tier) |
| `BUDGET_SAFETY_MARGIN_PCT` | 10 | percent of the allowance never planned for |
| `RECORDS_PER_PAGE_ESTIMATE` | 80 | reservation per page; section 5.1 |
| `MAX_PAGES` | 3 | maximum `pages` accepted by `POST /api/searches` (1..5 possible) |
| `OPEN_SHARE_NEW_PCT` / `OPEN_SHARE_REPEAT_PCT` | 70 / 90 | integer percent of the ceiling usable by first-time public queries / repeat queries; curated queries may use 100. The app computes the integer limit `floor(ceiling x pct / 100)` and binds it to the SQL (no floats in SQL) |
| `PUBLIC_NEW_PAGES` | 1 | first-time public queries are restricted to this many pages (1); only `curated` queries and refreshes of an existing key may use up to `MAX_PAGES` |
| `REFRESH_MIN_REQUESTS_NORMAL` / `REFRESH_MIN_REQUESTS_LOW` | 3 / 10 | requests since the last scrape needed to refresh a stale list when headroom is normal / low |
| `LOW_HEADROOM_USED_FRACTION` | 0.80 | above this used fraction the stricter refresh rule applies |
| `BOUNDARY_GUARD_MIN` | 30 | no new triggers within this many minutes before or after the UTC month boundary |
| `UNCERTAIN_TRIP_PCT` | 10 | auto-trip when uncertain_held units of the OPEN period exceed this percent of the allowance (evaluated per period) |
| `BOUNDARY_SHADOW_WINDOW_MIN` | 120 | only scrapes triggered/requested this long before the boundary and still non-terminal are mirrored into the new period |
| `BOUNDARY_SHADOW_TTL_H` | 24 | a boundary shadow auto-expires after this many hours |
| `DAILY_IP_SEARCH_LIMIT` | 10 | job creations per client (IPv4 or IPv6 /64) per UTC day. **An availability/abuse control only, NOT a spend cap**; spend is limited solely by the monthly ledger. Listed as a user decision (implementation-plan.md section 7) so you can confirm it does not conflict with removing the arbitrary daily cap |
| `DRIFT_TRIP_PCT` | 25 | per-sample anomaly threshold: a reconciled snapshot whose |delivered - estimated| / estimated exceeds this percent is anomalous; >= 4 of the 5 newest evaluable samples trip (section 10) |
| `PACING_ENABLED` | `false` | optional pacing derived from headroom (section 16) |

Changing `BUDGET_ALLOWANCE` or `BUDGET_SAFETY_MARGIN_PCT` mid-month: **the new values apply from the next period only** (L1 reads the configuration when it creates the period row; `INSERT OR IGNORE` never rewrites an existing row). The one exception is an explicit, admin-only, LOWER-only statement (L14, section 5.3) used to tighten the ceiling of the current period; raising a ceiling mid-month is not supported (wait for the next period or use `seed` to account for outside use).

## 5. The ledger

### 5.1 Model

- Period: `period_key` = `YYYY-MM` in UTC (assumption; the provider's reset timezone is UNVERIFIED, U22, hence the boundary guard in section 11). One `budget_periods` row per `(provider, period_key)`.
- Truth: `budget_ledger` entries only. The buckets are computed by `SUM` over the (at most a few hundred) entries of a period; there are no stored counters that could drift from the entries. The reserve statement is a single atomic `INSERT ... SELECT ... WHERE` that checks the sums, so check-and-reserve cannot race (D1 serialises writes; atomicity of a single statement is standard SQLite behaviour).
- Buckets per entry (all >= 0 except the manual adjustment): `units_reserved` (held for a scrape not yet delivered), `units_consumed` (delivered and counted), `units_uncertain` (assumed consumed, outcome unknown), `units_adjust` (signed, only `kind = 'manual_adjustment'`). `units_estimated` is the immutable original reservation.
- **Used** of a period = SUM(`units_reserved` + `units_consumed` + `units_uncertain` + `units_adjust`). A trigger is allowed only if `used + reservation <= limit`, where `limit` is `ceiling` times the share of the query class (section 8.4).

Entry kinds and states (enums in data-contracts.md section 15):

- `LedgerEntryKind`: `reservation` (one per snapshot, entry id = the internal `snapshot_id`), `seed` (opening balance for consumption outside the app), `manual_adjustment` (authoritative reconciliation), `boundary_shadow` (mirror in the next period for a job that straddles the boundary).
- `LedgerEntryState`: `reserved`, `reconciled`, `released`, `uncertain_held`, `expired_unresolved` (terminal: the entry was still unresolved when its period closed; kept for audit and for drift/auto-trip reporting of the CLOSED period only, it holds no units against any ceiling, section 11).

```
                    reserve (L3)
   (none) ───────────────────────────► reserved
                                         │
        ┌───────────────┬────────────────┼───────────────────────────┐
        │ delivered     │ proven not     │ outcome unknown / failed / │
        │ count known   │ accepted       │ canceled / partial         │
        ▼ (L4)          ▼ (L5)           ▼ (L6)                       │
   reconciled        released        uncertain_held ──── resolve (L7) ──► reconciled
        ▲                                   │                              (units_consumed = N)
        └───────────────────────────────────┘──── resolve (L7) ──────────► released

   reserved | uncertain_held ── period close (L9b) ──► expired_unresolved   (terminal; audit only, L7b may record a late figure)
```

An entry is NEVER left in `reserved` after its job is terminal (until its period closes, when any still-unresolved entry becomes `expired_unresolved`): the sweeper moves it to `uncertain_held` (L12) or reconciles it (L13) or, if no snapshot row exists, releases it (L11 + L5). `seed` and `manual_adjustment` entries are created directly in state `reconciled`. Transitions are guarded by `WHERE state = ...`, so a replayed or duplicate step changes zero rows and cannot double-count.

### 5.2 TypeScript types (INTERNAL; enum unions are defined in data-contracts.md section 9)

```ts
export interface BudgetPeriod {
  readonly provider: SearchProviderId;
  readonly periodKey: string;                    // 'YYYY-MM' (month) or 'YYYY-MM-DD' (day) per periodKind
  readonly periodKind: BudgetPeriodKind;
  readonly unit: UsageUnit;
  readonly allowance: number;
  readonly safetyMarginPct: number;
  readonly ceiling: number;                      // floor(allowance * (100 - safetyMarginPct) / 100)
  readonly tripped: boolean;
  readonly tripReason: string | null;
  readonly startsAt: EpochMs;                    // UTC start of the period
  readonly endsAt: EpochMs;                      // UTC start of the next period
}

export interface LedgerEntry {
  readonly provider: SearchProviderId;
  readonly periodKey: string;
  readonly entryId: string;                      // snapshot_id for 'reservation', 'seed:<n>', 'adj:<n>', 'shadow:<entryId>'
  readonly kind: LedgerEntryKind;
  readonly state: LedgerEntryState;
  readonly snapshotId: SnapshotId | null;
  readonly searchId: SearchId | null;
  readonly unitsEstimated: number;               // immutable
  readonly unitsReserved: number;
  readonly unitsConsumed: number;
  readonly unitsUncertain: number;
  readonly unitsAdjust: number;                  // signed, manual_adjustment only
  readonly reason: string | null;                // short machine reason, e.g. 'trigger_outcome_unknown'
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
}

export interface BudgetSummary {
  readonly period: BudgetPeriod;
  readonly reserved: number;
  readonly consumed: number;
  readonly uncertain: number;
  readonly adjust: number;
  readonly used: number;                         // reserved + consumed + uncertain + adjust
  readonly remainingToCeiling: number;           // max(0, ceiling - used)
  readonly usedFraction: number;                 // used / ceiling
}

export type QueryClass = 'public_new' | 'repeat' | 'curated';   // selects the share limit, section 8.4

export interface ReserveRequest {
  readonly provider: SearchProviderId;
  readonly snapshotId: SnapshotId;
  readonly searchId: SearchId;
  readonly units: number;                        // ProviderBudgetPolicy.estimate(req)
  readonly queryClass: QueryClass;
  readonly now: EpochMs;
}
export type ReserveResult =
  | { readonly ok: true; readonly entryId: string }
  | { readonly ok: false; readonly reason: CapacityReason; readonly resetsAt: EpochMs };

export interface BudgetLedger {   // implemented by db/ repositories; each method is ONE standalone statement (rule B1)
  ensurePeriod(provider: SearchProviderId, now: EpochMs): Promise<BudgetPeriod>;
  summary(provider: SearchProviderId, periodKey: string): Promise<BudgetSummary>;
  reserve(req: ReserveRequest): Promise<ReserveResult>;
  reconcile(entryId: string, actualUnits: number): Promise<{ changed: boolean; drift: number }>;
  release(entryId: string, reason: string): Promise<boolean>;
  holdUncertain(entryId: string, reason: string, seenUnits?: number): Promise<boolean>;
  resolveUncertain(entryId: string, outcome: { consumed: number } | 'released'): Promise<boolean>;
  seed(periodKey: string, consumedExternally: number, note: string): Promise<void>;
  manualReconcile(periodKey: string, authoritativeConsumed: number): Promise<void>;
}
```

DDL: [database-design.md section 3.7](database-design.md#37-provider-budget-ledger-and-runtime-flags).

### 5.3 Exact SQL (each statement is standalone; none shares a `db.batch` with a statement it gates)

**L1. Open the period (idempotent)**

```sql
INSERT OR IGNORE INTO budget_periods (provider, period_key, period_kind, unit, allowance, safety_margin_pct, ceiling,
                                      tripped, shadows_done, starts_at, ends_at, created_at)
VALUES (?1, ?2, 'month', 'delivered_record', ?3, ?4, ?5, 0, 0, ?6, ?7, ?8);   -- shadows_done = 0 until the boundary shadow pass (L9a + L9f) has run for this period   -- ceiling = floor(?3 * (100 - ?4) / 100) computed by the app
```

**L2. Summary (read)**

```sql
SELECT bp.ceiling, bp.allowance, bp.tripped, bp.ends_at,
       COALESCE(SUM(CASE WHEN l.state='reserved' THEN l.units_reserved END),0)       AS reserved,
       COALESCE(SUM(l.units_consumed),0)                                             AS consumed,
       COALESCE(SUM(l.units_uncertain),0)                                            AS uncertain,
       COALESCE(SUM(l.units_adjust),0)                                               AS adjust
FROM budget_periods bp
LEFT JOIN budget_ledger l ON l.provider = bp.provider AND l.period_key = bp.period_key
WHERE bp.provider = ?1 AND bp.period_key = ?2
GROUP BY bp.provider, bp.period_key;
```

**L3. Check-and-reserve (atomic; returns a row only if reserved)**

```sql
INSERT INTO budget_ledger (provider, period_key, entry_id, kind, state, snapshot_id, search_id,
                           units_estimated, units_reserved, units_consumed, units_uncertain, units_adjust, created_at, updated_at)
SELECT ?1, ?2, ?3, 'reservation', 'reserved', ?3, ?4, ?5, ?5, 0, 0, 0, ?6, ?6
WHERE EXISTS (
  SELECT 1 FROM budget_periods bp
  WHERE bp.provider = ?1 AND bp.period_key = ?2 AND bp.tripped = 0 AND bp.shadows_done = 1   -- refuse until the previous period's shadows exist (lazy path L9f)
    AND (SELECT COALESCE(SUM(l.units_reserved + l.units_consumed + l.units_uncertain + l.units_adjust), 0)
         FROM budget_ledger l WHERE l.provider = ?1 AND l.period_key = ?2) + ?5 <= ?7 AND ?7 <= bp.ceiling       -- ?7 = integer class limit computed by the app: floor(ceiling * pct / 100), pct 70 / 90 / 100; no floats in SQL
)
ON CONFLICT (provider, period_key, entry_id) DO NOTHING
RETURNING entry_id;
```

No row returned means either refused or already reserved for this snapshot (replay). The caller first reads the entry by `entry_id` (`SELECT state FROM budget_ledger WHERE provider=?1 AND period_key=?2 AND entry_id=?3`); an existing `reserved` entry is a successful earlier reserve. On a true refusal the caller runs L2 to classify: `tripped` -> `scraping_disabled`; `shadows_done = 0` -> run the lazy shadow pass (L9f) and retry once, else `period_boundary`; `used + units > ceiling` -> `allowance_exhausted`; otherwise (`used + units <= ceiling` but above the class share) -> `headroom_reserved`.

**L4. Reconcile (delivered count known)**

```sql
UPDATE budget_ledger
SET state = 'reconciled', units_consumed = ?4, units_reserved = 0, units_uncertain = 0, updated_at = ?5
WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state IN ('reserved','uncertain_held')
RETURNING units_estimated, units_consumed;     -- drift = units_consumed - units_estimated
```

**L5. Release (proven not accepted, or nothing delivered and proven)**

(M3: the statement also requires `NOT EXISTS (fetch_snapshots s WHERE s.snapshot_id = entry snapshot AND (s.provider_ref IS NOT NULL OR s.delivered_units > 0 OR s.status IN ('ready','ingested')))`: only an entry with no snapshot row, or whose snapshot has no ref, 0 delivered and is not `ready`/`ingested` (a `requested` or proven-rejected `failed` snapshot), can be released; `releaseReserved` is the `reserved`-only variant used by the rejected-trigger path.)

```sql
UPDATE budget_ledger SET state = 'released', units_reserved = 0, units_uncertain = 0, reason = ?4, updated_at = ?5
WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state IN ('reserved','uncertain_held') AND units_consumed = 0   -- a partial download (consumed > 0) is reconciled, never released
RETURNING entry_id;
```

**L6. Hold as uncertain (full, or partial after a partial download)**

```sql
UPDATE budget_ledger
SET state = 'uncertain_held',
    units_consumed  = CASE WHEN ?5 IS NULL THEN 0 ELSE ?5 END,                                 -- records actually seen, UNCAPPED (the delivered count wins over the estimate)
    units_uncertain = CASE WHEN ?5 IS NULL THEN units_reserved ELSE MAX(units_estimated - ?5, 0) END,
    units_reserved  = 0, reason = ?4, updated_at = ?6
WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'reserved'
RETURNING entry_id;
```

(`?5` is NULL for "hold everything". The records actually seen are recorded uncapped; if they exceed the estimate nothing remains uncertain and the ledger carries the higher true count. Under-counting is never allowed to win.)

**L7. Resolve an uncertain entry (manual or provider-usage reconciliation, or end of month)**

```sql
-- consumed N (N may be 0 when the provider reported zero delivered)
UPDATE budget_ledger SET state = 'reconciled', units_consumed = ?4, units_uncertain = 0, updated_at = ?5
WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'uncertain_held' RETURNING entry_id;
-- released (proven nothing was delivered and not charged)
UPDATE budget_ledger SET state = 'released', units_uncertain = 0, units_consumed = 0, updated_at = ?5
WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND state = 'uncertain_held' RETURNING entry_id;
```

**L7b. Late audit figure for a CLOSED period (admin late-ingest or finalize after the close)**

```sql
UPDATE budget_ledger SET units_consumed = ?4, reason = 'late_resolved_audit', updated_at = ?5
WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3 AND kind = 'reservation' AND state = 'expired_unresolved'
RETURNING entry_id;
```

This only annotates the closed period (for drift and audit reports). It never touches the current period. If the provider's Billing Overview shows that such a record was charged against the CURRENT month, the admin accounts for it explicitly with the manual path (L8 `seed` or `manual_adjustment` in the current period).

**L8. Seed the opening balance and enter an authoritative figure**

```sql
-- opening balance: consumption outside the app this month (prototype runs, manual tests, other products)
INSERT OR IGNORE INTO budget_ledger (provider, period_key, entry_id, kind, state, units_estimated, units_reserved, units_consumed,
                                     units_uncertain, units_adjust, reason, created_at, updated_at)
VALUES (?1, ?2, 'seed:' || ?3, 'seed', 'reconciled', 0, 0, ?4, 0, 0, ?5, ?6, ?6);
-- authoritative remaining credits from the provider's billing page: authoritativeConsumed = allowance - remaining.
-- Step 1: fold every uncertain entry into the authoritative figure (their units are now inside it)
UPDATE budget_ledger SET state = 'reconciled', units_uncertain = 0, updated_at = ?3
WHERE provider = ?1 AND period_key = ?2 AND state = 'uncertain_held';
-- Step 2 (separate statement): adjust so that SUM(consumed + adjust) over non-reserved entries equals the authoritative figure
INSERT INTO budget_ledger (provider, period_key, entry_id, kind, state, units_estimated, units_reserved, units_consumed,
                           units_uncertain, units_adjust, reason, created_at, updated_at)
SELECT ?1, ?2, 'adj:' || ?3, 'manual_adjustment', 'reconciled', 0, 0, 0, 0,
       ?4 - COALESCE((SELECT SUM(units_consumed + units_adjust) FROM budget_ledger WHERE provider=?1 AND period_key=?2 AND state <> 'reserved'), 0),
       'authoritative', ?3, ?3
WHERE true
ON CONFLICT (provider, period_key, entry_id) DO NOTHING;      -- ?3 doubles as the unique adjustment timestamp
```

**L9. Period close-out and boundary shadows (hourly sweeper around the month boundary)**

Rule: credits reset and are forfeited at the boundary (V3), so an entry created in the closing period consumed THAT period's credits and never the new period's, with ONE exception: a scrape whose delivery could still land after the boundary. Only those are mirrored into the new period, and the mirror auto-expires. Everything else unresolved is closed out with its period.

```sql
-- L9a. Shadow ONLY entries that could still be delivered after the boundary (run first; ?4 = the period that just ended,
--      ?2 = the new period, ?5 = boundary - BOUNDARY_SHADOW_WINDOW_MIN minutes, default 120)
INSERT OR IGNORE INTO budget_ledger (provider, period_key, entry_id, kind, state, snapshot_id, search_id, units_estimated,
                                     units_reserved, units_consumed, units_uncertain, units_adjust, reason, created_at, updated_at)
SELECT l.provider, ?2, 'shadow:' || l.entry_id, 'boundary_shadow', 'uncertain_held', l.snapshot_id, l.search_id, l.units_estimated,
       0, 0, l.units_reserved + l.units_uncertain, 0, 'period_boundary', ?3, ?3
FROM budget_ledger l JOIN fetch_snapshots s ON s.snapshot_id = l.snapshot_id
WHERE l.provider = ?1 AND l.period_key = ?4 AND l.kind = 'reservation' AND l.state IN ('reserved','uncertain_held')
  AND s.status IN ('requested','triggered')                       -- non-terminal or outcome unknown
  AND COALESCE(s.triggered_at, s.requested_at) >= ?5;              -- inside the window: minimum 90 min (job deadline 30 min + 2 x boundary guard 30 min); the default 120 min adds 30 min of slack

-- L9b. Close out the ending period (only at or after ends_at + BOUNDARY_GUARD_MIN, and only after L9a ran in the same sweep):
--      every remaining unresolved entry is closed; it holds no units against any ceiling afterwards
UPDATE budget_ledger
SET state = 'expired_unresolved', units_reserved = 0, units_uncertain = 0, reason = COALESCE(reason, 'period_closed'), updated_at = ?3
WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation' AND state IN ('reserved','uncertain_held');

-- L9c. Resolve shadows when their snapshot reaches a known state (?3 = now, ?4 = starts_at of the CURRENT period)
UPDATE budget_ledger                                               -- READY (or ingested) at/after the boundary: the provider has probably charged it, ingest or not
SET state = 'reconciled', units_uncertain = 0, updated_at = ?3,
    units_consumed = (SELECT COALESCE(NULLIF(s.delivered_units, 0), budget_ledger.units_estimated) FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id)
WHERE provider = ?1 AND period_key = ?2 AND kind = 'boundary_shadow' AND state = 'uncertain_held'
  AND snapshot_id IN (SELECT snapshot_id FROM fetch_snapshots WHERE status IN ('ready','ingested') AND ready_at >= ?4);
UPDATE budget_ledger                                               -- delivered BEFORE the boundary: that charge belongs to the closed period
SET state = 'released', units_uncertain = 0, updated_at = ?3
WHERE provider = ?1 AND period_key = ?2 AND kind = 'boundary_shadow' AND state = 'uncertain_held'
  AND snapshot_id IN (SELECT snapshot_id FROM fetch_snapshots WHERE status IN ('ready','ingested') AND ready_at < ?4);
-- failed/canceled shadows are deliberately NOT released here: whether a failed delivery is charged on the free tier is UNVERIFIED (U23),
-- and releasing would under-count if it is. They stay uncertain_held until the TTL (L9d) or an admin L7 'released'.

-- L9d. TTL expiry: ONLY shadows whose snapshot never reached ready (still requested/triggered) or ended failed/canceled, after BOUNDARY_SHADOW_TTL_H
UPDATE budget_ledger SET state = 'expired_unresolved', units_uncertain = 0, updated_at = ?3
WHERE provider = ?1 AND period_key = ?2 AND kind = 'boundary_shadow' AND state = 'uncertain_held' AND created_at <= ?3 - ?4   -- ?4 = TTL in ms
  AND snapshot_id IN (SELECT snapshot_id FROM fetch_snapshots WHERE status IN ('requested','triggered','failed','canceled')
                      AND NOT (ready_at IS NOT NULL AND ready_at >= ?5));   -- ?5 = starts_at of the current period (M3: a failed/canceled snapshot that was ready after the boundary stays held)
-- a shadow whose snapshot is ready/ingested with ready_at >= starts_at is NEVER expired: L9c converts it to reconciled first.

-- L9e. Late post-boundary deliveries (hourly late check; closes the window hole): any snapshot that is ready/ingested with ready_at >= the current period's
--      starts_at and whose reservation lives in an EARLIER period, with no shadow yet, is counted in the current period (conservative)
INSERT OR IGNORE INTO budget_ledger (provider, period_key, entry_id, kind, state, snapshot_id, search_id, units_estimated,
                                     units_reserved, units_consumed, units_uncertain, units_adjust, reason, created_at, updated_at)
SELECT l.provider, ?2, 'shadow:' || l.entry_id, 'boundary_shadow', 'reconciled', l.snapshot_id, l.search_id, l.units_estimated,
       0, COALESCE(NULLIF(s.delivered_units, 0), l.units_estimated), 0, 0, 'late_post_boundary_delivery', ?3, ?3
FROM budget_ledger l JOIN fetch_snapshots s ON s.snapshot_id = l.snapshot_id
WHERE l.provider = ?1 AND l.period_key < ?2 AND l.kind = 'reservation' AND l.state IN ('reserved','uncertain_held','expired_unresolved')
  AND s.status IN ('ready','ingested') AND s.ready_at >= ?4;      -- ?2 = current period, ?4 = its starts_at

-- L9f. Lazy shadow pass (first trigger of a new period, idempotent): run L9a for the previous period, then mark the period
UPDATE budget_periods SET shadows_done = 1 WHERE provider = ?1 AND period_key = ?2 AND shadows_done = 0 AND starts_at <= ?3;   -- ?3 = now (epoch ms): never mark a period done before its boundary, even if the hourly sweeper opened the row early
```

The hourly sweeper runs the same pass, but a late or dead sweeper no longer matters: L3 refuses while `shadows_done = 0`, and the consumer that finds `shadows_done = 0` runs L9a (previous period = `?4`, window start computed from the current period's `starts_at`) followed by L9f before reserving. The very first period ever has nothing to shadow and is marked done by the same path.

Bounds: L9a shadows only scrapes triggered inside the 120-minute window before the boundary and still non-terminal at it; a shadow ends when its snapshot is known (L9c) or, if it never reaches ready, after 24 hours (L9d). L9e additionally counts, in the current period, any older scrape that is later observed ready after the boundary, so the window is an optimisation and not a hole. Because triggers are forbidden within 30 minutes of the boundary and a job lives at most 30 minutes, the normal number of shadows is 0 or 1 (one 80-unit reservation). The new month therefore loses at most a few reservations for at most 24 hours; no capacity is lost permanently. Which month Bright Data bills a record that is delivered across the boundary is UNVERIFIED (U22/U23); L9c/L9e count a post-boundary delivery in the new period (conservative: over-counting is fail-safe) and the closed period keeps its own audit entry. Residual (U22/U23): a scrape that never becomes visible to us as ready within 24 hours (never polled to ready, provider silent) and is later charged to the new month is not counted; the manual reconcile (L8) against the Billing Overview closes that gap.

**L10. Trip / untrip**

```sql
-- ledger-derived trips (uncertain too high, drift, used >= allowance) are PER PERIOD and end with it
UPDATE budget_periods SET tripped = 1, trip_reason = ?3 WHERE provider = ?1 AND period_key = ?2 AND tripped = 0;
UPDATE budget_periods SET tripped = 0, trip_reason = NULL WHERE provider = ?1 AND period_key = ?2;     -- admin only
-- NON-ledger trips (unexpected non-zero balance / funded account, admin kill, credential problem) must survive the rollover:
-- they live in runtime_flags, not in the period row
UPDATE runtime_flags SET value = 1, reason = ?1, updated_at = ?2 WHERE flag = 'external_trip';
UPDATE runtime_flags SET value = 0, reason = NULL, updated_at = ?2 WHERE flag = 'external_trip';        -- admin only
```

The effective switch is `SCRAPING_ENABLED` AND `scraping_enabled = 1` AND `external_trip = 0` AND the current period `tripped = 0`; a new period starts with `tripped = 0` for ledger reasons only, while `external_trip` persists until an admin clears it.

**L11. Sweeper selects for orphaned reservations**

```sql
SELECT l.entry_id, l.state, s.status AS snapshot_status, s.provider_ref
FROM budget_ledger l LEFT JOIN fetch_snapshots s ON s.snapshot_id = l.snapshot_id
WHERE l.provider = ?1 AND l.period_key = ?2 AND l.kind = 'reservation' AND l.state = 'reserved' AND l.updated_at < ?3
  AND s.snapshot_id IS NULL                      -- an ORPHAN has no snapshot row (M3: without this, five old entries with live snapshots could starve real orphans)
ORDER BY l.created_at, l.entry_id LIMIT 5;       -- at most 5 orphan releases (L5, guarded by NOT EXISTS (fetch_snapshots)) per sweeper run; the remainder waits for the next tick
```

**L12. Never leave `reserved` after the job is terminal (sweeper)**

```sql
UPDATE budget_ledger
SET state = 'uncertain_held',
    units_consumed  = COALESCE((SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id), 0),   -- delivered count wins, uncapped
    units_uncertain = MAX(units_reserved - COALESCE((SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id), 0), 0),
    units_reserved  = 0, reason = 'job_terminal_unreconciled', updated_at = ?3
WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation' AND state = 'reserved'
  AND snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id
                      WHERE j.status IN ('failed','canceled') AND s.status <> 'ingested')
RETURNING entry_id;
```

(L12 already folds `delivered_units` in: if records were ingested they are consumed; if more were delivered than estimated, consumed carries the higher true count and nothing stays uncertain. L13 uses `delivered_units` uncapped as well.) Entries whose snapshot row does not exist at all are orphans handled by L11 + L5 (released, because no provider call can have happened before the snapshot row).

**L12b. Failed/canceled job whose snapshot was fully `ingested` but whose entry is still `reserved` (M3 addition; neither L12 nor L13 matches this combination)**

Same statement shape as L13 with `j.status IN ('failed','canceled') AND s.status = 'ingested'`: the ingest completed, so `delivered_units` is known and the entry is reconciled with it (uncapped); it is classified like every reconcile (see section 10, delivery classes). Without L12b such an entry would stay `reserved` until the period close-out (over-counting only), violating "no outcome leaves an entry in `reserved` once its job is terminal". The sweeper evaluates L12b/L13 per entry (classification needs the snapshot evidence: 1 evidence read + 1 guarded update per entry), at most 3 reconciles per statement kind per run; worst case for the whole orphan/terminal sweep is 21 statements.

`L4` also writes the delivery class into `reason` (section 10, drift policy). The per-entry classification is ALWAYS derived from the persisted snapshot rows (never from caller-supplied evidence); a snapshot `delivered_units` that differs from the reconcile count is classed `incomplete`. A trip with several simultaneous reasons stores the comma-joined list (the period must always trip). `manualReconcile` is replay-safe: the fold is guarded by NOT EXISTS the `adj:<key>` entry, so a replay with the same key folds nothing new.

**L13. Reconcile a succeeded job whose entry is still `reserved` (crash between finalize and L4; sweeper)**

```sql
UPDATE budget_ledger
SET state = 'reconciled', units_consumed = (SELECT s.delivered_units FROM fetch_snapshots s WHERE s.snapshot_id = budget_ledger.snapshot_id),
    units_reserved = 0, units_uncertain = 0, updated_at = ?3
WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation' AND state = 'reserved'
  AND snapshot_id IN (SELECT s.snapshot_id FROM fetch_snapshots s JOIN jobs j ON j.job_id = s.job_id WHERE j.status = 'succeeded' AND s.status = 'ingested')
RETURNING entry_id;
```

**L14. Lower the current period's ceiling (admin only; raising is not supported)**

```sql
UPDATE budget_periods SET safety_margin_pct = ?3, ceiling = ?4
WHERE provider = ?1 AND period_key = ?2 AND ?4 < ceiling AND ?4 <= allowance;
```

Statements used per flow, counted against the Free limit of 50 queries per invocation: trigger delivery = L1 (once per period, then cached in memory only within the invocation) + entry read 1 + L3 1 (+ L2 on refusal) + snapshot batch 1-2 + ref update 1-3 = <= 10; reconcile at finalize = entry read 1 + evidence read 1 + L4 1 (+ `autoTrip`: period summary 1 + reconciled-sample read 1 + a trip UPDATE when it fires) + shadow release 1 = 4 to 7; failure paths = 1 to 2 plus the shadow-release follow-up (1); sweeper ledger work per run: 5-minute sweeper <= 21 ledger statements in the worst case (L11 select 1, up to 5 L5, L12 1, L13 select 1 + 3 x 2, L12b select 1 + 3 x 2; about 36 in total with the other sweeper work, still under 50), hourly sweeper about 15 (L9a to L9f, L7b follow-ups, the late check), as counted in database-design.md section 5.2; a normal run touches 0 to 2 rows. All fit alongside the flows in database-design.md section 5.2.

### 5.4 Consolidated outcome table (authoritative; queue-lifecycle.md, database-design.md and the plan reference it)

Every outcome after the reservation, and the ledger effect. "Hold" = `uncertain_held` with the full estimate unless stated. No outcome leaves an entry in `reserved` once its job is terminal.

| # | Outcome | Ledger effect | Statement | Later resolution |
|---|---|---|---|---|
| 1 | Refused by the ledger (no entry created) | none | L3 returns no row | n/a |
| 2 | Orphan: reservation made, no `fetch_snapshots` row (crash before the snapshot batch) | release (no provider call can have happened) | L11 + L5 after 10 min | n/a |
| 3 | `requested` snapshot row, no ref (crash/timeout around the call, 5xx, ref-storage failure) | hold (`trigger_outcome_unknown`) | L6 | admin L7 / manual reconcile; audit-only once the period closes |
| 4 | HTTP 429 or 4xx before acceptance | release | L5 | n/a |
| 5 | Poll: snapshot `failed` or `canceled` | hold (L6). M3 change: L5 REFUSES any snapshot that has a `provider_ref`, `delivered_units > 0` or status `ready`/`ingested` (a provider-accepted scrape can never be released by the sweeper/consumer path); a snapshot that failed while polling always has a ref (a ref-less `failed` snapshot is only the proven-rejected trigger of row 4), so even a provider-reported 0 delivered is resolved by the admin (L7 `released`) or the late check, never by L5; free-tier charging of failed deliveries is UNVERIFIED (U23) | L6 | L7 or hourly late check (U26) |
| 6 | Poll deadline exceeded, ref known, never became `ready` | hold (the snapshot may still complete and be charged) | L6 | hourly late check up to 24 h, then admin L7 |
| 7 | Snapshot `ready` but download fails (5xx/timeouts after retries, `download_failed`; or 404/410 snapshot gone) | hold the full estimate (the provider counted delivery at ready, assumed) | L6 | admin late-ingest within `provider_expires_at` (re-download, ingest, L4 on `uncertain_held`), or L7 |
| 8 | Partial download/ingest (some parts persisted, then failure) | consumed = `fetch_snapshots.delivered_units` so far, the rest of the estimate held | L6 with `seenUnits` | completing the ingest via late-ingest -> L4 with the total; or L7 |
| 9 | `payload_invalid` after the one re-download retry | hold the full estimate (delivery happened, content unusable) | L6 | admin L7 (consumed N from the Billing Overview, or the estimate) |
| 10 | `ingest_failed` (D1 errors, `max_attempts`, CPU) | as 8 (records seen consumed, rest held; full hold if none) | L6 | late-ingest from `records_ingested` -> L4; or L7 |
| 11 | Job deadline exceeded after `ready` | as 7/8 | L6 | as 7/8 |
| 12 | Admin cancel/abandon after the trigger | hold | L6 | L7 |
| 13 | Job terminal (`failed`/`canceled`) but the entry is still `reserved` (any bug or crash path) | move to `uncertain_held`, never leave `reserved` | **L12** (sweeper, every 5 min) | as the cause above |
| 14 | Job `succeeded` but the entry is still `reserved` (crash between finalize and reconcile) | reconcile with `fetch_snapshots.delivered_units` | **L13** (sweeper) | n/a |
| 15 | Success with records | consumed = delivered, remainder released; drift logged | L4 at finalize | n/a |
| 16 | Success with ZERO records delivered | consumed 0 (L4 with 0): the whole reservation is released. Caveat U23: whether an empty delivery is charged is unverified; if the Billing Overview later shows a drop, `manual_adjustment` corrects it, and a sustained mismatch trips the ledger | L4 | manual reconcile if the caveat bites |

How an `uncertain_held` entry is resolved: (a) admin **late-ingest**: re-download the snapshot (only with a stored `provider_ref`, while `now < provider_expires_at`), ingest it, then L4 turns the held entry into `reconciled` with the delivered count; (b) admin `POST /api/admin/budget/resolve` -> L7 (`consumed N` or `released`); (c) `POST /api/admin/budget/reconcile` (L8) folds all uncertain entries into the authoritative remaining-credits figure; (d) the hourly late check, when a usage/progress figure is exposed (U26); (e) period close: when the period ends, every entry still unresolved is closed out as `expired_unresolved` (L9b): it stays for audit and for the closed period's drift/trip reporting, holds no units against any ceiling, and requires no ongoing admin chore (resolving held entries is audit/reconciliation, not capacity recovery). Only a scrape that could still be delivered after the boundary gets a shadow in the new period, which auto-expires after 24 h (L9a, L9c, L9d). A late-ingest or finalize that arrives after the close annotates the closed entry only (L7b).

## 6. Reservation before scraping

Reservation units = `pagesRequested x RECORDS_PER_PAGE_ESTIMATE` (default **80**), or the provider record cap when one is verified and used (U25: if the trigger accepts a per-input record limit, reservation = min(estimate x pages, cap) and the cap is sent so delivered <= cap). Justification for 80: the one observed sample delivered 62 to 69 records per page; 80 is ~16 percent above the observed maximum to cover sponsored/banner variance and a sample of one (U24, U7). Cost of being conservative: a reservation holds 80 units only while the scrape is in flight, then the surplus is released at reconciliation, so conservatism affects concurrency headroom, not consumption. Example: with used = 4,430 a 1-page request reserves 80 -> 4,510 > 4,500, so it is refused even for `curated`, although the real cost (~69) would have fitted; that is the intended fail-closed margin. With used = 4,400 the same request is allowed for `curated` (4,480 <= 4,500) but refused for `repeat` (limit 4,050) and `public_new` (limit 3,150).

Trigger only if `used + reservation <= ceiling x share(queryClass)` (L3); otherwise fail closed: the job (or POST, section 8) reports the provider-agnostic `search_capacity_reached` with a `CapacityReason`; no provider name, no credit count, no Bright Data code reaches the public API.

## 7. Reconciliation after delivery

1. At the end of ingest (the final part), count the delivered records: `delivered = ` the number of ALL entries of the array the provider returned (pre-dedupe and including entries that are not objects, because the provider's unit is what we are charged for, V2; non-object entries are dropped from ingestion and logged separately) -- accumulated in `fetch_snapshots.delivered_units` by the guarded single-statement update of database-design.md H8 (`... WHERE parts_done = ?expected`, so a replayed part cannot double-add). The count comes from the downloaded snapshot; when the provider also exposes a usage/progress figure (U26), that figure takes precedence and a disagreement is logged.
2. L4 replaces the reservation: `units_consumed = delivered`, the unused remainder is released implicitly (`units_reserved = 0`). If `delivered > estimated` the ledger records the true (higher) number even if it passes the ceiling.
3. Drift = delivered - estimated = `units_consumed - units_estimated` (derived on read from the entry, not stored) and logged. Alert when `delivered > estimated` at all (under-estimate) and when the mean absolute drift of the last 5 reconciled snapshots exceeds `DRIFT_TRIP_PCT` (auto-trip, section 10). Auto-tune: after 5 reconciled snapshots the admin summary proposes `RECORDS_PER_PAGE_ESTIMATE = ceil(max observed per page x 1.1)`; raising it applies automatically (safe); lowering it requires an admin action.
4. Manual reconciliation: `POST /api/admin/budget/reconcile` with the remaining credits read from the provider's billing page (authoritative consumed = allowance - remaining; L8); `POST /api/admin/budget/seed` enters the opening balance for the month (consumption outside the app, e.g. the prototype's 193-record run, U29). Both are idempotent per operation: the admin supplies an `opId` (1-64 of `[A-Za-z0-9_-]`, e.g. the billing-page timestamp) and the ledger key is derived from it alone (entries `seed:<opId>` / `adj:<opId>` in the period), so a replay of the same `opId` changes nothing, the same figures under a new `opId` are a new operation (A-B-A reconciliations all apply), and a reused `opId` whose canonical request meaning differs is explicitly refused: the handler reads the entry first (one PK read) and compares a request digest (SHA-256, first 16 hex, over the sorted-key JSON of the validated body without `opId`, stored as the ledger reason prefix `d:<16hex>:`); same digest => `changed:false`, different or unverifiable digest => `400 invalid_request` with `details: [{field:'opId', problem:'reused_with_different_request'}]` and no write (the digest and note are never echoed). Reconcile stores the same digest in the `adj:<opId>` reason (`d:<digest>:authoritative`): an exact replay is `changed:false`, a reused `opId` with a different `remainingCredits` (or an entry with no stored digest) is refused with the same 400, and a concurrent loser of the insert race is re-checked the same way. Both are written to the ledger, never to code or config.

## 8. Cache-first behaviour and refresh policy

### 8.1 Lookup order for `POST /api/searches`

1. Validate and normalise the query (queue-lifecycle.md section 2; normalisation maximises hits: case, spacing, NFKC; the marketplace and page count are part of the key).
2. Active run for the key? -> return it; it reserves nothing (the partial unique index `uq_searches_active` makes the second identical request attach to the existing job).
3. Latest finished search for the key: classify age with `effectiveSearchWindow` at read time. Fresh -> return it. Stale or expired -> decide with section 8.3.
4. No search -> new query: go to the budget gate (section 6) if scraping is enabled and not exhausted; otherwise `search_capacity_reached` (section 8.5).

### 8.2 TTLs (replacing the earlier 24 h / 72 h defaults)

| Data | fresh | stale | expired | Rationale |
|---|---|---|---|---|
| Search result list | <= 7 d (the prototype's default of 168 h) | 7 d to 90 d | > 90 d | A scrape costs ~69 scarce records; weekly freshness is the compromise between price accuracy and ~65 scrapes per month |
| Offer price (per item) | <= 7 d | 7 d to 90 d | > 90 d | Same snapshot, same windows, so search-level and item-level freshness agree. Items older than the stale window become `unrankable: price_expired`; between 7 d and 90 d they rank with the `price_stale` warning and a visible `asOf` |
| Product metadata | <= 30 d | 30 d to 180 d | > 180 d | Only refreshed by scraping |
| Nutrition match | unchanged (90 d / 180 d) | | | Nutrition does not use the allowance |
| Empty search / empty page | <= 24 h | 24 h to 48 h | > 48 h | Empty results may still cost credits (U23); do not re-scrape quickly, but do not cache an empty forever |

A price-only refresh cannot be avoided or made cheaper: the provider delivers whole records per search, and the keyword scraper has no price-only mode (V7 lists keyword and URL scrapers only). Product-page (URL) scrapes would also cost 1 credit per record; they are not used. Therefore price freshness equals search freshness, and refreshing prices means re-running the search.

### 8.3 Refresh decision (stale or expired list that has a previous search)

`decideRefresh(ageState, usedFraction, requestsSinceScrape, curated)` returns `serve_cached` (default) or `refresh`:

| Headroom tier | usedFraction | Refresh a stale/expired list only if |
|---|---|---|
| Normal | < `LOW_HEADROOM_USED_FRACTION` (0.80) | `requestsSinceScrape >= REFRESH_MIN_REQUESTS_NORMAL` (3) or curated |
| Low | 0.80 to < 0.90 | `requestsSinceScrape >= REFRESH_MIN_REQUESTS_LOW` (10) or curated |
| Critical | >= 0.90 | curated only |
| Exhausted / tripped / disabled | reserve refused | never |

Otherwise the stale list is served, labelled (`freshness.state`, `asOf`, and `staleReason` naming why no refresh happened). `requestsSinceScrape` = `recent_queries.requests_since_scrape`, incremented by the throttled popularity upsert (so it counts distinct 10-minute demand windows with at least one request, and the thresholds 3 and 10 are in those units) and reset when a scrape for the key is reserved. `curated` = `recent_queries.curated` set by the admin seed endpoint. There is no prefetch: no scrape is ever triggered by a timer or sweeper (there is no prefetch flag; admin-seeded queries are run by an explicit admin action, one at a time, through the same gate).

### 8.4 Share limits (the earlier "30 percent reserved" reworked into a record share)

| Query class | Ceiling share (`limit`) | Applies to |
|---|---|---|
| `public_new` | `OPEN_SHARE_NEW_PCT` = 70 -> limit 3,150 of 4,500 (integer, bound by the app); pages restricted to 1 | uncached query from the public |
| `repeat` | `OPEN_SHARE_REPEAT_PCT` = 90 -> limit 4,050 | refresh of a stale list that meets the demand threshold |
| `curated` | 100 -> limit 4,500 | admin-seeded or admin-flagged query |

This reserves at least 1,350 units (~19 cold 1-page searches) for repeat and curated queries, which turns the availability attack (many distinct junk queries burning the pool) into a bounded loss: junk can consume at most the public_new share. Honest sizing: the public share is 3,150 records, i.e. about **45 junk 1-page searches** (3,150 / 69 = 45.7) exhaust it, and the per-client limit of 10 job creations per day is bypassed by distinct IPs or IPv6 /64 prefixes, so five clients can do it in one day. The share limit bounds the damage to the public share (the reserve of at least 1,350 units remains for repeat and curated queries) but does not prevent it. See section 13.

### 8.5 When the allowance is exhausted (or scraping is off/tripped/near the boundary)

- All cached results continue to be served, whatever their age, labelled `fresh`/`stale`/`expired` with `asOf`; an item-level `price_expired` demotion still applies beyond 90 d, but a search older than 90 d is still shown (labelled `expired`, `staleReason: 'allowance_exhausted'`) because showing old, clearly labelled data beats showing nothing.
- An uncached query returns HTTP 429 with `ApiErrorCode` `search_capacity_reached`, `retry.nextRetryAt` = the next period start (UTC, 1st of the month 00:00), `capacity.reason` and `capacity.suggestions` (up to 10 recent or popular completed searches, from `recent_queries` where `last_completed_at IS NOT NULL`, ordered by `request_count`). No Bright Data message, credit number or snapshot id is exposed.
- A stale refresh that is declined returns 200 with the previous search and `SearchSummary.capacity` set (no error).

## 9. Duplicate in-flight prevention and refresh collisions

- Same `search_key`, active run (`queued|fetching|enriching`): the second request attaches to the existing search; no reservation, no second trigger (partial unique index, queue-lifecycle.md section 3).
- A stale refresh and a brand-new request for the same key collide in that same index: whichever creates the row first owns the single job; the other attaches. The reservation is made by the consumer at trigger time, once per job, keyed by `snapshot_id`; a retried or duplicated delivery finds the existing entry (L3 conflict -> read) and does not reserve again.
- Different `pages` values are different keys and cost separate scrapes (a 1-page and a 2-page search of the same query both consume). The UI sends one fixed page count; superset reuse is not implemented, and the cost is stated rather than hidden (section 3).
- The ledger entry id is the internal `snapshot_id`; there is exactly one reservation per snapshot, and one snapshot per trigger attempt, so `trigger_attempts` (HTTP 429 retries) create at most 2 entries, the first released (L5) before the second reserves.

## 10. Scraping kill switch and auto-trip

- Effective switch = `SCRAPING_ENABLED` (config, default `false`) AND the runtime flag `scraping_enabled` in `runtime_flags` (D1, default 0 until the admin enables it after the pre-live gate) AND the runtime flag `external_trip = 0` AND `budget_periods.tripped = 0` for the current period. The runtime flags and `tripped` are read on EVERY trigger decision (a D1 read), so toggling needs no deploy.
- **Drift policy (M3 closeout, user-authorised; replaces the plain mean of rule (b)):**
  - *Persisted class.* Each reconcile writes its delivery class into `budget_ledger.reason` ONLY as the token `dc:<class>` with class in `delivered`, `legit_empty`, `ambiguous_empty`, `incomplete`, `provider_failure`. Every other writer of `reason` (holds, releases, trips, seed notes) neutralises a leading `dc:` to `x:`, so a hold/trip text can never decode as a class. NULL, a non-`dc:` value or an unknown class = unclassified = ANOMALOUS. No schema change.
  - *`legit_empty`* requires ALL of: delivered 0 and record count 0; snapshot `ingested` with every part ingested; provider reported ready; no `payload_invalid`; no unattributed records; and either `pages_requested = 1` with evidence `single_page_request` and page 1 `fetched_empty` (rule R2) or every page 1..N in `proven_empty_pages` with evidence `provider_page_field` (rule R6). A multi-page empty without R6 proof is ALWAYS `ambiguous_empty` (R3). The class is always derived from persisted snapshot rows, never from caller-supplied evidence; unknown evidence is never legitimate.
  - *Window and order.* Only the CURRENT period's reconciled `kind='reservation'` entries, ordered newest first (`updated_at` desc, `entry_id` desc); at most 20 rows are read (hard cap), so more than 15 interleaved legit empties in that window report `insufficient_samples` (known limit).
  - *Empty streak (`empty_streak`).* If the 5 newest reconciled entries are ALL `legit_empty` the period trips. The streak is evaluated on the raw newest-5 sequence (independent of the ratio denominator) and recomputed on every evaluation: any non-`legit_empty` entry in the newest 5 breaks it; there is no counter to reset.
  - *Anomaly ratio (`drift_ratio`).* Take the 5 newest EVALUABLE entries (class not `legit_empty`; legit empties are skipped, neither counted nor healthy evidence). A sample is ANOMALOUS when |consumed - estimated| / estimated x 100 > `DRIFT_TRIP_PCT` (strict; exactly 25% is normal, 69 of 80 = 13.75% is normal, 40 of 80 = 50% is anomalous) or when its class is not `delivered` (ambiguous_empty, incomplete, provider_failure, unclassified, corrupt, estimate <= 0, NaN). The period trips when >= 4 of the 5 are anomalous. Fewer than 5 evaluable samples (including zero) => no drift trip (`insufficient_samples`). A `dc:legit_empty` row whose numbers contradict it (consumed != 0, bad estimate) is treated as evaluable and anomalous.
  - *Independence.* This never relaxes (a), (c), (d), the ceiling, class limits, boundary guard, shadow accounting or manual trips; the classification can only add trip evidence and can never un-trip or restore eligibility (only the admin untrip clears a trip). Examples: 4 delivered + 1 evidenced empty => no trip; 3 anomalous + 2 delivered => no trip; 4 anomalous + 1 delivered => trip; 5 evidenced empties in a row => trip; 4 evidenced empties + 1 delivered => no streak; at most 1 of the newest 5 is evaluable (older evaluable rows may fill the 5-sample window, otherwise `insufficient_samples`). U23 (whether empty deliveries are charged) remains UNVERIFIED and a HARD live-use gate: with this rule a provider returning many (but never 5 consecutive) legitimate empties is not detected by drift (e.g. E,E,E,E,D repeating gives `insufficient_samples`); if U23 cannot be resolved as 'empties are not charged', a share-based guard (for example trip when >= 12 of the 20 lookback rows are legit empty) or regular manual billing reconciliation (L8) is REQUIRED before any live scrape. Also note: a single large under-estimate (e.g. 400 delivered vs 80 estimated) no longer trips by itself (the ledger still records the true count uncapped); the section 7 alert on any `delivered > estimated` must be wired, and after a manual reconcile folds >= 4 held entries those rows count as anomalous (re-trip until 4 newer delivered samples exist: runbook note).
- Auto-trip (L10; ledger-derived trips set `budget_periods.tripped` and end with the period; non-ledger trips such as an unexpected non-zero balance or funded account, an admin kill or a credential problem set the persistent `runtime_flags.external_trip` instead; both log `ledger_tripped`): (a) `uncertain` > `UNCERTAIN_TRIP_PCT` x allowance (500 units by default); (b) the M3 drift policy above (>= 4 of the 5 newest evaluable current-period reconciled snapshots anomalous at `DRIFT_TRIP_PCT`, or 5 consecutive proven empties); (c) `used >= allowance` (should be unreachable behind the ceiling; it detects shared-pool leakage after a manual reconcile); (d) a manual reconcile showing authoritative consumed above the ceiling.
- Admin endpoints: `POST /api/admin/scraping` `{ enabled: boolean }`, `POST /api/admin/budget/trip`, `POST /api/admin/budget/untrip` (all bearer-authenticated, idempotent).
- **In-flight jobs when the switch is off, tripped or disabled (F1, user decision OPTION B, authoritative):** if `SCRAPING_ENABLED` is not exactly `"true"`, or the validated live configuration, live transport or any mandatory safety/billing gate is missing, ALL provider network activity stops: start, status polling, part downloads and previously initiated snapshots. A run with a persisted provider reference keeps its reference and its reservation; it is HELD through the failRun path (fenced lease renewal, hold with the persisted delivered units, listing failed with the reference kept, job failed with the distinct job failure code `provider_disabled`, which is in `JOB_FAILURE_CODES` and in the `jobs.last_error_code` CHECK since the additive migration `0002_job_failure_provider_disabled.sql`; the same string is the message/alert/ledger reason. A denied transport call while the gate is open (deny client, `live_calls_disabled`) is the same hold for poll/download and a capacity refusal for a not-yet-started trigger, never a provider failure, and never counts toward poll/download error limits. The reservation is NOT released or settled by the hold), never released, never consumed twice, never labelled successful, never retried in a loop, and distinct from provider rejection, payload_invalid, timeout and outcome_unknown. Recovery is only the fenced, idempotent, accounting-only admin late-ingest (`queue/late-ingest.ts`: gate open, stored reference, `now < provider_expires_at`, uncertain_held entry; never triggers). Jobs not yet triggered fail with `search_capacity_reached` / `scraping_disabled`. No new trigger starts while the switch is off; L3 itself refuses when `tripped = 1`. The F1 gate is the whole effective switch of this section: config `SCRAPING_ENABLED` exactly `"true"` AND the validated live transport AND the D1 runtime flag `scraping_enabled = 1` AND `external_trip = 0` AND the period not `tripped`; any component closed, unreadable or unknown => closed. The admin kill (runtime flag or external trip) and a ledger trip therefore also stop polling and downloads of started runs (held, recoverable by the fenced late-ingest once the switch is open again).
- **Operational note (fail-closed by design):** the switch reads the period row of the entry AND of the current period. If the next period's row has not been opened (the hourly sweeper's early open failed), the current-period read is null, the switch is closed, and every in-flight run from the previous month is held on its next delivery until the row exists; recovery is the same fenced late-ingest. Safe, but an operator should watch the `provider_disabled_hold` alert around the boundary.

## 11. Period rollover

- Period = UTC calendar month. The first request of a month, or the hourly sweeper within 48 hours of the boundary, runs L1 to open the new row (idempotent). There is no carry-over of credits (V3: forfeited), so the new period starts at `used = 0` plus its own seeds and shadows.
- Boundary guard (reset timezone UNVERIFIED, U22): no new trigger within `BOUNDARY_GUARD_MIN` (30) minutes before or after the UTC boundary; a request in the window gets `search_capacity_reached` with `reason: 'period_boundary'` and `retry.nextRetryAt` = boundary + guard. This keeps the ledger honest whichever way the provider's reset falls inside +-30 minutes.
- Close-out: at or after `ends_at + BOUNDARY_GUARD_MIN`, the sweeper runs L9a (shadows) then L9b (close-out). Every unresolved entry of the ended period becomes `expired_unresolved`: kept for audit and for reporting the CLOSED period's uncertain total and drift, but holding no units against any ceiling, so an unresolved entry never reduces any future month's capacity. Credits are never carried over (V3). `UNCERTAIN_TRIP_PCT` and the other auto-trip rules are evaluated per period on the open period's buckets only.
- Straddling scrapes: only entries whose snapshot is non-terminal or unknown at the boundary AND whose `triggered_at`/`requested_at` lies within `BOUNDARY_SHADOW_WINDOW_MIN` (default 120; the required minimum is job deadline 30 + 2 x guard 30 = 90, `validateBudgetConfig` enforces it) before it get a `boundary_shadow` in the new period (L9a). The shadow ends when its snapshot is terminal (L9c: released, or counted in the new period if delivered after the boundary) or after `BOUNDARY_SHADOW_TTL_H` (24 h, L9d, `expired_unresolved`). Normally 0 or 1 shadows exist.
- Late-ingest of an old snapshot after its period closed: it ingests the data normally; for the ledger it is AUDIT ONLY for the closed period (L7b) and does nothing to the current period (those credits belong to the old month). If the provider reports the record as delivered/charged in the current month, the admin records it with L8. Which month is billed for a record delivered across the boundary is UNVERIFIED (U22/U23).
- The hourly late check (up to 24 h) tries to reconcile `uncertain_held` entries of the OPEN period from the provider's figure (U26); otherwise they wait for admin resolution or for the period close.
- Report definitions (admin summary, closed-period and drift reports) are computed so that nothing is counted twice: for an OPEN period `used = SUM(reserved + consumed + uncertain + adjust)`; for a CLOSED period `consumedKnown = SUM(units_consumed + units_adjust)` over all entries and `unresolvedAtClose = SUM(MAX(units_estimated - units_consumed, 0))` over `expired_unresolved` reservation entries, so an L7b annotation that raises `units_consumed` reduces the remainder by the same amount; closed-period exposure = `consumedKnown + unresolvedAtClose`. Drift samples use `reconciled` reservation entries only (`units_consumed - units_estimated`), never expired or shadow entries.
- Boundary scenarios (all checked against L9a to L9f):

| Scenario | Outcome |
|---|---|
| Trigger 31 min before the boundary, still `triggered` at close | L9a shadow (inside the 120-min window); L9c counts it in the new period if it becomes ready after the boundary, releases it if ready before; if never ready, L9d expires it after 24 h (residual U22/U23) |
| Poll timeout (job failed, snapshot `triggered`) | entry `uncertain_held` in the old period; shadowed as above if inside the window; the hourly late check polls up to 24 h and updates the snapshot to `ready` when the provider says so, which lets L9c/L9e count it |
| Ready after the boundary, ingest failed or delayed | the snapshot is `ready` with `ready_at >= starts_at`: L9c/L9e reconcile the shadow with `COALESCE(NULLIF(delivered_units,0), units_estimated)` in the NEW period; it is never expired uncounted |
| Sweeper down for a day (or more) | the first trigger of the new period runs the lazy pass (L9a + L9f) before reserving, and L3 refuses while `shadows_done = 0`; shadow TTL counts from creation; L9b close-out of old entries is delayed but does not affect any ceiling |
| Lost scrape 3 h before the boundary (outside the window) | closed out with its period (L9b); if it is later observed ready after the boundary, L9e still counts it in the new period; if never observed, it is the stated residual closed by manual reconciliation |
| Non-ledger trip (funded account detected, admin kill) before the boundary | persists through the rollover in `runtime_flags.external_trip` |

- What the API reports: nothing about the ledger beyond `CapacityNotice` (reason, `resetsAt` = next period start). Detailed numbers are admin-only (`GET /api/admin/budget`).

## 12. Provider-side spending controls and the pre-live gate

A software ledger alone cannot guarantee zero charges (shared pool consumption outside the app, unknown failed-delivery charging, reset timezone, estimate error). It is the SECOND line of defence. The first line is the provider account configuration. Checklist, all REQUIRED before any live usage; evidence is recorded in the repo's non-secret release notes (screenshots are kept outside the repo):

| # | Check (Control Panel, Billing Overview unless stated) | Expected | Evidence to record |
|---|---|---|---|
| 1 | Account plan | free tier; NOT pre-commit/subscription; NOT custom PAYG pricing (V5) | plan name, date |
| 2 | Deposited balance | exactly $0 (so exhaustion is a hard stop, V4) | balance value, date |
| 3 | Auto-recharge | OFF | setting screenshot noted |
| 4 | Funds | none added; do not add funds | statement |
| 5 | Payment card | if a card is present: confirm that adding it did not create a funded balance or a bonus/trial balance (third-party sources mention a one-time $2 proxy trial credit and a $5 card-add bonus; UNVERIFIED, U21). If unsure, remove the card or keep balance proof at $0 | balance before/after |
| 6 | Remaining credits | read the remaining credits and the reset date; compare with 5,000 minus known prior use (prototype runs, U29) | number, used to seed the ledger |
| 7 | Dataset eligibility | the keyword dataset `gd_lwdb4vjm1ehb499uxs` is usable with free credits (V7) | note |
| 8 | Alerts | configure balance/usage alerts if the Billing settings offer them | setting noted |
| 9 | Scraper-level limits | if a usage or spend limit exists for the Web Scraper API, set it at or below the allowance (U27) | setting noted or "not available" |
| 10 | API token | a dedicated token for this app only, stored with `wrangler secret put BRIGHT_DATA_API_KEY` **only in the single environment that is allowed to scrape** (production, or staging if that is the chosen one); no other environment, test, fixture or developer machine ever holds it; never in the repo, bundle, logs or this documentation | confirmation of which environment holds it and that no copy exists elsewhere |
| 11 | Shared pool | no other product (Web Unlocker, SERP, Browser API, Scraper Studio) is used from this account without a ledger update (`seed`/`manual_adjustment`) | statement |

New approval gate **G-LIVE-SCRAPE** (implementation-plan.md section 1): the user confirms rows 1 to 11 with the evidence above. No live Bright Data call is allowed before it passes, not even a "1-record test" (a 1-page search is ~69 records, 1.4 percent of the pool). `SCRAPING_ENABLED` stays `false` and the runtime flag stays 0 until then. Using the shared pool for non-app purposes without a ledger update is forbidden.

Residual risk after all controls (stated, not hidden): (1) consumption outside the app (other products in the shared pool, manual tests); (2) the unknown policy for failed/empty/partial deliveries (U23) and for sponsored/duplicate records (U24); (3) the reset timezone (U22); (4) estimate error (mitigated by the 10 percent margin, drift alerts, and reconciliation, but not eliminated); (5) the hard stop at exhaustion is verified for UNFUNDED accounts only; if the account were ever funded, usage would silently continue at PAYG rates (V4), which is why rows 2 to 5 are a gate and why an unexpected non-zero balance must trip the switch.

### 12.1 Launch-readiness matrix (M4 closeout; live scraping is BLOCKED)

Local code guards are implemented and tested offline; NO external billing guarantee is verified. Every UNVERIFIED row blocks enabling any live scrape; `SCRAPING_ENABLED` stays `"false"`.

| # | Item | Code status (M4) | External verification | Owner to resolve |
|---|---|---|---|---|
| 1 | `SCRAPING_ENABLED` true only for the exact string `"true"`; live transport must also be injected (`liveTransportEnabled === true`); keys in env never allow a call | implemented + tested (`providers/config.ts`, `stages/gate.ts`) | n/a | M5 composition root must build config only via `readProviderConfig` |
| 2 | `consumeReservedTrigger` before any provider request; only `startGuarded` calls `.start(`; poll/fetch need a persisted run binding | implemented + tested (admission bypass hunt by Opus QA found none) | n/a | M5 must call the stage functions only |
| 3 | L4 reconcile only after the snapshot is `ingested`, from persisted `delivered_units`; `autoTrip` after; errors => `reconcile_pending` (never success) | implemented + tested in the stage | n/a | M5 sweeper/consumer wiring; alert sink |
| 4 | `delivered > estimated` alert (bounded, secret-free) | implemented (stage result + logger event) | n/a | M5: route to a human-visible sink |
| 5 | U22 reset timezone | not applicable to code | UNVERIFIED | user: confirm in the Bright Data account/docs |
| 6 | U23 are empty or failed deliveries charged | drift policy treats ambiguous empties as anomalous; legit empties excluded; 5-in-a-row streak trips | UNVERIFIED (hard gate; also see the drift limitation in section 10) | user: Billing Overview / written provider answer |
| 7 | U25 record-cap semantics (does the cap stop delivery or bill overage) | none | UNVERIFIED | user |
| 8 | U26 an authoritative usage figure | manual L8 reconcile only | UNVERIFIED | user |
| 9 | Funding / payment-method protection (no card or funded balance that could incur overage) | none (ledger cannot enforce provider billing) | UNVERIFIED | user: account-level hard cap / no payment method |
| 10 | U5/U23 snapshot DOWNLOADS billed or not (the stage downloads in 20-record parts; the adapter reuses one parsed snapshot per ref for 60 s, but a new isolate/TTL/retry re-downloads) | bounded by the cache; ledger counts each persisted record once | UNVERIFIED: if downloads are billed the ledger UNDER-counts | user; keep the regular manual L8 billing reconcile mandatory |
| 11 | U10 do batched statements each count toward the 50 per invocation; U1 CPU to parse whole snapshots on Free | stage keeps <= 45 counted statements (measured) | UNVERIFIED | M9 spike on the real plan |
| 12 | U20 the explicit empty-page signal (`empty_pages` wrapper key is a PLACEHOLDER) | R6 effectively off until a real signal is recorded | UNVERIFIED | M9 recorded sample |
| 13 | Provider response/field shapes (U5, U6, U11, U12, U17) | tolerant adapters + hand-authored fixtures | UNVERIFIED | M9 recorded sample |
| 14 | Download of a snapshot that is not yet `ready` (a partial 200 instead of the documented 202 would be cached for up to 60 s by the adapter and could confirm a truncated listing; safety rests on the stage's poll-ready gate) | stage polls to `ready` before any fetchPart; 202/non-2xx/invalid bodies never cached | UNVERIFIED | M9 recorded sample; ops before live |

**DECISION F1 (RESOLVED by the user: option B).** Config-off is a hard stop for ALL provider traffic (see section 10). M5 implements and tests it end to end (`stages/ingest.ts` blocked_provider_disabled, `queue/search-consumer.ts`, composition root `app/compose.ts`).

M5 constraints recorded by QA: deterministic `newSnapshotId`; the consumer's own claim/ack statements must fit in the 5 spare statements; dispatch by persisted job stage; `failJob(..., null)` only on admin routes; wire `liveCallsAllowed` at the composition root (pick the deny client unless it returns true) with its own test.

## 13. Availability and abuse (flood of distinct junk queries)

Because the allowance is a hard monthly pool, the attack is "burn the pool with distinct junk queries" (availability, not cost). Mitigations, none of which is a fixed searches-per-day number:

1. Query quality rules before any scrape (queue-lifecycle.md section 2: 2 to 100 characters, charset allow-list, at most 12 tokens, no URLs); additionally reject queries with fewer than 2 alphabetic tokens-of-length-3 or with repeated-character runs (design rule, fixture-tested).
2. Per-client creation limit (`DAILY_IP_SEARCH_LIMIT`, keyed on IPv4 or IPv6 /64). It is an availability/abuse control only, NOT a spend cap, and it is bypassed by distinct IPs or IPv6 prefixes (residual risk, section 8.4). Because it is a fixed per-day number, it is listed as a user decision.
3. The share limits of section 8.4: public_new queries stop at 70 percent of the ceiling, leaving a reserve for repeat and curated queries.
4. Failure cooldown per `search_key` (10 minutes) so a failing query cannot loop.
5. Optional Turnstile on `POST /api/searches` for the `public_new` class (UNVERIFIED availability, U16).
6. Cache-hits cost no allowance and no D1 writes beyond the throttled popularity upsert.

## 14. Switching from Bright Data to the official Amazon API

### 14.1 Abstractions that make the switch adapter-and-config only

```ts
// INTERNAL; defined in data-contracts.md section 13, summarised here
export type UsageUnit = 'delivered_record' | 'request';
export type BudgetPeriodKind = 'month' | 'day';

export interface ProviderBudgetPolicy {
  readonly unit: UsageUnit;                       // Bright Data: delivered_record; Creators API: request (quota units, U30)
  readonly periodKind: BudgetPeriodKind;          // Bright Data: month; a daily-quota API: day
  readonly allowance: number | null;              // null = no quota known; ledger then only counts
  readonly enforcement: 'ledger_hard_stop' | 'rate_limit_only';
  readonly estimate: (req: SearchRunRequest) => number;     // units to reserve for a run
  readonly maxRequestsPerSecond: number | null;
}
export interface ProviderCapabilities {
  readonly providerId: SearchProviderId;
  readonly mode: 'async_snapshot' | 'synchronous';
  readonly pagination: 'page_count_prefix' | 'page_parameter' | 'cursor' | 'none';
  readonly pageEvidence: readonly PageEvidenceKind[];
  readonly supplies: {
    readonly price: 'yes' | 'no' | 'unknown';     // Creators API Offers: unknown, U4
    readonly availability: 'yes' | 'no' | 'unknown';
    readonly images: 'yes' | 'no' | 'unknown';
    readonly gtin: 'yes' | 'no' | 'unknown';
    readonly nutritionLabels: 'yes' | 'no' | 'unknown';   // never assumed
  };
  readonly budget: ProviderBudgetPolicy;
}
```

`SearchProvider` (data-contracts.md section 13) gains `readonly capabilities: ProviderCapabilities`. The ledger, the reserve/reconcile statements, the queue stages and ranking read only the policy and capabilities; they never branch on the provider name.

### 14.2 What is provider-specific vs stable

| Item | Provider-specific (changes with the switch) | Stable (does not change) |
|---|---|---|
| `providers/search/<provider>.ts` adapter: auth, request shape, status mapping, field map, page-evidence extraction | yes | |
| `fetch_snapshots.provider`, `fetch_snapshots.provider_ref`, `budget_periods.provider`, `budget_ledger.provider` values | yes (data, not schema) | table shapes |
| `ProviderBudgetPolicy` values and config vars (`BUDGET_ALLOWANCE`, unit, period kind) | yes | the ledger SQL (L1 to L11) |
| Secrets (`BRIGHT_DATA_API_KEY` -> a Creators API client id/secret) | yes | secret handling rules |
| `AmazonProductRecord`, `PackagingFacts`, `PriceObservation`, identity keys | | stable (adapter output) |
| Public API types, error codes, `SearchStatus`, freshness policy, ranking and nutrition normalisation | | stable |
| Queue stages (`trigger`, `poll`, `ingest`, `finalize`): a `synchronous` provider returns `kind: 'sync'` from `start` and skips `poll` | | stable |

### 14.3 Playbook

1. Verify, do not assume: Creators API access and eligibility, whether Offers/pricing are available (reported unavailable by one source, U4), quota units and limits (U30), whether images/GTIN are returned, and that nutrition labels are NOT returned (assume none).
2. Write the new adapter behind `SearchProvider` with its `ProviderCapabilities` and `ProviderBudgetPolicy`; add the provider id to the registry (`creators_api` already exists in `SearchProviderId` and the SQL checks).
3. Record fixtures for the new provider (sanitised) and run the adapter contract suite plus the ranking regression suite (same product fixtures expressed through the new adapter must give the same ranking given the same inputs).
4. Re-validate, each with a test: pagination evidence (which `PageEvidenceKind` the provider can give; a cursor-based API needs a mapping to pages or `single_page_request`), price availability (if prices are missing, items become `unrankable: price_missing`, so a hybrid is needed: the new provider for catalog data and an existing adapter for price), identity (ASIN/GTIN presence), freshness semantics (synchronous providers have no snapshot delay), budget unit (requests/day instead of records/month: the ledger's `period_kind = 'day'`, `unit = 'request'`).
5. Dual-run / shadow period: run the new provider on a copy of the same curated queries into separate `searches` rows tagged with the provider; compare identity coverage, price coverage, and ranking output; no public change until the comparison is accepted.
6. Switch by configuration: set the active provider id; keep the old adapter selectable for fallback; old `fetch_snapshots` and ledger rows remain valid history.
7. Retire Bright Data usage only after the pre-live gate for the new provider (account, quotas, secrets) passes.

Nothing in this plan assumes Creators API pricing, offers, quotas or nutrition availability; each is UNVERIFIED (U4, U30) and must be checked before the switch.

## 15. Future `NutritionLabelProvider` (contracts and extension points only; not implemented now)

Purpose: supplement USDA and Open Food Facts with values read from the product's own nutrition label when the databases have no match or a low-confidence match.

Sources (each optional): the listing's embedded panel text (already handled as `listing_embedded`), product-page text, label IMAGES (OCR or a vision model), and manual curation by an admin. The official Amazon API is not assumed to supply any of these (U4, U30).

```ts
export type LabelSourceKind = 'listing_text' | 'product_page_text' | 'label_image_ocr' | 'label_image_vision' | 'manual_curation';
export type LabelConfirmation = 'none' | 'human' | 'barcode_bound';

export interface LabelImageRef {
  readonly url: string;                           // https only; stored for provenance, not re-served
  readonly kind: 'nutrition_panel' | 'front' | 'ingredients' | 'unknown';
  readonly sourcePage: 'listing' | 'product_page';
}
export interface LabelExtractionRequest {
  readonly productId: ProductId;
  readonly images: readonly LabelImageRef[];
  readonly text: string | null;                   // listing/product-page text when available
}
export interface LabelExtraction {
  readonly facts: NutritionFacts;                 // source: 'label_extraction'; basis rules of nutrition-normalization.md apply (one basis, never mixed)
  readonly sourceKind: LabelSourceKind;
  readonly imageUrl: string | null;
  readonly extractionMethod: 'ocr' | 'vision_model' | 'text_parse' | 'manual';
  readonly modelId: string | null;                // model or OCR engine name
  readonly modelVersion: string | null;
  readonly extractionConfidence: number;          // 0..1, overall
  readonly fieldConfidence: Partial<Record<keyof NutrientAmounts, number>>;
  readonly confirmation: LabelConfirmation;
  readonly extractedAt: EpochMs;
}
export interface NutritionLabelProvider {
  readonly source: Extract<NutritionSource, 'label_extraction'>;
  readonly sources: readonly LabelSourceKind[];
  extract(req: LabelExtractionRequest, budget: CallBudget, signal: AbortSignal): Promise<ProviderResult<LabelExtraction | null>>;
}
```

Enum additions (defined in data-contracts.md, mirrored in the SQL checks): `NutritionSource` and `DataSource` gain `label_extraction`; `MatchMethod` gains `label_extraction`; `UnverifiedWhy` gains `extracted_from_image`; `UnverifiedReason` gains `label_extracted`. `nutrition_records` gains nullable provenance columns for these rows (database-design.md section 3.3).

Confidence rules (extend nutrition-normalization.md sections 9 and 10):

- A `label_extraction` match is at most `high` (and `medium` or `low` by extraction confidence thresholds, calibrated like the fuzzy tiers: `high` only when `extractionConfidence >= 0.9`, the basis is stated on the label, the label image belongs to the same ASIN listing, and no per-field confidence is below 0.8). It is NEVER `verified`.
- Its nutrient fields are `unverified` (`why: 'extracted_from_image'`) unless `confirmation` is `human` (an admin confirmed the values) or `barcode_bound` (the extraction carries a GTIN that equals the product's GTIN-14, read from the same image), in which case the confirmed fields are `verified`. Therefore an unconfirmed extraction can produce at most `ranked_unverified` (public reason `label_extracted`); a confirmed one with an identified basis can reach `ranked` if every other gating input is verified.
- Basis detection, serving/servings and package-total formulas are the existing ones; extracted per-serving values need a servings-per-container read from the label or a verified count.

Pipeline precedence (nutrition lookup order, replacing the three-step order of queue-lifecycle.md N4):

1. `listing_embedded` (identified basis);
2. exact-GTIN USDA/OFF (`barcode_exact`, `verified`);
3. `label_extraction` (when enabled and an image or text exists);
4. fuzzy USDA, then fuzzy OFF.

Conflict resolution applies ONLY when more than one candidate was actually evaluated. The orchestrator normally stops at the first usable candidate (queue-lifecycle.md N4), so by default a `label_extraction` result wins before fuzzy USDA/OFF are even queried and no conflict arises. Conflicts are checked only when a cross-check mode is enabled (`LABEL_CROSSCHECK_ENABLED`, default false: also run the fuzzy lookups and compare) or when an exact-GTIN candidate and a label candidate both exist (e.g. an extraction stored earlier). In those cases, when sources disagree on protein (relative difference > 15 percent after basis conversion to a common basis): an exact-GTIN USDA/OFF value wins over a label extraction; a label extraction wins over a fuzzy USDA/OFF match when the label is human-confirmed or barcode-bound; otherwise the field becomes `ambiguous` (`conflicting_sources`) and the item is `unrankable` with a note rather than picking silently. Both candidates are retained for audit.

Risks and open questions (U31): cost per image (a vision model call per product; needs its own `ProviderBudgetPolicy` with unit `request`), OCR and vision error rates (g vs mg, per serving vs per container, rounding, multi-language labels), whether label images are available for the provider's products at all, image rights and terms of use (storing and processing third-party images), latency, and the requirement that any model service called in production is an explicit, approved provider (agents do not run in production requests). None of this is built now; the contracts and enum values exist so that adding it touches only an adapter, config, and the lookup orchestrator's candidate list.

## 16. Optional pacing (default off; user decision)

`PACING_ENABLED=false`. If enabled, a new cold scrape for class `public_new` is allowed only when `used + reservation <= ceiling x OPEN_SHARE_NEW_PCT / 100 x (daysElapsed + 1) / daysInMonth` (units spread evenly over the month); `repeat` and `curated` are not paced. It is derived from remaining headroom and remaining days, not from a fixed number; the trade-off (users blocked early in the month while headroom is unused) is why it is off by default and listed as an open decision.

## 17. Admin endpoints added by this design

All bearer-authenticated (data-contracts.md section 14), idempotent, never return secrets.

| Endpoint | Purpose |
|---|---|
| `GET /api/admin/budget` | `BudgetSummary` for the current and previous period, entry counts by state, last 5 drift samples, the proposed `RECORDS_PER_PAGE_ESTIMATE` |
| `POST /api/admin/budget/seed` | `{ opId, periodKey, consumedExternally, note }` opening balance (L8), idempotent per `opId` |
| `POST /api/admin/budget/reconcile` | `{ opId, periodKey, remainingCredits }` authoritative figure (L8), idempotent per `opId` |
| `POST /api/admin/budget/resolve` | `{ entryId, consumed \| 'released' }` resolve an `uncertain_held` entry (L7) |
| `POST /api/admin/budget/trip`, `/untrip` | L10; body `{ scope: 'period' \| 'external', reason }` (`external` sets the persistent `runtime_flags.external_trip`) |
| `POST /api/admin/scraping` | `{ enabled }` runtime flag |
| `POST /api/admin/queries/seed` | `{ query, marketplace, pages }` marks `recent_queries.curated = 1` and, only when `run: true`, creates the search through the normal gate (class `curated`) |
