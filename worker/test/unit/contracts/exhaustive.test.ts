import { describe, expect, it } from "vitest";
import {
  CAPACITY_REASONS, FIELD_STATES, MATCH_CONFIDENCES, PAGE_STATES, RANK_STATUSES, SEARCH_STATUSES, STAGE_STATUSES,
  type CapacityReason, type FieldState, type MatchConfidence, type PageState, type RankStatus, type SearchStatus, type StageStatus,
} from "@valuescope/contracts";
import { JOB_STATUSES, type JobStatus } from "../../../src/internal/index";

function assertNever(x: never): never {
  throw new Error(`unhandled enum value: ${String(x)}`);
}

// Each switch has no default: adding an enum value makes `assertNever` fail to compile.
const searchStatus = (s: SearchStatus): string => {
  switch (s) {
    case "queued": case "fetching": case "enriching": return "active";
    case "complete": case "partial": case "failed": return "terminal";
    default: return assertNever(s);
  }
};
const stageStatus = (s: StageStatus): string => {
  switch (s) {
    case "pending": case "running": case "done": case "failed": case "skipped": return s;
    default: return assertNever(s);
  }
};
const jobStatus = (s: JobStatus): string => {
  switch (s) {
    case "queued": case "running": case "waiting": case "succeeded": case "failed": case "canceled": return s;
    default: return assertNever(s);
  }
};
const pageState = (s: PageState): string => {
  switch (s) {
    case "never_fetched": case "fetched_with_results": case "fetched_empty": case "failed": case "incomplete": case "attribution_unknown": return s;
    default: return assertNever(s);
  }
};
const fieldState = (s: FieldState): string => {
  switch (s) {
    case "missing": case "ambiguous": case "unverified": case "verified": return s;
    default: return assertNever(s);
  }
};
const matchConfidence = (s: MatchConfidence): string => {
  switch (s) {
    case "verified": case "high": case "medium": case "low": return s;
    default: return assertNever(s);
  }
};
const rankStatus = (s: RankStatus): string => {
  switch (s) {
    case "ranked": case "ranked_unverified": case "unrankable": return s;
    default: return assertNever(s);
  }
};
const capacityReason = (s: CapacityReason): string => {
  switch (s) {
    case "allowance_exhausted": case "headroom_reserved": case "scraping_disabled": case "period_boundary": case "low_demand": return s;
    default: return assertNever(s);
  }
};

describe("exhaustive switches over main enums", () => {
  it("handle every value of every array without throwing", () => {
    for (const s of SEARCH_STATUSES) expect(searchStatus(s)).toBeTruthy();
    for (const s of STAGE_STATUSES) expect(stageStatus(s)).toBe(s);
    for (const s of JOB_STATUSES) expect(jobStatus(s)).toBe(s);
    for (const s of PAGE_STATES) expect(pageState(s)).toBe(s);
    for (const s of FIELD_STATES) expect(fieldState(s)).toBe(s);
    for (const s of MATCH_CONFIDENCES) expect(matchConfidence(s)).toBe(s);
    for (const s of RANK_STATUSES) expect(rankStatus(s)).toBe(s);
    for (const s of CAPACITY_REASONS) expect(capacityReason(s)).toBe(s);
  });
  it("searchStatus classifies terminal states", () => {
    expect(SEARCH_STATUSES.filter((s) => searchStatus(s) === "terminal")).toEqual(["complete", "partial", "failed"]);
  });
});
