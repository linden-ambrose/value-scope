import { describe, expect, it } from "vitest";
import { builders, db, insert, NOW, parents, type Row } from "./schema-helpers";

// [table, label, overrides, accepted]. Overrides are applied on the minimal valid row of that table;
// `undefined` omits a column (the column default or NULL applies).
type Case = [string, string, Row, boolean];

const asinProduct: Row = { identity_kind: "raw", asin: undefined, asin_source: undefined };
const labelRec: Row = {
  source: "label_extraction", label_source_kind: "listing_text", extraction_method: "text_parse",
  label_confirmation: "none", extraction_confidence: 0.5,
};
const ledger = (state: string, extra: Row, kind = "reservation"): Row => ({
  kind, state, units_estimated: 10, units_reserved: 0, units_consumed: 0, units_uncertain: 0,
  snapshot_id: "snap", ...extra,
});
const fetched = { fetched_at: NOW, expires_at: NOW + 1 };
const failedSearch: Row = { status: "failed", failure_code: "internal_error" };

const cases: Case[] = [
  // products
  ["products", "marketplace US", {}, true],
  ["products", "marketplace CA", { marketplace: "CA" }, false],
  ["products", "identity_kind enum", { identity_kind: "other" }, false],
  ["products", "identity_confidence enum", { identity_confidence: "certain" }, false],
  ["products", "non-asin identity without asin", asinProduct, true],
  ["products", "asin kind requires asin", { asin: undefined }, false],
  ["products", "asin kind requires asin_source", { asin_source: undefined }, false],
  ["products", "asin_source enum", { asin_source: "guess" }, false],
  ["products", "non-asin identity must not carry asin", { ...asinProduct, asin: "B0ABC12345" }, false],
  ["products", "latest price positive with currency", { latest_price_minor: 199, latest_currency: "USD" }, true],
  ["products", "latest price zero", { latest_price_minor: 0, latest_currency: "USD" }, false],
  ["products", "latest price without currency", { latest_price_minor: 199 }, false],
  ["products", "latest_availability enum", { latest_availability: "maybe" }, false],
  ["products", "latest_availability ok", { latest_availability: "limited" }, true],
  ["products", "latest_price_state enum", { latest_price_state: "assumed" }, false],
  ["products", "latest_price_state ok", { latest_price_state: "verified" }, true],
  // product_identifiers
  ["product_identifiers", "kind gtin", {}, true],
  ["product_identifiers", "kind enum", { kind: "upc" }, false],
  // price_observations
  ["price_observations", "minimal", {}, true],
  ["price_observations", "price with currency", { price_minor: 100, currency: "USD", price_state: "verified" }, true],
  ["price_observations", "price without currency", { price_minor: 100 }, false],
  ["price_observations", "price zero", { price_minor: 0, currency: "USD" }, false],
  ["price_observations", "list price zero", { list_price_minor: 0 }, false],
  ["price_observations", "unit price negative", { unit_price_minor: -1 }, false],
  ["price_observations", "availability enum", { availability: "x" }, false],
  ["price_observations", "price_state enum", { price_state: "x" }, false],
  // nutrition_records
  ["nutrition_records", "minimal", {}, true],
  ["nutrition_records", "source enum", { source: "guess" }, false],
  ["nutrition_records", "no basis and no basis_issue", { basis_kind: undefined }, false],
  ["nutrition_records", "basis_issue instead of basis_kind", { basis_kind: undefined, basis_issue: "mixed" }, true],
  ["nutrition_records", "basis_kind and basis_issue together", { basis_issue: "mixed" }, false],
  ["nutrition_records", "basis_kind enum", { basis_kind: "per_pound" }, false],
  ["nutrition_records", "serving_unit enum", { serving_unit: "stone" }, false],
  ["nutrition_records", "serving_unit ok", { serving_unit: "fl_oz", serving_amount: 1 }, true],
  ["nutrition_records", "serving_amount zero", { serving_amount: 0 }, false],
  ["nutrition_records", "negative protein", { protein_g: -1 }, false],
  ["nutrition_records", "negative sodium", { sodium_mg: -0.1 }, false],
  ["nutrition_records", "label_extraction provenance complete", labelRec, true],
  ["nutrition_records", "label_extraction needs label_source_kind", { ...labelRec, label_source_kind: undefined }, false],
  ["nutrition_records", "label fields on non-label source", { label_confirmation: "none" }, false],
  ["nutrition_records", "label_source_kind on non-label source", { label_source_kind: "listing_text" }, false],
  ["nutrition_records", "extraction_confidence above 1", { ...labelRec, extraction_confidence: 1.5 }, false],
  ["nutrition_records", "label_confirmation enum", { ...labelRec, label_confirmation: "auto" }, false],
  ["nutrition_records", "extraction_method enum", { ...labelRec, extraction_method: "guess" }, false],
  // nutrition_matches
  ["nutrition_matches", "fuzzy high", {}, true],
  ["nutrition_matches", "low confidence stored", { confidence: "low", score: 72 }, true],
  ["nutrition_matches", "barcode_exact verified score 100", { method: "barcode_exact", score: 100, confidence: "verified", verified: 1 }, true],
  ["nutrition_matches", "barcode_exact score below 100", { method: "barcode_exact", score: 90, confidence: "high" }, false],
  ["nutrition_matches", "verified only via barcode_exact", { confidence: "verified", verified: 1 }, false],
  ["nutrition_matches", "verified flag must match tier", { verified: 1 }, false],
  ["nutrition_matches", "score above 100", { score: 101 }, false],
  ["nutrition_matches", "score negative", { score: -1 }, false],
  ["nutrition_matches", "confidence enum", { confidence: "sure" }, false],
  ["nutrition_matches", "method enum", { method: "magic" }, false],
  ["nutrition_matches", "source enum", { source: "magic" }, false],
  ["nutrition_matches", "listing_embedded medium", { method: "listing_embedded", source: "listing_embedded", confidence: "medium" }, true],
  ["nutrition_matches", "listing_embedded never verified", { method: "listing_embedded", source: "listing_embedded", confidence: "verified", verified: 1 }, false],
  ["nutrition_matches", "listing_embedded method needs listing source", { method: "listing_embedded", confidence: "high" }, false],
  ["nutrition_matches", "label_extraction low", { method: "label_extraction", source: "label_extraction", confidence: "low" }, true],
  ["nutrition_matches", "label_extraction method/source must pair", { method: "label_extraction", confidence: "low" }, false],
  ["nutrition_matches", "label source with other method", { source: "label_extraction" }, false],
  // nutrition_lookups
  ["nutrition_lookups", "in_progress", {}, true],
  ["nutrition_lookups", "status enum", { status: "done" }, false],
  ["nutrition_lookups", "matched", { status: "matched" }, true],
  ["nutrition_lookups", "round zero", { round: 0 }, false],
  // searches
  ["searches", "queued", {}, true],
  ["searches", "marketplace enum", { marketplace: "CA" }, false],
  ["searches", "status enum", { status: "done" }, false],
  ["searches", "query too short", { query_normalized: "a" }, false],
  ["searches", "query too long", { query_normalized: "a".repeat(101) }, false],
  ["searches", "pages_requested 5", { pages_requested: 5 }, true],
  ["searches", "pages_requested 6", { pages_requested: 6 }, false],
  ["searches", "listing_stage enum", { listing_stage: "x" }, false],
  ["searches", "nutrition_stage enum", { nutrition_stage: "x" }, false],
  ["searches", "page_coverage enum", { page_coverage: "x" }, false],
  ["searches", "failed with failure_code", failedSearch, true],
  ["searches", "failed without failure_code", { status: "failed" }, false],
  ["searches", "failure_code on non-failed", { failure_code: "internal_error" }, false],
  ["searches", "failure_code enum", { status: "failed", failure_code: "x" }, false],
  ["searches", "capacity failure with reason", { status: "failed", failure_code: "search_capacity_reached", capacity_reason: "low_demand" }, true],
  ["searches", "capacity failure without reason", { status: "failed", failure_code: "search_capacity_reached" }, false],
  ["searches", "capacity_reason on other failure", { ...failedSearch, capacity_reason: "low_demand" }, false],
  ["searches", "capacity_reason enum", { status: "failed", failure_code: "search_capacity_reached", capacity_reason: "x" }, false],
  ["searches", "complete with as_of", { status: "complete", as_of: NOW }, true],
  ["searches", "complete without as_of", { status: "complete" }, false],
  ["searches", "enriching without as_of", { status: "enriching" }, false],
  // search_products
  ["search_products", "unattributed", {}, true],
  ["search_products", "attributed page", { attribution: "provider_page_field", page: 2 }, true],
  ["search_products", "none with page", { page: 1 }, false],
  ["search_products", "attributed without page", { attribution: "single_page_request" }, false],
  ["search_products", "page 6", { attribution: "provider_page_field", page: 6 }, false],
  ["search_products", "position zero", { position: 0 }, false],
  ["search_products", "attribution enum", { attribution: "x", page: 1 }, false],
  // search_results
  ["search_results", "small payload", {}, true],
  ["search_results", "payload over 1.5 MB", { payload_json: "x".repeat(1_500_001) }, false],
  // fetch_snapshots
  ["fetch_snapshots", "requested fake", {}, true],
  ["fetch_snapshots", "provider enum", { provider: "x" }, false],
  ["fetch_snapshots", "status enum", { status: "x" }, false],
  ["fetch_snapshots", "pages_requested 0", { pages_requested: 0 }, false],
  ["fetch_snapshots", "evidence_kind enum", { evidence_kind: "x" }, false],
  ["fetch_snapshots", "requested brightdata without ref", { provider: "brightdata" }, true],
  ["fetch_snapshots", "triggered brightdata with ref", { provider: "brightdata", status: "triggered", provider_ref: "r1" }, true],
  ["fetch_snapshots", "triggered brightdata without ref", { provider: "brightdata", status: "triggered" }, false],
  ["fetch_snapshots", "ready brightdata without ref", { provider: "brightdata", status: "ready" }, false],
  ["fetch_snapshots", "ready fake without ref", { status: "ready" }, true],
  ["fetch_snapshots", "failed brightdata without ref", { provider: "brightdata", status: "failed" }, true],
  // page_fetch_state
  ["page_fetch_state", "never_fetched", {}, true],
  ["page_fetch_state", "fetched_with_results ok", { state: "fetched_with_results", evidence_kind: "single_page_request", ...fetched }, true],
  ["page_fetch_state", "fetched_with_results evidence none", { state: "fetched_with_results", evidence_kind: "none", ...fetched }, false],
  ["page_fetch_state", "fetched_with_results without fetched_at", { state: "fetched_with_results", evidence_kind: "provider_page_field", expires_at: NOW }, false],
  ["page_fetch_state", "fetched_with_results without expires_at", { state: "fetched_with_results", evidence_kind: "provider_page_field", fetched_at: NOW }, false],
  ["page_fetch_state", "fetched_empty with proof", { state: "fetched_empty", evidence_kind: "provider_page_field", ...fetched }, true],
  ["page_fetch_state", "fetched_empty evidence none", { state: "fetched_empty", evidence_kind: "none", ...fetched }, false],
  ["page_fetch_state", "never_fetched with fetched_at", { fetched_at: NOW }, false],
  ["page_fetch_state", "failed with fetched_at", { state: "failed", fetched_at: NOW }, false],
  ["page_fetch_state", "attribution_unknown evidence none", { state: "attribution_unknown" }, true],
  ["page_fetch_state", "state enum", { state: "x" }, false],
  ["page_fetch_state", "evidence enum", { evidence_kind: "x" }, false],
  ["page_fetch_state", "page 6", { page: 6 }, false],
  // jobs
  ["jobs", "queued", {}, true],
  ["jobs", "type enum", { type: "x" }, false],
  ["jobs", "status enum", { status: "x" }, false],
  ["jobs", "stage enum", { stage: "x" }, false],
  ["jobs", "succeeded with finished_at, no wake", { status: "succeeded", finished_at: NOW, wake_at: undefined }, true],
  ["jobs", "succeeded without finished_at", { status: "succeeded", wake_at: undefined }, false],
  ["jobs", "queued with finished_at", { finished_at: NOW }, false],
  ["jobs", "waiting without wake_at", { status: "waiting", wake_at: undefined }, false],
  ["jobs", "last_error_code ok", { last_error_code: "payload_invalid" }, true],
  ["jobs", "last_error_code enum", { last_error_code: "x" }, false],
  ["jobs", "error message 300 chars", { last_error_message: "m".repeat(300) }, true],
  ["jobs", "error message 301 chars", { last_error_message: "m".repeat(301) }, false],
  // recent_queries, rate_limit_counters, provider_state
  ["recent_queries", "default", {}, true],
  ["recent_queries", "marketplace enum", { marketplace: "CA" }, false],
  ["recent_queries", "curated 1", { curated: 1 }, true],
  ["recent_queries", "curated 2", { curated: 2 }, false],
  ["rate_limit_counters", "count 0", { count: 0 }, true],
  ["rate_limit_counters", "negative count", { count: -1 }, false],
  ["provider_state", "brightdata", {}, true],
  ["provider_state", "provider enum", { provider: "x" }, false],
  // budget_periods
  ["budget_periods", "month", {}, true],
  ["budget_periods", "provider enum", { provider: "x" }, false],
  ["budget_periods", "period_kind enum", { period_kind: "week" }, false],
  ["budget_periods", "unit enum", { unit: "x" }, false],
  ["budget_periods", "negative allowance", { allowance: -1, ceiling: 0 }, false],
  ["budget_periods", "margin above 100", { safety_margin_pct: 101 }, false],
  ["budget_periods", "ceiling above allowance", { ceiling: 5001 }, false],
  ["budget_periods", "tripped 2", { tripped: 2 }, false],
  ["budget_periods", "shadows_done 2", { shadows_done: 2 }, false],
  // budget_ledger state shapes
  ["budget_ledger", "reserved", {}, true],
  ["budget_ledger", "reserved needs units_reserved", ledger("reserved", {}), false],
  ["budget_ledger", "reserved with consumed", ledger("reserved", { units_reserved: 5, units_consumed: 1 }), false],
  ["budget_ledger", "reserved with uncertain", ledger("reserved", { units_reserved: 5, units_uncertain: 1 }), false],
  ["budget_ledger", "released holds nothing", ledger("released", {}), true],
  ["budget_ledger", "released with reserved", ledger("released", { units_reserved: 5 }), false],
  ["budget_ledger", "released with consumed", ledger("released", { units_consumed: 5 }), false],
  ["budget_ledger", "reconciled with consumed", ledger("reconciled", { units_consumed: 7 }), true],
  ["budget_ledger", "reconciled with reserved", ledger("reconciled", { units_reserved: 3, units_consumed: 7 }), false],
  ["budget_ledger", "reconciled with uncertain", ledger("reconciled", { units_uncertain: 3 }), false],
  ["budget_ledger", "uncertain_held", ledger("uncertain_held", { units_uncertain: 4 }), true],
  ["budget_ledger", "expired_unresolved keeps estimate and partial consumption", ledger("expired_unresolved", { units_consumed: 2 }), true],
  ["budget_ledger", "expired_unresolved with reserved", ledger("expired_unresolved", { units_reserved: 1 }), false],
  ["budget_ledger", "expired_unresolved with uncertain", ledger("expired_unresolved", { units_uncertain: 1 }), false],
  ["budget_ledger", "state enum", ledger("lost", {}), false],
  ["budget_ledger", "kind enum", { kind: "x" }, false],
  ["budget_ledger", "reservation needs snapshot_id", { snapshot_id: undefined }, false],
  ["budget_ledger", "seed without snapshot_id", ledger("reconciled", { snapshot_id: undefined, units_consumed: 3 }, "seed"), true],
  ["budget_ledger", "units_adjust on manual_adjustment", ledger("reconciled", { snapshot_id: undefined, units_adjust: -5 }, "manual_adjustment"), true],
  ["budget_ledger", "units_adjust on reservation", { units_adjust: -5 }, false],
  ["budget_ledger", "negative units_estimated", { units_estimated: -1 }, false],
  ["budget_ledger", "negative units_consumed", ledger("reconciled", { units_consumed: -1 }), false],
  // runtime_flags (seeded rows are removed first, see below)
  ["runtime_flags", "value 1", { value: 1 }, true],
  ["runtime_flags", "value 2", { value: 2 }, false],
  ["runtime_flags", "flag enum", { flag: "other" }, false],
];

describe("CHECK constraints (one accepted and one rejected row per rule)", () => {
  for (const [table, label, overrides, accepted] of cases) {
    it(`${table}: ${label} is ${accepted ? "accepted" : "rejected"}`, async () => {
      const ctx = await parents();
      if (table === "runtime_flags") await db.exec("DELETE FROM runtime_flags");
      const row = { ...builders[table]!(ctx), ...overrides };
      if (accepted) {
        const r = await insert(table, row);
        expect(r.meta.changes).toBeGreaterThanOrEqual(1);
      } else {
        await expect(insert(table, row)).rejects.toThrow(/CHECK constraint failed/);
      }
    });
  }

  it("covers every table", () => {
    const covered = new Set(cases.map((c) => c[0]));
    expect([...covered].sort()).toEqual(Object.keys(builders).sort());
  });
});
