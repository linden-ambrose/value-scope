import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractCheckLists } from "./helpers/sql-checks";

const lists = extractCheckLists(readFileSync("migrations/0001_init.sql", "utf8"));

describe("extractCheckLists", () => {
  it("handles a synthetic table with comments, table-level checks and numeric lists", () => {
    const out = extractCheckLists(`
      CREATE TABLE t (
        a TEXT NOT NULL CHECK (a IN ('x','y')), -- comment, with (parens)
        b INTEGER NOT NULL DEFAULT 0 CHECK (b IN (0,1)),
        c TEXT,
        CHECK (a IN ('x') OR c IS NULL)
      );`);
    expect(out).toEqual({ "t.a": ["x", "y"], "t.b": ["0", "1"] });
  });
});

describe("migrations/0001_init.sql enum CHECKs", () => {
  it("finds the documented enum lists in documented order", () => {
    expect(lists["products.marketplace"]).toEqual(["US"]);
    expect(lists["products.identity_kind"]).toEqual(["asin", "url", "raw", "unidentified"]);
    expect(lists["products.identity_confidence"]).toEqual(["high", "medium", "low"]);
    expect(lists["products.latest_availability"]).toEqual(["in_stock", "out_of_stock", "limited", "unknown"]);
    expect(lists["products.latest_price_state"]).toEqual(["missing", "unverified", "verified"]);
    expect(lists["searches.status"]).toEqual(["queued", "fetching", "enriching", "complete", "partial", "failed"]);
    expect(lists["searches.page_coverage"]).toEqual(["full", "partial", "unattributed"]);
    expect(lists["nutrition_matches.confidence"]).toEqual(["verified", "high", "medium", "low"]);
    expect(lists["page_fetch_state.state"]).toEqual([
      "never_fetched", "fetched_with_results", "fetched_empty", "failed", "incomplete", "attribution_unknown",
    ]);
    expect(lists["jobs.status"]).toEqual(["queued", "running", "waiting", "succeeded", "failed", "canceled"]);
    expect(lists["jobs.stage"]).toEqual(["trigger", "poll", "ingest", "finalize"]);
    expect(lists["budget_ledger.state"]).toEqual(["reserved", "reconciled", "released", "uncertain_held", "expired_unresolved"]);
    expect(lists["budget_ledger.kind"]).toEqual(["reservation", "seed", "manual_adjustment", "boundary_shadow"]);
    expect(lists["runtime_flags.flag"]).toEqual(["scraping_enabled", "external_trip"]);
    expect(lists["provider_state.provider"]).toEqual(["usda_fdc", "open_food_facts", "brightdata"]);
  });

  it("finds every enum column exactly once (no table-level duplicates)", () => {
    expect(Object.keys(lists).length).toBeGreaterThanOrEqual(50);
    expect(Object.keys(lists).filter((k) => k.startsWith("searches."))).toEqual([
      "searches.marketplace", "searches.status", "searches.failure_code", "searches.capacity_reason",
      "searches.listing_stage", "searches.nutrition_stage", "searches.page_coverage",
    ]);
  });
});
