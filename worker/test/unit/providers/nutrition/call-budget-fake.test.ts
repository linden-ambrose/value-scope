import { describe, expect, it } from "vitest";
import { createCallBudget, createRateCounterBudget } from "../../../../src/providers/nutrition/call-budget";
import type { RateCounterParams } from "../../../../src/providers/nutrition/call-budget";
import { createFakeNutritionProvider } from "../../../../src/providers/nutrition/fake";
import { G_WHEY, NOT_ABORTED, query } from "./helpers";

describe("createCallBudget", () => {
  it("grants up to maxCalls all-or-nothing and rejects invalid counts", async () => {
    const b = createCallBudget(3);
    expect(b.maxCalls).toBe(3);
    expect(await b.reserve(2)).toBe(true);
    expect(await b.reserve(2)).toBe(false); // would exceed; nothing consumed
    expect(await b.reserve(1)).toBe(true);
    expect(await b.reserve(1)).toBe(false);
    expect(await createCallBudget(5).reserve(0)).toBe(false);
    expect(await createCallBudget(5).reserve(-1)).toBe(false);
    expect(await createCallBudget(5).reserve(1.5)).toBe(false);
    expect(await createCallBudget(Number.NaN).reserve(1)).toBe(false);
  });
});

describe("createRateCounterBudget", () => {
  const mk = (counter: (p: RateCounterParams) => Promise<{ allowed: boolean }>, maxCalls = 3) =>
    createRateCounterBudget({ maxCalls, counter, counterKey: "nutrition:usda:2026-10-11", limit: 10, windowEnd: 99 });

  it("passes key/limit/window, refuses on allowed:false, and does not charge local usage for refusals", async () => {
    const seen: RateCounterParams[] = [];
    let allow = false;
    const b = mk((p) => { seen.push(p); return Promise.resolve({ allowed: allow }); }, 1);
    expect(await b.reserve(1)).toBe(false);
    allow = true;
    expect(await b.reserve(1)).toBe(true);
    expect(await b.reserve(1)).toBe(false); // invocation cap reached, counter not consulted
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ counterKey: "nutrition:usda:2026-10-11", increment: 1, limit: 10, windowEnd: 99 });
  });

  it("concurrent reserves never exceed maxCalls (cap 1 => one grant; cap 3 x 5 => three)", async () => {
    let calls = 0;
    const always = () => { calls++; return Promise.resolve({ allowed: true }); };
    const one = mk(always, 1);
    expect((await Promise.all([one.reserve(1), one.reserve(1)])).filter(Boolean)).toHaveLength(1);
    expect(calls).toBe(1);
    const three = mk(always, 3);
    expect((await Promise.all([1, 2, 3, 4, 5].map(() => three.reserve(1)))).filter(Boolean)).toHaveLength(3);
  });

  it("rolls back on deny or throw, freeing capacity; interleaved grant/deny stays consistent", async () => {
    let mode: "throw" | "deny" | "allow" = "throw";
    const b = mk(() => (mode === "throw" ? Promise.reject(new Error("x")) : Promise.resolve({ allowed: mode === "allow" })), 1);
    expect(await b.reserve(1)).toBe(false);
    mode = "deny";
    expect(await b.reserve(1)).toBe(false);
    mode = "allow";
    expect(await b.reserve(1)).toBe(true); // capacity was released by both failures
    expect(await b.reserve(1)).toBe(false);
    const flip = [false, true, false, true];
    let i = 0;
    const c = mk(() => Promise.resolve({ allowed: flip[i++] ?? false }), 2);
    const res = await Promise.all([c.reserve(1), c.reserve(1), c.reserve(1), c.reserve(1)]);
    // only 2 slots exist at a time: the third/fourth are refused locally while the first two are in flight
    expect(res).toEqual([false, true, false, false]);
    expect(await c.reserve(1)).toBe(false); // counter script exhausted => deny
  });

  it("an invalid n is refused without consulting the counter", async () => {
    let calls = 0;
    const b = mk(() => { calls++; return Promise.resolve({ allowed: true }); });
    expect(await b.reserve(0)).toBe(false);
    expect(await b.reserve(-1)).toBe(false);
    expect(calls).toBe(0);
  });

  it("fails closed when the counter throws", async () => {
    const b = mk(() => Promise.reject(new Error("D1 down")));
    expect(await b.reserve(1)).toBe(false);
  });
});

describe("fake nutrition provider", () => {
  it("plays the script in order, repeats the last step and records calls", async () => {
    const p = createFakeNutritionProvider({ script: [{ kind: "transient" }, { kind: "rate_limited", retryAfterMs: 5 }, { kind: "no_match" }] });
    const b = createCallBudget(10);
    const q = query([G_WHEY]);
    const a = await p.lookup(q, b, NOT_ABORTED);
    expect(a.ok === false && a.error.kind).toBe("transient");
    const r = await p.lookup(q, b, NOT_ABORTED);
    expect(r.ok === false && r.error).toMatchObject({ kind: "rate_limited", retryAfterMs: 5 });
    expect(await p.lookup(q, b, NOT_ABORTED)).toEqual({ ok: true, value: [] });
    expect(await p.lookup(q, b, NOT_ABORTED)).toEqual({ ok: true, value: [] });
    expect(p.calls).toHaveLength(4);
  });

  it("respects the budget and defaults to no_match", async () => {
    const p = createFakeNutritionProvider();
    expect((await p.lookup(query([]), createCallBudget(0), NOT_ABORTED)).ok).toBe(false);
    expect(await p.lookup(query([]), createCallBudget(1), NOT_ABORTED)).toEqual({ ok: true, value: [] });
  });
});
