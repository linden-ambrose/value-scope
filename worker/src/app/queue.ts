// queue() shell (M5 task C; queue-lifecycle.md 4.1, 11, 14). Routes a batch by queue name, runs the handlers sequentially
// (max_batch_size 1 in wrangler.jsonc, but any size is handled), and applies each returned ConsumerOutcome to its message
// EXACTLY once: ack() or retry({delaySeconds}). Never throws out of queue(): an escaped exception becomes a bounded-backoff
// retry; an unknown queue name retries every message (never an ack-drop) and alerts.
import type { ConsumerOutcome, DeliveryInfo } from "./types";
import { buildAppDeps, NUTRITION_MAX_DELIVERIES, SEARCH_MAX_DELIVERIES, type AppDeps } from "./compose";
import { handleNutritionDeadLetter, handleSearchDeadLetter } from "./dlq";
import type { EpochMs } from "@valuescope/contracts";
import { handleNutritionLookup } from "../queue/nutrition-consumer";
import { handleSearchAdvance } from "../queue/search-consumer";
import type { Env } from "../index";

export const QUEUE_NAMES = {
  search: "vs-search",
  searchDlq: "vs-search-dlq",
  nutrition: "vs-nutrition",
  nutritionDlq: "vs-nutrition-dlq",
} as const;

/** Queue retry delays: >= 1 s and <= 12 h (the verified maximum is 24 h; designed delays are <= 1 h). */
export const MAX_RETRY_DELAY_SECONDS = 43_200;

type Route = (body: unknown, delivery: DeliveryInfo, app: AppDeps) => Promise<ConsumerOutcome>;

interface RouteEntry { readonly route: Route; readonly maxDeliveries: number }
const ROUTE_TABLE: Readonly<Record<string, RouteEntry>> = {
  [QUEUE_NAMES.search]: {
    route: (b, d, app) => handleSearchAdvance(b, d, app.searchDeps(new AbortController().signal)),
    maxDeliveries: SEARCH_MAX_DELIVERIES,
  },
  [QUEUE_NAMES.nutrition]: {
    route: (b, d, app) => handleNutritionLookup(b, d, app.nutritionDeps(new AbortController().signal)),
    maxDeliveries: NUTRITION_MAX_DELIVERIES,
  },
  [QUEUE_NAMES.searchDlq]: { route: handleSearchDeadLetter, maxDeliveries: 4 },
  [QUEUE_NAMES.nutritionDlq]: { route: handleNutritionDeadLetter, maxDeliveries: 4 },
};

/** Own-property lookup only: `constructor`, `toString`, `__proto__` etc. are unknown queues, never inherited members. */
function routeOf(queue: string): RouteEntry | undefined {
  return Object.prototype.hasOwnProperty.call(ROUTE_TABLE, queue) ? ROUTE_TABLE[queue] : undefined;
}

/** queue-lifecycle 4.1: min(300, 5 * 2^(n-1)) seconds. */
export function shellBackoffSeconds(deliveryAttempt: number): number {
  const n = Number.isSafeInteger(deliveryAttempt) && deliveryAttempt >= 1 ? Math.min(deliveryAttempt, 10) : 1;
  return Math.min(300, 5 * 2 ** (n - 1));
}

function clampDelay(s: unknown): number {
  if (typeof s !== "number" || !Number.isFinite(s)) return 1;
  return Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(1, Math.ceil(s)));
}

/** message.attempts is UNVERIFIED (U9): anything but a positive integer reads as 1. */
function attemptsOf(m: { readonly attempts?: unknown }): number {
  const a = m.attempts;
  return typeof a === "number" && Number.isSafeInteger(a) && a >= 1 ? a : 1;
}

function isOutcome(o: unknown): o is ConsumerOutcome {
  if (typeof o !== "object" || o === null) return false;
  const k = (o as { kind?: unknown }).kind;
  return k === "ack" || (k === "retry" && typeof (o as { delaySeconds?: unknown }).delaySeconds === "number");
}

function safeAlert(app: AppDeps, code: string, fields: Record<string, string | number | boolean | null>): void {
  try {
    app.alerts.alert({ code, fields });
  } catch {
    /* swallowed */
  }
}

/** Applies one outcome; a second call for the same message is ignored. Runtime errors are alerted, never rethrown. */
function settler(msg: Message<unknown>, app: AppDeps, queue: string): (o: ConsumerOutcome) => void {
  let done = false;
  return (o) => {
    if (done) return;
    done = true;
    try {
      if (o.kind === "ack") msg.ack();
      else msg.retry({ delaySeconds: clampDelay(o.delaySeconds) });
    } catch {
      safeAlert(app, "queue_settle_failed", { queue, kind: o.kind });
    }
  };
}

async function processMessage(msg: Message<unknown>, queue: string, app: AppDeps): Promise<void> {
  const attempt = attemptsOf(msg);
  const settle = settler(msg, app, queue);
  const entry = routeOf(queue);
  if (entry === undefined) {
    settle({ kind: "retry", delaySeconds: shellBackoffSeconds(attempt), reason: "unknown_queue" });
    return;
  }
  try {
    const delivery: DeliveryInfo = { deliveryAttempt: attempt, maxDeliveries: entry.maxDeliveries, now: app.clock.now() as EpochMs };
    const out = await entry.route(msg.body, delivery, app);
    if (!isOutcome(out)) {
      safeAlert(app, "queue_invalid_outcome", { queue, deliveryAttempt: attempt });
      settle({ kind: "retry", delaySeconds: shellBackoffSeconds(attempt), reason: "invalid_outcome" });
      return;
    }
    settle(out);
  } catch (e) {
    safeAlert(app, "queue_handler_exception", { queue, deliveryAttempt: attempt, name: e instanceof Error ? e.name : "non_error" });
    settle({ kind: "retry", delaySeconds: shellBackoffSeconds(attempt), reason: "handler_exception" });
  }
}

/** Processes a batch over already-built deps (tests call this with injected clock/sink; production via handleQueueBatch). */
export async function runQueueBatch(batch: MessageBatch<unknown>, app: AppDeps): Promise<void> {
  const queue = typeof batch?.queue === "string" ? batch.queue : "";
  const messages = Array.isArray(batch?.messages) ? batch.messages : [];
  if (routeOf(queue) === undefined) {
    safeAlert(app, "unknown_queue", { queue: queue.slice(0, 64), messages: messages.length });
  }
  for (const msg of messages) {
    await processMessage(msg, queue, app);
  }
}

/** Production queue() entrypoint. Builds deps from env ONLY (no injected transport, no injected anything). */
export async function handleQueueBatch(batch: MessageBatch<unknown>, env: Env, _ctx: ExecutionContext): Promise<void> {
  let app: AppDeps;
  try {
    app = buildAppDeps(env);
  } catch {
    // cannot build deps (e.g. a missing binding): retry every message with backoff; nothing is acked
    for (const m of Array.isArray(batch?.messages) ? batch.messages : []) {
      try {
        m.retry({ delaySeconds: shellBackoffSeconds(attemptsOf(m)) });
      } catch {
        /* nothing else can be done */
      }
    }
    return;
  }
  await runQueueBatch(batch, app);
}
