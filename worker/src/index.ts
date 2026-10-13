// Worker entrypoint. fetch: the M6 public HTTP layer (http/index.ts). queue/scheduled: the M5 shells, which build their
// dependencies from env through app/compose.ts (live provider transport is NOT wired).
import { handleQueueBatch } from "./app/queue";
import { handleScheduled } from "./app/scheduled";
import { handleHttp, lastResortResponse } from "./http/index";

/** Bindings declared in wrangler.jsonc, plus optional secrets (never required, never logged). */
export interface Env {
  DB: D1Database;
  SEARCH_QUEUE: Queue;
  NUTRITION_QUEUE: Queue;
  SCRAPING_ENABLED: string;
  BRIGHT_DATA_API_KEY?: string;
  FDC_API_KEY?: string;
  /** Admin bearer secret; admin routes answer 404 while unset. */
  ADMIN_TOKEN?: string;
  /** HMAC salt of the per-client counters (public creation limit, admin lockout); unset => unsalted hash + alert. */
  IP_HASH_SALT?: string;
  /** Daily retention prune applies deletes only when exactly "true"; anything else (or unset) is a dry run. */
  PRUNE_APPLY?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleHttp(request, env);
    } catch {
      return lastResortResponse(request);
    }
  },

  queue: handleQueueBatch,

  scheduled: handleScheduled,
} satisfies ExportedHandler<Env>;
