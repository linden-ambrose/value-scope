// Stage library (M4 P4). No queue plumbing, no composition root, no handlers (those are M5).
export {
  evaluateLiveGate, evaluateLiveGateFromEnv, evaluateEffectiveSwitch, runtimeFlagsOpen, startGuarded, pollGuarded, fetchPartGuarded, fetchPartForRecovery,
  pollForRecovery,
} from "./gate";
export type { LiveGate, LiveGateClosedReason, EffectiveSwitch, SwitchClosedReason, GuardedStart, GuardedStartDeps, GuardedStartInput, GuardedCall, StartCallOutcome } from "./gate";
export { runTriggerStage, FIRST_POLL_DELAY_MS, MIN_RATE_LIMIT_RETRY_MS } from "./trigger";
export type { TriggerStageInput, TriggerStageResult, NextAction } from "./trigger";
export {
  runIngestStage, pollDelaySeconds, POLL_WINDOW_MS, UNKNOWN_STATUS_LIMIT, POLL_ERROR_LIMIT, DOWNLOAD_ERROR_LIMIT, PAYLOAD_RETRY_LIMIT,
  DEFAULT_MAX_PARTS_PER_INVOCATION, MAX_PARTS_HARD_CAP, MAX_PRIOR_STATEMENTS, PROVIDER_DISABLED_JOB_CODE, PROVIDER_DISABLED_LISTING_CODE,
} from "./ingest";
export type { IngestStageInput, IngestStageResult, DeliveredExceedsEstimateAlert, FailureEffects } from "./ingest";
export { createD1RunStore, isRunBinding, isRecoveryBinding, readRecoveryBinding } from "./run-store";
export type {
  RunStore, RunBinding, BindingResult, BindingRefusal, ReservationRow, RescheduleRequest, RecoveryBinding, RecoveryBindingResult, RecoveryRefusal,
} from "./run-store";
export type { StageDeps, BudgetOps } from "./deps";
export { MAX_RETRY_DELAY_MS } from "./deps";
export {
  STATEMENT_HARD_LIMIT, SOFT_STOP, FAILURE_RESERVE, PART_STATEMENT_BUDGET, DEFAULT_PART_SIZE, countingDb, partStatements, worstPartStatements,
} from "./statements";
export type { StatementCounter } from "./statements";
