import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as C from "@valuescope/contracts";
import type { EtagCapacityPart } from "@valuescope/contracts";
import * as I from "../../../src/internal/index";

/** Every enum array implemented in M0, keyed by the registry name (data-contracts.md section 15). */
const IMPLEMENTED: Record<string, readonly string[]> = {
  Marketplace: C.MARKETPLACES,
  IdentityKind: C.IDENTITY_KINDS,
  IdentityConfidence: C.IDENTITY_CONFIDENCES,
  AsinSource: C.ASIN_SOURCES,
  FieldState: C.FIELD_STATES,
  DataSource: C.DATA_SOURCES,
  NutritionSource: C.NUTRITION_SOURCES,
  Unit: C.UNITS,
  AvailabilityState: C.AVAILABILITY_STATES,
  SearchProviderId: I.SEARCH_PROVIDER_IDS,
  FetchStatus: I.FETCH_STATUSES,
  SnapshotStatus: I.SNAPSHOT_STATUSES,
  PageState: C.PAGE_STATES,
  PageEvidenceKind: C.PAGE_EVIDENCE_KINDS,
  PageCoverage: C.PAGE_COVERAGES,
  NutrientBasisKind: C.NUTRIENT_BASIS_KINDS,
  MatchMethod: C.MATCH_METHODS,
  MatchConfidence: C.MATCH_CONFIDENCES,
  NutritionLookupStatus: C.NUTRITION_LOOKUP_STATUSES,
  JobType: I.JOB_TYPES,
  JobStatus: I.JOB_STATUSES,
  JobStage: I.JOB_STAGES,
  JobFailureCode: I.JOB_FAILURE_CODES,
  SearchStatus: C.SEARCH_STATUSES,
  StageStatus: C.STAGE_STATUSES,
  SearchFailureCode: C.SEARCH_FAILURE_CODES,
  QueueMessageType: I.QUEUE_MESSAGE_TYPES,
  RankStatus: C.RANK_STATUSES,
  CapacityReason: C.CAPACITY_REASONS,
  UsageUnit: C.USAGE_UNITS,
  BudgetPeriodKind: C.BUDGET_PERIOD_KINDS,
  RuntimeFlagName: C.RUNTIME_FLAG_NAMES,
  LedgerEntryKind: C.LEDGER_ENTRY_KINDS,
  LedgerEntryState: C.LEDGER_ENTRY_STATES,
  SearchNoticeCode: C.SEARCH_NOTICE_CODES,
  UnrankableReason: C.UNRANKABLE_REASONS,
  UnverifiedReason: C.UNVERIFIED_REASONS,
  FreshnessState: C.FRESHNESS_STATES,
  ProviderErrorKind: I.PROVIDER_ERROR_KINDS,
  ApiErrorCode: C.API_ERROR_CODES,
};

/** Enum arrays that exist but are not registry rows (still checked for shape below). */
const EXTRA: Record<string, readonly (string | number)[]> = {
  ExtractionMethod: C.EXTRACTION_METHODS,
  MissingReason: C.MISSING_REASONS,
  AmbiguityReason: C.AMBIGUITY_REASONS,
  UnverifiedWhy: C.UNVERIFIED_WHYS,
  MassUnit: C.MASS_UNITS,
  VolumeUnit: C.VOLUME_UNITS,
  PagesRequested: C.PAGES_REQUESTED,
  RankWarning: C.RANK_WARNINGS,
  ComputationFormula: C.COMPUTATION_FORMULAS,
  QueryClass: I.QUERY_CLASSES,
};

interface RegistryRow { names: string[]; values: string[]; countHint: number | null }

function parseRegistry(md: string): RegistryRow[] {
  const start = md.indexOf("## 15. Enum registry");
  expect(start).toBeGreaterThan(-1);
  const rows: RegistryRow[] = [];
  for (const line of md.slice(start).split("\n")) {
    if (!line.startsWith("| `")) continue;
    const cells = line.split("|").map((c) => c.trim());
    const names = [...(cells[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
    const valueCell = cells[2] ?? "";
    const count = /\((\d+) values\)/.exec(valueCell);
    const firstPart = valueCell.split(" / ")[0] ?? "";
    const values = valueCell.startsWith("see section")
      ? []
      : [...firstPart.matchAll(/`([^`]+)`/g)].flatMap((m) => (m[1] ?? "").split(/\s+/));
    rows.push({ names, values, countHint: count ? Number(count[1]) : null });
  }
  return rows;
}

const registry = parseRegistry(readFileSync("../docs/data-contracts.md", "utf8"));

describe("docs drift: enum registry (data-contracts.md section 15)", () => {
  it("parses the registry", () => {
    expect(registry.length).toBeGreaterThanOrEqual(38);
  });

  it("every implemented registry enum has exactly the documented values, order and count", () => {
    const compared: string[] = [];
    for (const row of registry) {
      const name = row.names[0] ?? "";
      const impl = IMPLEMENTED[name];
      if (!impl) continue;
      compared.push(name);
      if (row.values.length > 0) {
        expect({ name, values: [...impl] }).toEqual({ name, values: row.values });
      } else if (row.countHint !== null) {
        expect({ name, count: impl.length }).toEqual({ name, count: row.countHint });
      }
    }
    expect(compared.length).toBe(registry.length); // all registry rows are implemented
  });

  it("every implemented name is a registry row", () => {
    const documented = new Set(registry.flatMap((r) => r.names));
    for (const name of Object.keys(IMPLEMENTED)) expect(documented.has(name)).toBe(true);
  });

  it("NutritionSource is the four documented nutrition sources", () => {
    expect([...C.NUTRITION_SOURCES]).toEqual(["listing_embedded", "usda_fdc", "open_food_facts", "label_extraction"]);
  });
});

/** Extract the string members, in order, of `export type <name> = ...;` from the fenced ts blocks of a doc. */
function parseUnion(md: string, name: string): string[] {
  const m = new RegExp(`export type ${name}\\s*=([^;]*);`).exec(md);
  if (!m) throw new Error(`union ${name} not found`);
  const body = (m[1] ?? "").split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
  return [...body.matchAll(/'([^']+)'/g)].map((x) => x[1] ?? "");
}

describe("docs drift: 'see section' registry rows compare values and order", () => {
  const md = readFileSync("../docs/data-contracts.md", "utf8");
  const cases: [string, readonly string[]][] = [
    ["JobFailureCode", I.JOB_FAILURE_CODES],
    ["ApiErrorCode", C.API_ERROR_CODES],
    ["UnrankableReason", C.UNRANKABLE_REASONS],
    ["UnverifiedReason", C.UNVERIFIED_REASONS],
  ];
  it.each(cases)("%s matches its doc union exactly", (name, arr) => {
    const doc = parseUnion(md, name);
    expect(doc.length).toBeGreaterThan(5);
    expect([...arr]).toEqual(doc);
  });
  it("a swapped or renamed member would fail", () => {
    const doc = parseUnion(md, "ApiErrorCode");
    const swapped: string[] = [...C.API_ERROR_CODES];
    [swapped[0], swapped[1]] = [swapped[1] ?? "", swapped[0] ?? ""];
    expect(swapped).not.toEqual(doc);
    const renamed = C.API_ERROR_CODES.map((v) => (v === "not_found" ? "missing" : v));
    expect(renamed).not.toEqual(doc);
    const synthetic = "export type X =\n | 'a' // c 'zzz'\n | 'b';";
    expect(parseUnion(synthetic, "X")).toEqual(["a", "b"]);
  });
});

describe("EtagCapacityPart is budget reasons only", () => {
  it("excludes low_demand at compile time", () => {
    const ok: EtagCapacityPart[] = ["0", "allowance_exhausted", "period_boundary"];
    // @ts-expect-error low_demand is a stale-serve reason, never a CapacityNotice reason
    const bad: EtagCapacityPart = "low_demand";
    expect(ok.length + (bad ? 1 : 0)).toBe(4);
  });
});

describe("enum array shape", () => {
  it.each(Object.entries({ ...IMPLEMENTED, ...EXTRA }))("%s is non-empty with unique values", (_name, arr) => {
    expect(arr.length).toBeGreaterThan(0);
    expect(new Set(arr).size).toBe(arr.length);
  });
});
