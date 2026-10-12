import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("queues (local producer spike; routing and consumers are covered in test/workers/app and test/workers/queue)", () => {
  // SKIPPED on purpose (re-checked M5): the consumer no longer throws (app/queue.ts acks/retries every message), but with
  // this test enabled the vitest run never finishes locally (no result after 90 s, killed by timeout): the local queue's
  // delivery to the real consumer keeps the run open. Routing of real batches is covered through worker.queue in
  // test/workers/app/queue.test.ts. Re-enable once local queue delivery can be awaited/drained in the pool.
  it.skip("producer send() resolves locally (delivers to the real consumer: see comment)", async () => {
    await expect(env.SEARCH_QUEUE.send({ probe: "spike" })).resolves.toBeDefined();
  });
});
