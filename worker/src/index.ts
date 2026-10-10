// M0 stub. Does NOT simulate production functionality. No provider calls.

export interface Env {
  DB: D1Database;
  SEARCH_QUEUE: Queue;
  NUTRITION_QUEUE: Queue;
  SCRAPING_ENABLED: string;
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

  async queue(_batch: MessageBatch, _env: Env, _ctx: ExecutionContext): Promise<void> {
    // Throwing makes the runtime retry the batch; messages are never silently acked.
    throw new Error("queue consumer not implemented (M0)");
  },

  async scheduled(): Promise<void> {
    // M0: no scheduled work.
  },
} satisfies ExportedHandler<Env>;
