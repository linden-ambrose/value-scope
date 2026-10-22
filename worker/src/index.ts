// Worker entrypoint. fetch: the M6 public HTTP layer (http/index.ts). queue/scheduled: the M5 shells, which build their
// dependencies from env through app/compose.ts (live provider transport is NOT wired).
import { handleQueueBatch } from "./app/queue";
import { handleScheduled } from "./app/scheduled";
import { handleHttp, lastResortResponse } from "./http/index";
import { handleWebsiteFirst, isWebsiteFirst } from "./http/website-first";

/** Bindings declared in wrangler.jsonc, plus optional secrets (never required, never logged). */
export interface Env {
  /** Absent in the production website-first config (wrangler.production.jsonc); isWebsiteFirst fails closed on that. */
  DB: D1Database;
  SEARCH_QUEUE: Queue;
  NUTRITION_QUEUE: Queue;
  SCRAPING_ENABLED: string;
  /** "website_first" selects the dependency-free mode (no D1, queues, providers). */
  VALUESCOPE_MODE?: string;
  BRIGHT_DATA_API_KEY?: string;
  FDC_API_KEY?: string;
  /** Admin bearer secret; admin routes answer 404 while unset. */
  ADMIN_TOKEN?: string;
  /** HMAC salt of the per-client counters (public creation limit, admin lockout); unset => unsalted hash + alert. */
  IP_HASH_SALT?: string;
  /** Daily retention prune applies deletes only when exactly "true"; anything else (or unset) is a dry run. */
  PRUNE_APPLY?: string;
  /** Optional Email Service send binding (M36); absent => the contact form is unavailable (fail closed). */
  CONTACT_EMAIL?: { send(message: unknown): Promise<unknown> };
  /** Explicit contact recipient; must equal the CONTACT_EMAIL binding's destination_address. Missing/invalid => unavailable. */
  CONTACT_TO_ADDRESS?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (isWebsiteFirst(env)) return await handleWebsiteFirst(request, env.CONTACT_EMAIL, env.CONTACT_TO_ADDRESS);
      return await handleHttp(request, env);
    } catch {
      return lastResortResponse(request);
    }
  },

  // Website-first: return without acking or touching anything. No queue is bound in that config, so nothing can deliver
  // messages; if one ever did, leaving the batch untouched (no ack, no retry call) lets the platform redeliver/DLQ it.
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    if (isWebsiteFirst(env)) return;
    return handleQueueBatch(batch, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (isWebsiteFirst(env)) return;
    return handleScheduled(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
