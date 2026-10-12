// Shared fixtures for the app-shell tests. Not a test file. Fake queue messages with spy ack/retry; production-shaped env.
import { env } from "cloudflare:test";
import type { Env } from "../../../src/index";
import type { LogRecord, LogSink } from "../../../src/app/compose";

export interface FakeMessage {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  readonly attempts: number;
  acks: number;
  retries: { delaySeconds?: number }[];
  ack(): void;
  retry(o?: { delaySeconds?: number }): void;
}

let n = 0;
export function fakeMessage(body: unknown, attempts = 1): FakeMessage {
  const m: FakeMessage = {
    id: `msg-${++n}`, timestamp: new Date(0), body, attempts, acks: 0, retries: [],
    ack() { m.acks += 1; },
    retry(o) { m.retries.push(o ?? {}); },
  };
  return m;
}

export function fakeBatch(queue: string, messages: FakeMessage[]): MessageBatch<unknown> {
  return {
    queue, messages,
    ackAll() { throw new Error("ackAll must not be used"); },
    retryAll() { throw new Error("retryAll must not be used"); },
  } as unknown as MessageBatch<unknown>;
}

export const SECRET_BD = "BD-SECRET-app-test-4d2e9a7c1b";
export const SECRET_FDC = "FDC-SECRET-app-test-88a1f0";

export function prodEnv(over: Record<string, unknown> = {}): Env {
  return {
    DB: env.DB, SEARCH_QUEUE: env.SEARCH_QUEUE, NUTRITION_QUEUE: env.NUTRITION_QUEUE,
    SCRAPING_ENABLED: "true", BRIGHT_DATA_API_KEY: SECRET_BD, FDC_API_KEY: SECRET_FDC, ...over,
  } as Env;
}

export function collect(): { records: LogRecord[]; sink: LogSink; alerts(): string[] } {
  const records: LogRecord[] = [];
  return { records, sink: (r) => void records.push(r), alerts: () => records.filter((r) => r.kind === "alert").map((r) => r.event) };
}

export const settledOnce = (m: FakeMessage): boolean => m.acks + m.retries.length === 1;
