// M5 integration seam (Overseer-owned, FROZEN). Handlers are pure-ish async functions over injected deps that RETURN a
// ConsumerOutcome; only the queue() shell (app/queue.ts) applies ack/retry to the runtime message. No handler imports a
// global fetch, constructs a provider, reads env, or touches `message.ack/retry` directly.
// F1 (user decision, option B): when SCRAPING_ENABLED is not exactly "true" (or the validated config/live transport is
// missing) NO provider traffic of ANY kind (start, poll, download) happens; a started run keeps its provider_ref and its
// reservation; it is HELD through the existing failRun path with the distinct failure code PROVIDER_DISABLED_CODE,
// never released, never retried in a loop. Recovery is only the fenced admin late-ingest path.
import type { EpochMs } from "@valuescope/contracts";
import type { Db, Clock } from "../db/core";
import type { SearchProvider, NutritionProvider, ProviderSignal } from "../internal/providers";
import type { ProviderLogger } from "../providers/http-types";
import type { LedgerCtx } from "../db/ledger";
import type { NutritionLookupMessage } from "../internal/queue";

/** What a consumer decided; the shell maps it to message.ack() / message.retry({delaySeconds}). */
export type ConsumerOutcome =
  | { readonly kind: "ack"; readonly reason: string }
  | { readonly kind: "retry"; readonly delaySeconds: number; readonly reason: string };

/** Distinct, stable failure code for a run stopped by the F1 kill switch (never a provider rejection). */
export const PROVIDER_DISABLED_CODE = "provider_disabled" as const;

export interface Alert {
  readonly code: string; // short stable token
  readonly fields: Readonly<Record<string, string | number | boolean | null>>; // non-secret scalars only
}
export interface AlertSink {
  alert(a: Alert): void; // must not throw; failures are swallowed by the caller
}

/** Optional queue producer used by the sweeper to re-send a job's advance message. */
export interface QueueProducer<T> {
  send(body: T): Promise<void>;
}

export interface ConsumerDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly logger: ProviderLogger;
  readonly alerts: AlertSink;
  readonly signal: ProviderSignal;
}

export interface SearchConsumerDeps extends ConsumerDeps {
  readonly provider: SearchProvider; // already built over selectHttpClient(...): deny transport unless the validated live config
  readonly config: unknown; // MUST be a ProviderConfig produced by readProviderConfig (validated); anything else => gate closed
  readonly ledgerCtx: LedgerCtx;
  readonly partSize?: number;
  readonly maxPartsPerInvocation?: number;
  /** After a successful finalize the consumer fans nutrition lookups out through this producer (queue-lifecycle section 6). */
  readonly nutritionProducer?: QueueProducer<NutritionLookupMessage>;
  readonly ids?: { messageId(): string; traceId(): string };
}

export interface NutritionConsumerDeps extends ConsumerDeps {
  readonly providers: readonly NutritionProvider[]; // lookup order; listing_embedded first, then usda/off (deny transport when not live)
  readonly batchSize?: number; // NUTRITION_BATCH_SIZE (default 5)
  readonly leaseMs?: number;
}

export interface DeliveryInfo {
  readonly deliveryAttempt: number; // message.attempts (UNVERIFIED property, U9)
  readonly maxDeliveries: number;
  readonly now: EpochMs;
}
