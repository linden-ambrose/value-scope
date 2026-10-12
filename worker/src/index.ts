// Worker entrypoint. fetch: only the /api/health stub (public API routes arrive in M6). queue/scheduled: the M5 shells,
// which build their dependencies from env through app/compose.ts (live provider transport is NOT wired in M5).
import { handleQueueBatch } from "./app/queue";
import { handleScheduled } from "./app/scheduled";

/** Bindings declared in wrangler.jsonc, plus optional secrets (never required, never logged). */
export interface Env {
  DB: D1Database;
  SEARCH_QUEUE: Queue;
  NUTRITION_QUEUE: Queue;
  SCRAPING_ENABLED: string;
  BRIGHT_DATA_API_KEY?: string;
  FDC_API_KEY?: string;
}

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true, milestone: "M0" }, 200);
    }
    return json({ error: "not_implemented" }, 501);
  },

  queue: handleQueueBatch,

  scheduled: handleScheduled,
} satisfies ExportedHandler<Env>;
