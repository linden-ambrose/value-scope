// Queue messages (data-contracts.md section 10). INTERNAL.
import type { EpochMs, IdempotencyKey, JobId, ProductId, SearchId } from "@valuescope/contracts";
import type { JobStage } from "./enums";

export interface MessageBase {
  readonly v: 1;
  readonly messageId: string; // random, for log correlation
  readonly idempotencyKey: IdempotencyKey; // validated on receipt; D1 state is authoritative
  readonly enqueuedAt: EpochMs;
  readonly origin: "api" | "consumer" | "sweeper";
  readonly traceId: string;
  readonly resend: number; // jobs.resend_count at send time (search.advance); 0 for nutrition; bounded
}

/** SEARCH_QUEUE. ONE logical message per job; `stage` is diagnostic only. */
export interface SearchAdvanceMessage extends MessageBase {
  readonly type: "search.advance";
  readonly jobId: JobId;
  readonly searchId: SearchId;
  readonly stage: JobStage;
}

/** NUTRITION_QUEUE. 1..NUTRITION_BATCH_SIZE products per message (default 5). */
export interface NutritionLookupMessage extends MessageBase {
  readonly type: "nutrition.lookup";
  readonly searchId: SearchId | null; // null when sent by the sweeper
  readonly productIds: readonly ProductId[]; // 1..5, unique
  readonly round: number; // nutrition_lookups.round the sender observed
}

export type QueueMessage = SearchAdvanceMessage | NutritionLookupMessage;

/** Consumer-side delivery metadata (not in the body). */
export interface DeliveryContext {
  readonly deliveryAttempt: number; // from the queue runtime (message.attempts); UNVERIFIED property name (U9)
  readonly maxDeliveries: number; // consumer max_retries + 1 as configured
  readonly now: EpochMs;
}
