import { describe, expect, it } from "vitest";
import { createFakeSearchProvider, fakeBody, FAKE_REQUEST_DAY_BUDGET } from "../../../../src/providers/search";
import { RETRY_AFTER_MS, req, runSearchProviderContract, type ContractScenario } from "./contract";
import { live } from "./fake-http";

function script(s: ContractScenario) {
  return {
    bodies: s.bodies,
    pollsUntilReady: s.pollsUntilReady,
    ...(s.terminal === undefined ? {} : { terminal: s.terminal }),
    ...(s.emptyPages === undefined ? {} : { emptyPages: s.emptyPages }),
    ...(s.start === "rate_limited" ? { startFailure: { kind: "rate_limited", code: "rate_limited", retryAfterMs: RETRY_AFTER_MS, httpStatus: 429 } as const } : {}),
    ...(s.start === "rejected" ? { startFailure: { kind: "permanent", code: "trigger_rejected", retryAfterMs: null, httpStatus: 400 } as const } : {}),
    ...(s.start === "timeout" ? { unknownOutcome: { created: false } } : {}),
  };
}

runSearchProviderContract("fake provider", (s) => {
  // transport_throws has no meaning for the fake: it models the same unknown outcome with the run created.
  const sc = s.start === "transport_throws" ? { ...script(s), unknownOutcome: { created: true } } : script(s);
  return { provider: createFakeSearchProvider(sc), secrets: [] };
});

describe("fake provider scripting", () => {
  it("crash after start creates the run then throws (resume must not trigger again)", async () => {
    const p = createFakeSearchProvider({ crashAfterStart: true });
    await expect(p.start(req(1), live)).rejects.toThrow();
    expect(p.calls.createdRuns).toBe(1);
  });
  it("unknown outcome can have created the run or not", async () => {
    const a = createFakeSearchProvider({ unknownOutcome: { created: true } });
    const b = createFakeSearchProvider({ unknownOutcome: { created: false } });
    const [ra, rb] = [await a.start(req(1), live), await b.start(req(1), live)];
    expect(!ra.ok && ra.error.kind).toBe("outcome_unknown");
    expect(!rb.ok && rb.error.kind).toBe("outcome_unknown");
    expect([a.calls.createdRuns, b.calls.createdRuns]).toEqual([1, 0]);
  });
  it("delivered counts are scriptable and accumulated", async () => {
    const p = createFakeSearchProvider({ bodies: [fakeBody(1), fakeBody(2)], deliveredOverride: 7 });
    const s = await p.start(req(1), live);
    if (!s.ok || s.value.kind !== "async") throw new Error("start");
    const f = await p.fetchPart({ run: s.value.run, offset: 0, limit: null }, live);
    expect(f.ok && [f.value.rawCount, f.value.records.length]).toEqual([7, 2]);
    expect(p.calls.deliveredRecords).toBe(7);
  });
  it("poll and fetch failures and crashes are scriptable", async () => {
    const err = { kind: "transient", code: "x", retryAfterMs: null, httpStatus: 503 } as const;
    const p = createFakeSearchProvider({ pollFailure: err, fetchFailure: err });
    const s = await p.start(req(1), live);
    if (!s.ok || s.value.kind !== "async") throw new Error("start");
    expect((await p.poll(s.value.run, live)).ok).toBe(false);
    expect((await p.fetchPart({ run: s.value.run, offset: 0, limit: null }, live)).ok).toBe(false);
    const c = createFakeSearchProvider({ crashOnFetch: true });
    const cs = await c.start(req(1), live);
    if (!cs.ok || cs.value.kind !== "async") throw new Error("start");
    await expect(c.fetchPart({ run: cs.value.run, offset: 0, limit: null }, live)).rejects.toThrow();
  });
  it("request/day policy variant exposes the same interface with a different unit and period", () => {
    const p = createFakeSearchProvider({ providerId: "creators_api", budget: FAKE_REQUEST_DAY_BUDGET });
    const b = p.capabilities.budget;
    expect([p.id, b.unit, b.periodKind, b.estimate(req(3)), b.maxRequestsPerSecond]).toEqual(["creators_api", "request", "day", 1, 5]);
  });
});

describe("fake provider unrecognised status", () => {
  it("reports running with statusRecognised false", async () => {
    const p = createFakeSearchProvider({ unrecognisedStatus: true });
    const s = await p.start(req(1), live);
    if (!s.ok || s.value.kind !== "async") throw new Error("start");
    const r = await p.poll(s.value.run, live);
    expect(r.ok && [r.value.status, r.value.statusRecognised]).toEqual(["running", false]);
  });
});
