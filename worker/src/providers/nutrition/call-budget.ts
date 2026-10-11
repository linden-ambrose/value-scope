// CallBudget implementations (internal/providers.ts). reserve() is all-or-nothing and never over-grants; fail-closed on errors.
import type { CallBudget } from "../../internal/providers";

const validCount = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

/** In-invocation counter. maxCalls must be a non-negative safe integer (invalid => 0, i.e. nothing is granted). */
export function createCallBudget(maxCalls: number): CallBudget {
  const max = Number.isSafeInteger(maxCalls) && maxCalls > 0 ? maxCalls : 0;
  let used = 0;
  return {
    maxCalls: max,
    reserve(n: number): Promise<boolean> {
      if (!validCount(n) || used + n > max) return Promise.resolve(false);
      used += n;
      return Promise.resolve(true);
    },
  };
}

/** Structural shape of db/search.incrementRateCounter's params and result (not imported: M5 wires the real function). */
export interface RateCounterParams {
  readonly counterKey: string;
  readonly increment: number;
  readonly limit: number;
  readonly windowEnd: number;
}
export type RateCounter = (p: RateCounterParams) => Promise<{ readonly allowed: boolean }>;

export interface RateCounterBudgetOptions {
  readonly maxCalls: number; // per invocation
  readonly counter: RateCounter;
  readonly counterKey: string; // must not start with 'fail:' (reserved by H1b)
  readonly limit: number; // window limit enforced atomically by the counter
  readonly windowEnd: number;
}

/**
 * Invocation cap AND a durable window counter (H1). Capacity is reserved locally BEFORE the await, so concurrent reserves can
 * never be granted beyond maxCalls; the local reservation is rolled back when the counter denies or throws (fail closed).
 */
export function createRateCounterBudget(o: RateCounterBudgetOptions): CallBudget {
  const max = Number.isSafeInteger(o.maxCalls) && o.maxCalls > 0 ? o.maxCalls : 0;
  let used = 0;
  return {
    maxCalls: max,
    async reserve(n: number): Promise<boolean> {
      if (!validCount(n) || used + n > max) return false;
      used += n; // synchronous: no other reserve can interleave between the check and the charge
      try {
        const r = await o.counter({ counterKey: o.counterKey, increment: n, limit: o.limit, windowEnd: o.windowEnd });
        if (r.allowed === true) return true;
      } catch {
        // fall through: roll back
      }
      used -= n;
      return false;
    },
  };
}
