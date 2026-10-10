// Job row (data-contracts.md section 9). INTERNAL.
import type { EpochMs, IdempotencyKey, JobId, SearchId, SnapshotId } from "@valuescope/contracts";
import type { JobFailureCode, JobStage, JobStatus, JobType } from "./enums";

export interface SearchJob {
  readonly jobId: JobId;
  readonly type: JobType;
  readonly searchId: SearchId;
  readonly idempotencyKey: IdempotencyKey; // 'search_fetch:<searchId>' (UNIQUE)
  readonly status: JobStatus;
  readonly stage: JobStage;
  readonly attempts: number; // total consumer executions (lease claims)
  readonly maxAttempts: number;
  readonly stageAttempts: number; // consecutive failures in the current stage
  readonly resendCount: number; // sweeper re-sends; > 5 fails the job
  readonly triggerAttempts: number;
  readonly pollCount: number;
  readonly snapshotId: SnapshotId | null;
  readonly leaseUntil: EpochMs | null;
  readonly nextAttemptAt: EpochMs | null;
  readonly wakeAt: EpochMs | null;
  readonly deadlineAt: EpochMs;
  readonly enqueuedAt: EpochMs | null;
  readonly lastError: { readonly code: JobFailureCode; readonly message: string; readonly at: EpochMs } | null; // sanitised, <= 300 chars
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly finishedAt: EpochMs | null;
}
