import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ASIN_SOURCES, AVAILABILITY_STATES, BUDGET_PERIOD_KINDS, CAPACITY_REASONS, FIELD_STATES, IDENTITY_CONFIDENCES,
  IDENTITY_KINDS, LEDGER_ENTRY_KINDS, LEDGER_ENTRY_STATES, MARKETPLACES, MATCH_CONFIDENCES, MATCH_METHODS,
  NUTRIENT_BASIS_KINDS, NUTRITION_LOOKUP_STATUSES, NUTRITION_SOURCES, PAGE_COVERAGES, PAGE_EVIDENCE_KINDS,
  PAGE_STATES, RUNTIME_FLAG_NAMES, SEARCH_FAILURE_CODES, SEARCH_STATUSES, STAGE_STATUSES, UNITS, USAGE_UNITS,
} from "@valuescope/contracts";
import {
  JOB_FAILURE_CODES, JOB_STAGES, JOB_STATUSES, JOB_TYPES, SEARCH_PROVIDER_IDS, SNAPSHOT_STATUSES,
} from "../../src/internal";
import { NUTRIENT_ROW_STATES, NUTRIENT_ROW_UNITS } from "../../src/db/nutrient-rows";
import { LABEL_STATES } from "../../src/domain/label-eligibility";
import { extractCheckLists } from "./helpers/sql-checks";

type Mode = "exact" | "subset";
interface Mapped { values: readonly (string | number)[]; mode?: Mode }

// "table.column" -> TS enum. exact = same members in the same (documented) order.
// subset = SQL list is an intentionally narrower subset of the TS enum (same order not required).
const MAPPING: Record<string, Mapped> = {
  "products.marketplace": { values: MARKETPLACES },
  "products.identity_kind": { values: IDENTITY_KINDS },
  "products.identity_confidence": { values: IDENTITY_CONFIDENCES },
  "products.asin_source": { values: ASIN_SOURCES },
  "products.latest_availability": { values: AVAILABILITY_STATES },
  "products.latest_price_state": { values: FIELD_STATES, mode: "subset" }, // price is never 'ambiguous'
  "price_observations.availability": { values: AVAILABILITY_STATES },
  "price_observations.price_state": { values: FIELD_STATES, mode: "subset" },
  "nutrition_records.source": { values: NUTRITION_SOURCES },
  "nutrition_records.basis_kind": { values: NUTRIENT_BASIS_KINDS },
  "nutrition_records.serving_unit": { values: UNITS },
  "nutrition_matches.source": { values: NUTRITION_SOURCES },
  "nutrition_matches.method": { values: MATCH_METHODS },
  "nutrition_matches.confidence": { values: MATCH_CONFIDENCES },
  "nutrition_lookups.status": { values: NUTRITION_LOOKUP_STATUSES },
  "searches.marketplace": { values: MARKETPLACES },
  "searches.status": { values: SEARCH_STATUSES },
  "searches.failure_code": { values: SEARCH_FAILURE_CODES },
  "searches.capacity_reason": { values: CAPACITY_REASONS },
  "searches.listing_stage": { values: STAGE_STATUSES },
  "searches.nutrition_stage": { values: STAGE_STATUSES },
  "searches.page_coverage": { values: PAGE_COVERAGES },
  "search_products.attribution": { values: PAGE_EVIDENCE_KINDS },
  "fetch_snapshots.provider": { values: SEARCH_PROVIDER_IDS },
  "fetch_snapshots.status": { values: SNAPSHOT_STATUSES },
  "fetch_snapshots.evidence_kind": { values: PAGE_EVIDENCE_KINDS },
  "page_fetch_state.state": { values: PAGE_STATES },
  "page_fetch_state.evidence_kind": { values: PAGE_EVIDENCE_KINDS },
  "jobs.type": { values: JOB_TYPES },
  "jobs.status": { values: JOB_STATUSES },
  "jobs.stage": { values: JOB_STAGES },
  "jobs.last_error_code": { values: JOB_FAILURE_CODES },
  "recent_queries.marketplace": { values: MARKETPLACES },
  "budget_periods.provider": { values: SEARCH_PROVIDER_IDS },
  "budget_periods.period_kind": { values: BUDGET_PERIOD_KINDS },
  "budget_periods.unit": { values: USAGE_UNITS },
  "budget_ledger.kind": { values: LEDGER_ENTRY_KINDS },
  "budget_ledger.state": { values: LEDGER_ENTRY_STATES },
  "runtime_flags.flag": { values: RUNTIME_FLAG_NAMES },
  "nutrition_nutrients.state": { values: NUTRIENT_ROW_STATES },
  "nutrition_nutrients.unit": { values: NUTRIENT_ROW_UNITS },
  "label_evidence.state": { values: LABEL_STATES }, // M29 (0004)
};

// CHECK lists with no TypeScript enum counterpart. Every entry needs a reason.
const NON_ENUM_ALLOWLIST: Record<string, string> = {
  "product_identifiers.kind": "storage-only identifier kinds (asin/gtin/url_hash); no contract enum",
  "nutrition_records.basis_issue": "storage-only marker (mixed/unknown) for a missing basis; no contract enum",
  "nutrition_records.label_source_kind": "future label-extraction provenance; not in contracts yet",
  "nutrition_records.extraction_method": "label-extraction methods (ocr/vision_model/...) differ from the field EXTRACTION_METHODS enum on purpose",
  "nutrition_records.label_confirmation": "future label-extraction confirmation; not in contracts yet",
  "nutrition_matches.verified": "0/1 boolean flag",
  "recent_queries.curated": "0/1 boolean flag",
  "provider_state.provider": "nutrition/scrape providers for cooldowns (usda_fdc/open_food_facts/brightdata); no single contract enum",
  "budget_periods.tripped": "0/1 boolean flag",
  "budget_periods.shadows_done": "0/1 boolean flag",
  "runtime_flags.value": "0/1 boolean flag",
  "nutrition_nutrients.qualifier": "single-member storage qualifier ('approximate'); validated by the nutrient-rows writer",
};

/** Returns a list of human-readable problems; empty when the SQL and TS enums agree. */
export function findDrift(
  sql: string,
  mapping: Record<string, Mapped>,
  allowlist: Record<string, string>,
): string[] {
  const lists = extractCheckLists(sql);
  const problems: string[] = [];
  for (const [key, sqlValues] of Object.entries(lists)) {
    const mapped = mapping[key];
    if (!mapped) {
      if (!(key in allowlist)) problems.push(`${key}: CHECK list has no TS mapping and is not allowlisted`);
      continue;
    }
    const ts = mapped.values.map(String);
    if (mapped.mode === "subset") {
      const extra = sqlValues.filter((v) => !ts.includes(v));
      if (extra.length > 0) problems.push(`${key}: SQL values not in TS enum: ${extra.join(",")}`);
    } else if (JSON.stringify(sqlValues) !== JSON.stringify(ts)) {
      problems.push(`${key}: SQL [${sqlValues.join(",")}] != TS [${ts.join(",")}]`);
    }
  }
  for (const key of Object.keys(mapping)) if (!(key in lists)) problems.push(`${key}: mapped but absent from the migration`);
  for (const key of Object.keys(allowlist)) if (!(key in lists)) problems.push(`${key}: allowlisted but absent from the migration`);
  return problems;
}

// The schema is the ordered concatenation of every migration; a later CREATE TABLE of a table (0002 rebuilds jobs) wins.
const sql = readdirSync("migrations")
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort()
  .map((f) => readFileSync(`migrations/${f}`, "utf8"))
  .join("\n");

describe("SQL CHECK enums vs TypeScript enums", () => {
  it("the migration matches the contracts (exact order, or documented subset)", () => {
    expect(findDrift(sql, MAPPING, NON_ENUM_ALLOWLIST)).toEqual([]);
  });

  it("mapping and allowlist do not overlap and every allowlist entry has a reason", () => {
    for (const [k, reason] of Object.entries(NON_ENUM_ALLOWLIST)) {
      expect(k in MAPPING).toBe(false);
      expect(reason.length).toBeGreaterThan(10);
    }
  });

  it("detects a changed SQL value", () => {
    const mutated = sql.replace("'expired_unresolved'", "'expired_open'");
    expect(findDrift(mutated, MAPPING, NON_ENUM_ALLOWLIST)).toEqual([expect.stringContaining("budget_ledger.state")]);
  });

  it("detects a changed TS array", () => {
    const mapping = { ...MAPPING, "jobs.stage": { values: [...JOB_STAGES, "extra"] } };
    expect(findDrift(sql, mapping, NON_ENUM_ALLOWLIST)).toEqual([expect.stringContaining("jobs.stage")]);
  });

  it("detects a subset-mode column with an unknown SQL value", () => {
    const mutated = sql.replace("'missing','unverified','verified'", "'missing','unverified','verified','bogus'");
    expect(findDrift(mutated, MAPPING, NON_ENUM_ALLOWLIST).length).toBeGreaterThan(0);
  });

  it("guard: a new CHECK list without mapping or allowlist fails", () => {
    const extended = `${sql}\nCREATE TABLE zz_new (kind TEXT CHECK (kind IN ('a','b')));`;
    expect(findDrift(extended, MAPPING, NON_ENUM_ALLOWLIST)).toEqual(["zz_new.kind: CHECK list has no TS mapping and is not allowlisted"]);
  });

  it("guard: stale mapping or allowlist entries fail", () => {
    expect(findDrift(sql, { ...MAPPING, "x.y": { values: ["a"] } }, NON_ENUM_ALLOWLIST)).toEqual(["x.y: mapped but absent from the migration"]);
    expect(findDrift(sql, MAPPING, { ...NON_ENUM_ALLOWLIST, "x.z": "stale entry reason" })).toEqual(["x.z: allowlisted but absent from the migration"]);
  });
});
