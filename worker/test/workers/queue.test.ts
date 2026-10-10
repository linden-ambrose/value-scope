import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";

describe("queues (M0 minimum)", () => {
  // SKIPPED on purpose: send() resolves with { metadata: { metrics } } (not undefined), BUT the
  // local queue then delivers the message to the M0 consumer, which throws, and workerd reports an
  // uncaught exception that fails the whole vitest run. Re-enable once the consumer acks/retries cleanly.
  it.skip("producer send() resolves locally (delivers to consumer: see comment)", async () => {
    await expect(env.SEARCH_QUEUE.send({ probe: "spike" })).resolves.toBeDefined();
  });

  it("M0 queue() stub rejects a hand-built batch (no ack, no silent success)", async () => {
    const batch = createMessageBatch("vs-search", [
      { id: "m1", timestamp: new Date(), body: { probe: 1 }, attempts: 1 },
    ]);
    await expect(worker.queue(batch, env, createExecutionContext())).rejects.toThrow(
      "queue consumer not implemented (M0)",
    );
  });
});
