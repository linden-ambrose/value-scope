import { describe, expect, it } from "vitest";
import type { PageCoverage, SearchStatus } from "@valuescope/contracts";
import { JOB_STATUSES } from "../../../src/internal/enums";
import { deriveProgress, deriveSearchStatus, isTerminalSearchStatus, nextSearchStatus } from "../../../src/domain/search-status";
import type { SearchStatusInput } from "../../../src/domain/search-status";

const COVERAGES: PageCoverage[] = ["full", "partial", "unattributed"];

/** Independent oracle written directly from the rule table. */
function oracle(i: SearchStatusInput): SearchStatus {
  const succeeded = i.jobStatus === "succeeded";
  if (i.jobStatus === "failed" || i.jobStatus === "canceled") return "failed";
  if (!succeeded) return i.triggerAccepted ? "fetching" : "queued";
  const full = i.pageCoverage === "full";
  if (i.productsTotal > 0 && i.pending > 0) return i.nutritionDeadlinePassed ? "partial" : "enriching";
  return full ? "complete" : "partial";
}

const grid: SearchStatusInput[] = [];
for (const jobStatus of JOB_STATUSES)
  for (const triggerAccepted of [false, true])
    for (const productsTotal of [0, 1, 50])
      for (const pending of [0, 1, 50])
        for (const pageCoverage of COVERAGES)
          for (const nutritionDeadlinePassed of [false, true])
            grid.push({ jobStatus, triggerAccepted, productsTotal, pending, pageCoverage, nutritionDeadlinePassed });

describe("deriveSearchStatus", () => {
  it("matches the rule table over the generated grid", () => {
    expect(grid.length).toBe(6 * 2 * 3 * 3 * 3 * 2);
    for (const i of grid) expect(deriveSearchStatus(i), JSON.stringify(i)).toBe(oracle(i));
  });
  it("named rows of the table", () => {
    const base: SearchStatusInput = { jobStatus: "succeeded", triggerAccepted: true, productsTotal: 10, pending: 0, pageCoverage: "full", nutritionDeadlinePassed: false };
    expect(deriveSearchStatus({ ...base, jobStatus: "queued", triggerAccepted: false })).toBe("queued");
    expect(deriveSearchStatus({ ...base, jobStatus: "running" })).toBe("fetching");
    expect(deriveSearchStatus({ ...base, pending: 3 })).toBe("enriching");
    expect(deriveSearchStatus(base)).toBe("complete");
    expect(deriveSearchStatus({ ...base, pageCoverage: "partial" })).toBe("partial");
    expect(deriveSearchStatus({ ...base, pending: 3, nutritionDeadlinePassed: true })).toBe("partial");
    expect(deriveSearchStatus({ ...base, jobStatus: "failed" })).toBe("failed");
    expect(deriveSearchStatus({ ...base, productsTotal: 0, pending: 0 })).toBe("complete");
    expect(deriveSearchStatus({ ...base, productsTotal: 0, pending: 0, pageCoverage: "unattributed" })).toBe("partial");
  });
  it("partial-by-deadline upgrades to complete only when pending=0 and coverage full (rule 4)", () => {
    const late: SearchStatusInput = { jobStatus: "succeeded", triggerAccepted: true, productsTotal: 5, pending: 2, pageCoverage: "full", nutritionDeadlinePassed: true };
    expect(deriveSearchStatus(late)).toBe("partial");
    expect(deriveSearchStatus({ ...late, pending: 0 })).toBe("complete");
    expect(deriveSearchStatus({ ...late, pending: 0, pageCoverage: "partial" })).toBe("partial");
  });
  it("failed is never overwritten (rule 5) and terminal flags", () => {
    for (const i of grid) expect(nextSearchStatus("failed", i)).toBe("failed");
    expect(nextSearchStatus("enriching", grid[grid.length - 1]!)).toBe(deriveSearchStatus(grid[grid.length - 1]!));
    expect(["queued", "fetching", "enriching"].some((s) => isTerminalSearchStatus(s as SearchStatus))).toBe(false);
    expect(["complete", "partial", "failed"].every((s) => isTerminalSearchStatus(s as SearchStatus))).toBe(true);
  });
});

describe("deriveProgress", () => {
  it("maps statuses to stage statuses", () => {
    expect(deriveProgress("queued", { productsTotal: 0, pending: 0 })).toEqual({ listing: "pending", nutrition: "pending" });
    expect(deriveProgress("fetching", { productsTotal: 0, pending: 0 })).toEqual({ listing: "running", nutrition: "pending" });
    expect(deriveProgress("enriching", { productsTotal: 4, pending: 2 })).toEqual({ listing: "done", nutrition: "running" });
    expect(deriveProgress("complete", { productsTotal: 4, pending: 0 })).toEqual({ listing: "done", nutrition: "done" });
    expect(deriveProgress("partial", { productsTotal: 4, pending: 0 })).toEqual({ listing: "done", nutrition: "done" });
    expect(deriveProgress("partial", { productsTotal: 4, pending: 2 })).toEqual({ listing: "done", nutrition: "running" });
    expect(deriveProgress("complete", { productsTotal: 0, pending: 0 })).toEqual({ listing: "done", nutrition: "skipped" });
    expect(deriveProgress("failed", { productsTotal: 0, pending: 0 }).listing).toBe("failed");
  });
});
