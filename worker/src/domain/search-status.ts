// SearchStatus derivation (data-contracts.md section 9). Pure: no time, no I/O.
import type { PageCoverage, SearchStatus, StageStatus } from "@valuescope/contracts";
import type { JobStatus } from "../internal/enums";

export interface SearchStatusInput {
  readonly jobStatus: JobStatus;
  /** Provider ref stored: trigger accepted. Only meaningful while the job has not finished. */
  readonly triggerAccepted: boolean;
  readonly productsTotal: number;
  /** Nutrition-pending products of the search (no lookup row, `in_progress` or `retry_wait`). */
  readonly pending: number;
  readonly pageCoverage: PageCoverage;
  /** nutrition_deadline_at < now (the caller compares times; this module never reads a clock). */
  readonly nutritionDeadlinePassed: boolean;
}

/** Pure status of one search from its current facts. The caller applies rule 5 (`failed` is never overwritten) via `nextSearchStatus`. */
export function deriveSearchStatus(i: SearchStatusInput): SearchStatus {
  if (i.jobStatus === "failed" || i.jobStatus === "canceled") return "failed";
  if (i.jobStatus !== "succeeded") return i.triggerAccepted ? "fetching" : "queued";
  // finalize done
  if (i.productsTotal === 0) return i.pageCoverage === "full" ? "complete" : "partial";
  if (i.pending > 0) return i.nutritionDeadlinePassed ? "partial" : "enriching";
  return i.pageCoverage === "full" ? "complete" : "partial";
}

/** Rule 5: `failed` is never overwritten by later events. Everything else follows the derivation. */
export function nextSearchStatus(current: SearchStatus, i: SearchStatusInput): SearchStatus {
  return current === "failed" ? "failed" : deriveSearchStatus(i);
}

export function isTerminalSearchStatus(s: SearchStatus): boolean {
  return s === "complete" || s === "partial" || s === "failed";
}

/** Stage statuses exposed as `progress` (section 9, "Stage status exposed to the frontend"). */
export function deriveProgress(status: SearchStatus, i: Pick<SearchStatusInput, "productsTotal" | "pending">): {
  listing: StageStatus; nutrition: StageStatus;
} {
  switch (status) {
    case "queued": return { listing: "pending", nutrition: "pending" };
    case "fetching": return { listing: "running", nutrition: "pending" };
    case "failed": return { listing: "failed", nutrition: "pending" };
    case "enriching": return { listing: "done", nutrition: "running" };
    case "complete":
    case "partial":
      if (i.productsTotal === 0) return { listing: "done", nutrition: "skipped" };
      return { listing: "done", nutrition: i.pending > 0 ? "running" : "done" };
  }
}
