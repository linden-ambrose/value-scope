import { env } from "cloudflare:workers";

export const db = env.DB;
export type Row = Record<string, string | number | null | undefined>;

let counter = 0;
export function uid(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
}

export const NOW = 1_760_000_000_000;

export async function insert(table: string, row: Row, verb = "INSERT"): Promise<D1Result> {
  const cols = Object.keys(row).filter((c) => row[c] !== undefined);
  const sql = `${verb} INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
  return db.prepare(sql).bind(...cols.map((c) => row[c] ?? null)).run();
}

export function insertStatement(table: string, row: Row): D1PreparedStatement {
  const cols = Object.keys(row).filter((c) => row[c] !== undefined);
  const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
  return db.prepare(sql).bind(...cols.map((c) => row[c] ?? null));
}

export async function count(table: string, where = "1=1", ...binds: (string | number)[]): Promise<number> {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).bind(...binds).first<{ n: number }>();
  return r?.n ?? -1;
}

/** Parent rows every child table needs; ids are unique per call. */
export interface Ctx { pid: string; sid: string; nid: string; period: string }

export async function parents(): Promise<Ctx> {
  const ctx: Ctx = { pid: uid("asin:US:P"), sid: uid("search"), nid: uid("usda_fdc:n"), period: uid("2026-01") };
  await insert("products", productRow(ctx));
  await insert("searches", searchRow(ctx));
  await insert("nutrition_records", nutritionRecordRow(ctx));
  await insert("budget_periods", periodRow(ctx));
  return ctx;
}

export const productRow = (c: Ctx): Row => ({
  product_id: c.pid, marketplace: "US", identity_kind: "asin", identity_confidence: "high",
  asin: "B0ABC12345", asin_source: "record_field", first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW,
});
export const searchRow = (c: Ctx): Row => ({
  search_id: c.sid, search_key: uid("US|protein bars|1"), marketplace: "US", query_normalized: "protein bars",
  query_display: "Protein Bars", pages_requested: 1, status: "queued", listing_stage: "pending",
  nutrition_stage: "pending", requested_at: NOW, updated_at: NOW,
});
export const nutritionRecordRow = (c: Ctx): Row => ({
  nutrition_id: c.nid, source: "usda_fdc", source_ref: "123", basis_kind: "per_100g", fetched_at: NOW, expires_at: NOW + 1,
});
export const periodRow = (c: Ctx): Row => ({
  provider: "fake", period_key: c.period, period_kind: "month", unit: "delivered_record", allowance: 5000,
  safety_margin_pct: 10, ceiling: 4500, starts_at: NOW, ends_at: NOW + 1000, created_at: NOW,
});

/** Minimal valid row builder for every table (children get FK parents from ctx). */
export const builders: Record<string, (c: Ctx) => Row> = {
  products: (c) => productRow({ ...c, pid: uid("asin:US:B") }),
  product_identifiers: (c) => ({ kind: "gtin", value: uid("0001"), product_id: c.pid, first_seen_at: NOW }),
  price_observations: (c) => ({
    product_id: c.pid, observed_at: NOW, snapshot_id: uid("snap"), availability: "unknown", price_state: "missing",
  }),
  nutrition_records: (c) => nutritionRecordRow({ ...c, nid: uid("usda_fdc:n") }),
  nutrition_matches: (c) => ({
    product_id: c.pid, nutrition_id: c.nid, source: "usda_fdc", method: "fuzzy_title_brand", score: 80,
    confidence: "high", verified: 0, matcher_version: "v1", matched_at: NOW, expires_at: NOW + 1,
  }),
  nutrition_lookups: (c) => ({ product_id: c.pid, status: "in_progress", updated_at: NOW }),
  searches: (c) => searchRow({ ...c, sid: uid("search") }),
  search_products: (c) => ({
    search_id: c.sid, position: 1, product_id: c.pid, attribution: "none", snapshot_id: uid("snap"),
  }),
  search_results: (c) => ({
    search_id: c.sid, ranking_version: "r1", input_version: 1, computed_at: NOW, ranked_count: 0,
    unverified_count: 0, unrankable_count: 0, payload_json: "{}",
  }),
  fetch_snapshots: (c) => ({
    snapshot_id: uid("snap"), search_id: c.sid, job_id: uid("job"), provider: "fake", status: "requested",
    pages_requested: 1, requested_at: NOW,
  }),
  page_fetch_state: (c) => ({ search_id: c.sid, page: 1, state: "never_fetched", evidence_kind: "none" }),
  jobs: (c) => ({
    job_id: uid("job"), type: "search_fetch", search_id: c.sid, idempotency_key: uid("search_fetch"), status: "queued",
    stage: "trigger", deadline_at: NOW + 1000, wake_at: NOW, created_at: NOW, updated_at: NOW,
  }),
  recent_queries: () => ({ query_key: uid("US|q"), marketplace: "US", query_display: "Q", last_requested_at: NOW }),
  rate_limit_counters: () => ({ counter_key: uid("ip"), count: 1, window_end: NOW }),
  provider_state: () => ({ provider: "brightdata", updated_at: NOW }),
  budget_periods: (c) => periodRow({ ...c, period: uid("2026-02") }),
  budget_ledger: (c) => ({
    provider: "fake", period_key: c.period, entry_id: uid("snap"), kind: "reservation", state: "reserved",
    snapshot_id: "snap", units_estimated: 10, units_reserved: 10, created_at: NOW, updated_at: NOW,
  }),
  runtime_flags: () => ({ flag: "external_trip", value: 0, updated_at: NOW }),
};
