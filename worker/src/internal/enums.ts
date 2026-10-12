// INTERNAL enums (data-contracts.md sections 5, 7, 9, 10, 13). Never imported by packages/contracts.
export const SEARCH_PROVIDER_IDS = ["brightdata", "creators_api", "fake"] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDER_IDS)[number];

export const FETCH_STATUSES = ["pending", "running", "ready", "failed", "canceled"] as const;
export type FetchStatus = (typeof FETCH_STATUSES)[number];

export const SNAPSHOT_STATUSES = ["requested", "triggered", "ready", "ingested", "failed", "canceled"] as const;
export type SnapshotStatus = (typeof SNAPSHOT_STATUSES)[number];

export const JOB_TYPES = ["search_fetch"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const JOB_STATUSES = ["queued", "running", "waiting", "succeeded", "failed", "canceled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_STAGES = ["trigger", "poll", "ingest", "finalize"] as const;
export type JobStage = (typeof JOB_STAGES)[number];

export const JOB_FAILURE_CODES = [
  "trigger_rejected", "trigger_retries_exhausted", "trigger_outcome_unknown", "snapshot_failed", "snapshot_canceled",
  "snapshot_deadline_exceeded", "download_failed", "payload_invalid", "ingest_failed", "search_capacity_reached",
  "provider_disabled", "canceled_by_admin", "internal_error",
] as const;
export type JobFailureCode = (typeof JOB_FAILURE_CODES)[number];

export const QUEUE_MESSAGE_TYPES = ["search.advance", "nutrition.lookup"] as const;
export type QueueMessageType = (typeof QUEUE_MESSAGE_TYPES)[number];

export const PROVIDER_ERROR_KINDS = ["transient", "permanent", "rate_limited", "outcome_unknown", "invalid_payload"] as const;
export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

/** provider-budget.md section 5.2; selects the share limit. Not in the data-contracts registry. */
export const QUERY_CLASSES = ["public_new", "repeat", "curated"] as const;
export type QueryClass = (typeof QUERY_CLASSES)[number];
