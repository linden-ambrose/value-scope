// Nutrition fan-out (queue-lifecycle.md section 6, database-design.md H10). Runs after the listing is finalized.
// Writes NOTHING except (optionally) the materialised first result when there is nothing to look up: lookup rows are created
// by the consumer's claim (H11), so a producer failure leaves the lookups unclaimed and the sweeper re-sends them. Nothing is
// ever partially marked.
import type { IdempotencyKey, ProductId, SearchId } from "@valuescope/contracts";
import type { Clock, Db } from "../db/core";
import { finalizeNutrition, MAX_NUTRITION_MESSAGE_PRODUCTS, selectNutritionFanOut } from "../db/nutrition";
import type { MaterialiseContext } from "../db/nutrition";
import type { NutritionLookupMessage } from "../internal/queue";
import { validateQueueMessage } from "../internal/validate-queue";
import type { QueueProducer } from "../app/types";

/** Injected id generators (no Math.random / crypto in this module; tests pass deterministic ones). */
export interface FanOutIds {
  messageId(): string;
  traceId(): string;
}

export interface FanOutOptions {
  /** Products per message, 1..5 (NUTRITION_BATCH_SIZE). */
  readonly batchSize?: number;
  readonly origin?: NutritionLookupMessage["origin"];
  /** When nothing needs a lookup, materialise once so a fully-fresh search can complete. */
  readonly materialise?: MaterialiseContext;
}

export interface FanOutResult {
  readonly selected: number;
  readonly messages: number;
  readonly sent: number;
  /** A send threw: the remaining messages were NOT sent (the sweeper re-sends unclaimed lookups). */
  readonly producerFailed: boolean;
  /** A message failed local validation (bad id from the generators or the search id) and was not sent. */
  readonly invalid: number;
}

/** The round carried by fan-out messages: lookup rows are created at claim, so a first message observes round 1 (informational). */
const FANOUT_ROUND = 1;

export async function fanOutNutrition(
  db: Db, clock: Clock, searchId: SearchId, producer: QueueProducer<NutritionLookupMessage>,
  ids: FanOutIds, opts: FanOutOptions = {},
): Promise<FanOutResult> {
  const batch = Math.min(MAX_NUTRITION_MESSAGE_PRODUCTS, Math.max(1, Math.trunc(opts.batchSize ?? MAX_NUTRITION_MESSAGE_PRODUCTS)));
  const selected = await selectNutritionFanOut(db, clock, searchId);
  if (selected.length === 0) {
    if (opts.materialise !== undefined) await finalizeNutrition(db, clock, searchId, opts.materialise);
    return { selected: 0, messages: 0, sent: 0, producerFailed: false, invalid: 0 };
  }
  const unique = [...new Set(selected)];
  const groups: ProductId[][] = [];
  for (let i = 0; i < unique.length; i += batch) groups.push(unique.slice(i, i + batch));

  let sent = 0;
  let invalid = 0;
  let producerFailed = false;
  for (let i = 0; i < groups.length; i++) {
    const productIds = groups[i] as ProductId[];
    const body: NutritionLookupMessage = {
      v: 1,
      type: "nutrition.lookup",
      messageId: ids.messageId(),
      idempotencyKey: `nutrition.lookup:${searchId}:${i}:${FANOUT_ROUND}` as IdempotencyKey,
      enqueuedAt: clock.now(),
      origin: opts.origin ?? "consumer",
      traceId: ids.traceId(),
      resend: 0,
      searchId,
      productIds,
      round: FANOUT_ROUND,
    };
    if (!validateQueueMessage(body).ok) {
      invalid++;
      continue;
    }
    try {
      await producer.send(body);
      sent++;
    } catch {
      producerFailed = true;
      break;
    }
  }
  return { selected: unique.length, messages: groups.length, sent, producerFailed, invalid };
}
