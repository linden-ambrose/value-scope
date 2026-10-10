// Pagination evidence (data-contracts.md section 7). INTERNAL.
import type { EpochMs, PageEvidenceKind, PageState, SearchId, SnapshotId } from "@valuescope/contracts";

export interface PaginationEvidence {
  readonly pagesRequested: number; // 1..5
  readonly pagesAttributable: number; // pages with state fetched_with_results | fetched_empty
  readonly evidenceKind: PageEvidenceKind; // strongest kind observed ('none' if no record attributed)
  readonly unattributedRecordCount: number;
  readonly perPageRecordCounts: readonly number[]; // length === pagesRequested; index 0 = page 1
  readonly fetchedAt: EpochMs;
  readonly snapshotRef: SnapshotId;
}

export interface PageFetchState {
  readonly searchId: SearchId;
  readonly page: number;
  readonly state: PageState;
  readonly recordCount: number;
  readonly evidenceKind: PageEvidenceKind;
  readonly fetchedAt: EpochMs | null;
  readonly expiresAt: EpochMs | null;
  readonly snapshotRef: SnapshotId | null;
}
