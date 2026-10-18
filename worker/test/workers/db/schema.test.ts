// Note: workerd prints stderr lines (e.g. "FOREIGN KEY constraint failed", "inputGateBroken") for the
// intentional constraint rejections below. They are noise; real failures still surface as test failures.
// Every rejection asserts the specific SQLite message so another violation cannot satisfy a case.
import { describe, expect, it } from "vitest";
import { builders, count, db, insert, insertStatement, NOW, parents, uid, type Row } from "./schema-helpers";

const TABLES = [
  "budget_ledger", "budget_periods", "fetch_snapshots", "jobs", "label_evidence", "nutrition_lookups", "nutrition_matches",
  "nutrition_nutrients", "nutrition_records", "page_fetch_state", "price_observations", "product_identifiers", "products",
  "provider_state", "rate_limit_counters", "recent_queries", "runtime_flags", "search_products",
  "search_results", "searches",
];
const INDEXES = [
  "idx_fetch_snapshots_search", "idx_jobs_wake", "idx_nutrition_lookups_wake", "idx_nutrition_nutrients_key",
  "idx_nutrition_records_gtin",
  "idx_recent_queries_last", "idx_searches_key_done", "uq_fetch_snapshots_provider_ref", "uq_searches_active",
];

async function names(type: "table" | "index", extra = ""): Promise<string[]> {
  const r = await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ${extra} ORDER BY name`)
    .bind(type)
    .all<{ name: string }>();
  return r.results.map((x) => x.name);
}

// Deferred FKs (DEFERRABLE INITIALLY DEFERRED) fail at commit; workerd then surfaces the failure as an opaque
// "internal error" instead of the SQLite text. So each FK case below also has a control: the same row with
// valid parents is accepted, which proves the parent reference was the single violation.
const FK_ERROR = /FOREIGN KEY constraint failed|internal error/;

describe("schema inventory", () => {
  it("has exactly the documented tables (no provider_raw_records)", async () => {
    expect(await names("table")).toEqual(TABLES);
  });
  it("has exactly the documented explicit indexes", async () => {
    expect(await names("index")).toEqual(INDEXES);
  });
  it("only jobs and search_products carry automatic UNIQUE indexes", async () => {
    const r = await db.prepare("SELECT DISTINCT tbl_name FROM sqlite_master WHERE type='index' AND name LIKE 'sqlite_autoindex_%' AND tbl_name <> 'd1_migrations' ORDER BY tbl_name").all<{ tbl_name: string }>();
    expect(r.results.map((x) => x.tbl_name)).toEqual(["jobs", "search_products"]);
  });
  it("seeds the two runtime flags (scraping off, no trip)", async () => {
    const r = await db.prepare("SELECT flag, value FROM runtime_flags ORDER BY flag").all<{ flag: string; value: number }>();
    expect(r.results).toEqual([{ flag: "external_trip", value: 0 }, { flag: "scraping_enabled", value: 0 }]);
  });
});

describe("timestamps and money are INTEGER columns", () => {
  it("every *_at, *_until, window_end and *_minor column has INTEGER type", async () => {
    const bad: string[] = [];
    let seen = 0;
    for (const t of TABLES) {
      const info = await db.prepare(`PRAGMA table_info(${t})`).all<{ name: string; type: string }>();
      for (const c of info.results) {
        if (/(_at|_until|_minor)$/.test(c.name) || c.name === "window_end" || c.name === "cooldown_until") {
          seen += 1;
          if (c.type !== "INTEGER") bad.push(`${t}.${c.name}:${c.type}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(50);
    expect(bad).toEqual([]);
  });
});

describe("primary keys", () => {
  for (const table of Object.keys(builders).filter((t) => t !== "runtime_flags")) {
    it(`${table}: duplicate primary key is rejected`, async () => {
      const ctx = await parents();
      await db.exec("DELETE FROM provider_state");
      const row = builders[table]!(ctx);
      await insert(table, row);
      await expect(insert(table, row)).rejects.toThrow(/UNIQUE constraint failed/);
      expect(await count(table)).toBeGreaterThanOrEqual(1);
    });
  }
  it("runtime_flags: seeded flag cannot be inserted twice", async () => {
    await expect(insert("runtime_flags", builders.runtime_flags!({} as never))).rejects.toThrow(/UNIQUE constraint failed/);
  });
});

describe("other unique keys", () => {
  it("jobs.idempotency_key is unique", async () => {
    const ctx = await parents();
    const a = builders.jobs!(ctx);
    await insert("jobs", a);
    await expect(insert("jobs", { ...builders.jobs!(ctx), idempotency_key: a.idempotency_key })).rejects.toThrow(/UNIQUE constraint failed/);
  });
  it("allows one ACTIVE search per search_key; finished ones do not block", async () => {
    const ctx = await parents();
    const key = uid("US|k|1");
    const mk = (status: string, extra: Row = {}): Row => ({ ...builders.searches!(ctx), search_key: key, status, ...extra });
    await insert("searches", mk("queued"));
    await expect(insert("searches", mk("fetching"))).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(insert("searches", mk("enriching", { as_of: NOW }))).rejects.toThrow(/UNIQUE constraint failed/);
    await insert("searches", mk("complete", { as_of: NOW }));
    await insert("searches", mk("partial", { as_of: NOW }));
    await insert("searches", mk("failed", { failure_code: "internal_error" }));
    await db.prepare("UPDATE searches SET status='complete', as_of=? WHERE search_key=? AND status='queued'").bind(NOW, key).run();
    await insert("searches", mk("queued"));
    expect(await count("searches", "search_key = ?", key)).toBe(5);
  });
  it("search_products: (search_id, product_id) is unique across positions", async () => {
    const ctx = await parents();
    await insert("search_products", { ...builders.search_products!(ctx), position: 1 });
    await expect(insert("search_products", { ...builders.search_products!(ctx), position: 2 })).rejects.toThrow(/UNIQUE constraint failed/);
  });
  it("fetch_snapshots (provider, provider_ref) unique when set; NULL refs repeat; other provider ok", async () => {
    const ctx = await parents();
    const ref = uid("ref");
    const mk = (extra: Row): Row => ({ ...builders.fetch_snapshots!(ctx), ...extra });
    await insert("fetch_snapshots", mk({ provider: "brightdata", provider_ref: ref, status: "triggered" }));
    await expect(insert("fetch_snapshots", mk({ provider: "brightdata", provider_ref: ref, status: "triggered" }))).rejects.toThrow(/UNIQUE constraint failed/);
    await insert("fetch_snapshots", mk({ provider: "fake", provider_ref: ref }));
    await insert("fetch_snapshots", mk({}));
    await insert("fetch_snapshots", mk({}));
  });
});

describe("foreign keys", () => {
  it("foreign_keys pragma is on", async () => {
    const p = await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
    expect(p?.foreign_keys).toBe(1);
  });
  const orphanCases: [string, Row][] = [
    ["product_identifiers", { product_id: "nope" }],
    ["price_observations", { product_id: "nope" }],
    ["nutrition_matches", { product_id: "nope" }],
    ["nutrition_matches", { nutrition_id: "nope" }],
    ["nutrition_lookups", { product_id: "nope" }],
    ["search_products", { search_id: "nope" }],
    ["search_products", { product_id: "nope" }],
    ["search_results", { search_id: "nope" }],
    ["fetch_snapshots", { search_id: "nope" }],
    ["page_fetch_state", { search_id: "nope" }],
    ["jobs", { search_id: "nope" }],
    ["budget_ledger", { period_key: "nope" }],
    ["budget_ledger", { provider: "brightdata" }],
  ];
  for (const [table, override] of orphanCases) {
    it(`${table}: orphan ${Object.keys(override)[0]} rejected`, async () => {
      const ctx = await parents();
      await expect(insert(table, { ...builders[table]!(ctx), ...override })).rejects.toThrow(FK_ERROR);
      expect((await insert(table, builders[table]!(ctx))).meta.changes).toBe(1);
    });
  }
  it("plain-text snapshot ids are deliberately not FKs", async () => {
    const ctx = await parents();
    await insert("price_observations", { ...builders.price_observations!(ctx), snapshot_id: "pruned-snapshot" });
    await db.prepare("UPDATE products SET latest_snapshot_id = 'pruned' WHERE product_id = ?").bind(ctx.pid).run();
    await insert("search_products", { ...builders.search_products!(ctx), snapshot_id: "pruned-snapshot" });
  });
  it("deleting a referenced parent is rejected (no cascade); children first then parent works", async () => {
    const ctx = await parents();
    await insert("nutrition_lookups", builders.nutrition_lookups!(ctx));
    await insert("jobs", builders.jobs!(ctx));
    await insert("budget_ledger", builders.budget_ledger!(ctx));
    await expect(db.prepare("DELETE FROM products WHERE product_id = ?").bind(ctx.pid).run()).rejects.toThrow(FK_ERROR);
    await expect(db.prepare("DELETE FROM searches WHERE search_id = ?").bind(ctx.sid).run()).rejects.toThrow(FK_ERROR);
    await expect(db.prepare("DELETE FROM budget_periods WHERE provider='fake' AND period_key = ?").bind(ctx.period).run()).rejects.toThrow(FK_ERROR);
    await db.prepare("DELETE FROM nutrition_lookups WHERE product_id = ?").bind(ctx.pid).run();
    await db.prepare("DELETE FROM products WHERE product_id = ?").bind(ctx.pid).run();
    await db.prepare("DELETE FROM jobs WHERE search_id = ?").bind(ctx.sid).run();
    await db.prepare("DELETE FROM searches WHERE search_id = ?").bind(ctx.sid).run();
    expect(await count("products", "product_id = ?", ctx.pid)).toBe(0);
  });
});

describe("idempotent writes", () => {
  it("INSERT OR IGNORE on price_observations leaves the count unchanged on replay", async () => {
    const ctx = await parents();
    const row = builders.price_observations!(ctx);
    expect((await insert("price_observations", row, "INSERT OR IGNORE")).meta.changes).toBe(1);
    expect((await insert("price_observations", row, "INSERT OR IGNORE")).meta.changes).toBe(0);
    expect(await count("price_observations", "product_id = ?", ctx.pid)).toBe(1);
  });
  it("products upsert is stable and monotonic on latest_observed_at", async () => {
    const ctx = await parents();
    const up = (obs: number, price: number) =>
      db.prepare(`INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source,
        first_seen_at, last_seen_at, metadata_fetched_at, latest_price_minor, latest_currency, latest_observed_at)
        VALUES (?1,'US','asin','high','B0ABC12345','record_field',?2,?2,?2,?3,'USD',?4)
        ON CONFLICT (product_id) DO UPDATE SET latest_price_minor = excluded.latest_price_minor, latest_currency = excluded.latest_currency,
          latest_observed_at = excluded.latest_observed_at
        WHERE products.latest_observed_at IS NULL OR excluded.latest_observed_at > products.latest_observed_at
        RETURNING product_id`).bind(ctx.pid, NOW, price, obs).all();
    expect((await up(2000, 500)).results.length).toBe(1);
    expect((await up(2000, 500)).results.length).toBe(0);
    expect((await up(1000, 999)).results.length).toBe(0);
    const p = await db.prepare("SELECT latest_price_minor FROM products WHERE product_id=?").bind(ctx.pid).first<{ latest_price_minor: number }>();
    expect(p?.latest_price_minor).toBe(500);
    expect(await count("products", "product_id = ?", ctx.pid)).toBe(1);
  });
  it("search creation ON CONFLICT DO NOTHING on the active partial index shares one row", async () => {
    const ctx = await parents();
    const row = builders.searches!(ctx);
    const sql = `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested,
      status, listing_stage, nutrition_stage, requested_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (search_key) WHERE status IN ('queued','fetching','enriching') DO NOTHING`;
    const bind = (id: string) => db.prepare(sql).bind(id, row.search_key, "US", "protein bars", "P", 1, "queued", "pending", "pending", NOW, NOW).run();
    expect((await bind(uid("s1"))).meta.changes).toBe(1);
    expect((await bind(uid("s2"))).meta.changes).toBe(0);
    expect(await count("searches", "search_key = ?", row.search_key as string)).toBe(1);
  });
  it("jobs ON CONFLICT (idempotency_key) DO NOTHING and ledger INSERT OR IGNORE replay safely", async () => {
    const ctx = await parents();
    const job = builders.jobs!(ctx);
    const cols = Object.keys(job);
    const sql = `INSERT INTO jobs (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) ON CONFLICT (idempotency_key) DO NOTHING`;
    const run = () => db.prepare(sql).bind(...cols.map((c) => job[c] ?? null)).run();
    expect((await run()).meta.changes).toBe(1);
    expect((await run()).meta.changes).toBe(0);
    const led = builders.budget_ledger!(ctx);
    expect((await insert("budget_ledger", led, "INSERT OR IGNORE")).meta.changes).toBe(1);
    expect((await insert("budget_ledger", led, "INSERT OR IGNORE")).meta.changes).toBe(0);
    expect(await count("budget_ledger", "period_key = ?", ctx.period)).toBe(1);
  });
  it("runtime_flags upsert replays to one row", async () => {
    const up = () => db.prepare("INSERT INTO runtime_flags (flag,value,updated_at) VALUES ('external_trip',1,?) ON CONFLICT (flag) DO UPDATE SET value=excluded.value").bind(NOW).run();
    await up();
    await up();
    expect(await count("runtime_flags")).toBe(2);
    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'external_trip'").run();
  });
});

describe("atomic db.batch", () => {
  it("a violating statement leaves no partial rows", async () => {
    const ctx = await parents();
    const good1 = { ...builders.products!(ctx) };
    const good2 = { ...builders.products!(ctx) };
    const bad: Row = { ...builders.products!(ctx), marketplace: "CA" };
    await expect(db.batch([insertStatement("products", good1), insertStatement("products", good2), insertStatement("products", bad)])).rejects.toThrow(/CHECK constraint failed/);
    expect(await count("products", "product_id IN (?, ?, ?)", good1.product_id as string, good2.product_id as string, bad.product_id as string)).toBe(0);
  });
});

describe("defaults", () => {
  // [table, columns to omit from the minimal row, documented defaults]
  const cases: [string, string[], Row][] = [
    ["nutrition_lookups", [], { round: 1, attempts: 0 }],
    ["searches", [], { products_total: 0, nutrition_resolved: 0, version: 1 }],
    ["fetch_snapshots", [], { parts_done: 0, records_ingested: 0, delivered_units: 0 }],
    ["page_fetch_state", [], { record_count: 0 }],
    ["jobs", [], { attempts: 0, max_attempts: 60, resend_count: 0, stage_attempts: 0, trigger_attempts: 0, poll_count: 0 }],
    ["recent_queries", [], { curated: 0, requests_since_scrape: 0, request_count: 1 }],
    ["provider_state", [], { cooldown_until: 0 }],
    ["budget_periods", [], { tripped: 0, shadows_done: 0 }],
    ["budget_ledger", ["units_estimated", "units_reserved"], { units_estimated: 0, units_reserved: 0, units_consumed: 0, units_uncertain: 0, units_adjust: 0 }],
  ];
  for (const [table, omit, expected] of cases) {
    it(`${table}: omitted columns take the documented defaults`, async () => {
      const ctx = await parents();
      await db.exec("DELETE FROM provider_state");
      const row = builders[table]!(ctx);
      for (const c of omit) delete row[c];
      if (table === "budget_ledger") Object.assign(row, { state: "released" });
      await insert(table, row);
      const cols = Object.keys(expected);
      const where = Object.keys(row).filter((k) => !cols.includes(k) && row[k] !== undefined).slice(0, 2);
      const got = await db
        .prepare(`SELECT ${cols.join(", ")} FROM ${table} WHERE ${where.map((k) => `${k} = ?`).join(" AND ")}`)
        .bind(...where.map((k) => row[k] ?? null))
        .first<Row>();
      expect(got).toEqual(expected);
    });
  }
});

describe("NOT NULL", () => {
  const required: Record<string, string> = {
    products: "first_seen_at", product_identifiers: "first_seen_at", price_observations: "availability",
    nutrition_records: "source_ref", nutrition_matches: "matcher_version", nutrition_lookups: "updated_at",
    searches: "query_display", search_products: "snapshot_id", search_results: "payload_json",
    fetch_snapshots: "job_id", page_fetch_state: "evidence_kind", jobs: "deadline_at", recent_queries: "query_display",
    rate_limit_counters: "window_end", provider_state: "updated_at", budget_periods: "created_at",
    budget_ledger: "created_at", runtime_flags: "updated_at",
  };
  for (const [table, column] of Object.entries(required)) {
    it(`${table}.${column} rejects NULL`, async () => {
      const ctx = await parents();
      await db.exec("DELETE FROM runtime_flags");
      await expect(insert(table, { ...builders[table]!(ctx), [column]: null })).rejects.toThrow(/NOT NULL constraint failed/);
    });
  }
  it("covers every table", () => {
    expect(Object.keys(required).sort()).toEqual(Object.keys(builders).sort());
  });
});
