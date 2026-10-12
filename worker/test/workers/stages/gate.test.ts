// Live gate (hard gate 1) and the single provider.start call site (hard gate 2). Zero provider calls and zero network
// attempts whenever the gate is closed.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreFlags } from "../db/ledger-helpers";
import { liveCallsAllowed, readProviderConfig } from "../../../src/providers/config";
import { createDenyHttpClient, createDenyRecorder } from "../../../src/providers/net-guard";
import { createBrightDataProvider } from "../../../src/providers/search/brightdata";
import { evaluateLiveGate, evaluateLiveGateFromEnv, fetchPartForRecovery, fetchPartGuarded, pollGuarded } from "../../../src/stages/gate";
import { runTriggerStage } from "../../../src/stages/trigger";
import { createD1RunStore, readRecoveryBinding } from "../../../src/stages/run-store";
import { runIngestStage } from "../../../src/stages/ingest";
import { P, claim, db, deps, ingestInput, mkJob, recording, reclaim, resetWorld, snapCount, triggerInput, type World } from "./stage-fixtures";

let w: World;
const fetchGuard = vi.mocked(globalThis.fetch); // installed (throwing) by test/workers/setup.ts
beforeEach(async () => {
  w = await resetWorld();
  fetchGuard.mockClear();
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled(); // no test in this file may reach the network
});
afterAll(restoreFlags);

const ledgerRows = async () => (await db.prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE provider = ?1").bind(P).first<{ n: number }>())?.n;

describe("workers network guard (test/workers/setup.ts)", () => {
  it("the global fetch throws and is recorded", () => {
    expect(() => fetch("https://example.invalid/")).toThrow(/network_access_denied/);
    expect(fetchGuard).toHaveBeenCalledTimes(1);
    fetchGuard.mockClear(); // this test is the only one allowed to touch it
  });
});

describe("evaluateLiveGate", () => {
  it.each([["false"], ["TRUE"], [" true"], ["true "], ["1"], ["yes"], [""], [undefined], [null], [true], [1]])("SCRAPING_ENABLED=%j is closed", (v) => {
    expect(evaluateLiveGateFromEnv({ SCRAPING_ENABLED: v }, { liveTransportEnabled: true })).toMatchObject({ open: false, reason: "scraping_disabled" });
  });

  it("exact 'true' without an injected live transport is closed; with it, open", () => {
    expect(evaluateLiveGateFromEnv({ SCRAPING_ENABLED: "true" })).toEqual({ open: false, reason: "live_transport_disabled" });
    expect(evaluateLiveGateFromEnv({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: false })).toEqual({ open: false, reason: "live_transport_disabled" });
    expect(evaluateLiveGateFromEnv({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true })).toEqual({ open: true });
  });

  it("unreadable or throwing config is closed", () => {
    expect(evaluateLiveGate(undefined)).toMatchObject({ open: false, reason: "config_unreadable" });
    expect(evaluateLiveGate(null)).toMatchObject({ open: false });
    expect(evaluateLiveGate({})).toMatchObject({ open: false });
    expect(evaluateLiveGate({ scrapingEnabled: "true", liveTransportEnabled: true })).toMatchObject({ open: false }); // string is not boolean true
    expect(evaluateLiveGate({ scrapingEnabled: true, liveTransportEnabled: true })).toEqual({ open: false, reason: "config_unreadable" });
    const throwing = new Proxy({}, { get() { throw new Error("boom"); } });
    expect(evaluateLiveGate(throwing)).toEqual({ open: false, reason: "config_unreadable" });
    expect(evaluateLiveGateFromEnv({ SCRAPING_ENABLED: "true", FDC_API_KEY: "DEMO_KEY" }, { liveTransportEnabled: true })).toEqual({ open: false, reason: "config_unreadable" });
    expect(evaluateLiveGateFromEnv(null)).toMatchObject({ open: false });
  });
});

describe("closed gate => zero provider calls, nothing written", () => {
  const variants: unknown[] = ["false", "TRUE", " true", "1", undefined];
  it.each(variants.map((v) => [v]))("trigger stage with SCRAPING_ENABLED=%j", async (v) => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const r = await runTriggerStage(deps(w, prov, { config: readProviderConfig({ SCRAPING_ENABLED: v }, { liveTransportEnabled: true }) }), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "gate_closed", providerCalled: false, next: { action: "fail", code: "search_capacity_reached" } });
    expect(prov.counts).toEqual({ start: 0, poll: 0, fetchPart: 0 });
    expect(await snapCount()).toBe(0);
    expect(await ledgerRows()).toBe(0);
  });

  it("gate open in config but liveTransportEnabled false => zero calls", async () => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const r = await runTriggerStage(deps(w, prov, { config: readProviderConfig({ SCRAPING_ENABLED: "true" }) }), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "gate_closed", reason: "live_transport_disabled" });
    expect(prov.counts.start).toBe(0);
    expect(await snapCount()).toBe(0);
  });

  it("a real adapter behind a deny HttpClient: closed gate => zero network attempts", async () => {
    const recorder = createDenyRecorder();
    const bd = createBrightDataProvider({ http: createDenyHttpClient(recorder), getCredential: () => "test-credential" });
    const j = await mkJob(w);
    const c = await claim(w, j);
    for (const v of ["false", "TRUE", " true", "1", undefined]) {
      const r = await runTriggerStage(deps(w, bd, { config: readProviderConfig({ SCRAPING_ENABLED: v }, { liveTransportEnabled: true }) }), triggerInput(j, c));
      expect(r.kind).toBe("gate_closed");
    }
    const r2 = await runTriggerStage(deps(w, bd, { config: readProviderConfig({ SCRAPING_ENABLED: "true" }) }), triggerInput(j, c));
    expect(r2.kind).toBe("gate_closed");
    expect(recorder.attempts).toEqual([]);
  });
});

describe("only readProviderConfig output opens the gate (forged configs)", () => {
  const live = () => readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
  const forged: Array<[string, () => unknown]> = [
    ["plain object", () => ({ scrapingEnabled: true, liveTransportEnabled: true })],
    ["frozen lookalike", () => Object.freeze({ scrapingEnabled: true, liveTransportEnabled: true, brightDataApiKey: null, fdcApiKey: null })],
    ["spread copy", () => ({ ...live() })],
    ["frozen spread copy", () => Object.freeze({ ...live() })],
    ["JSON round-trip", () => JSON.parse(JSON.stringify(live())) as unknown],
    ["Object.create(validated)", () => Object.create(live()) as unknown],
    ["Object.assign copy", () => Object.assign({}, live())],
  ];
  it("the genuine validated config opens the gate (control)", () => {
    expect(evaluateLiveGate(live())).toEqual({ open: true });
  });
  it.each(forged.map(([n, f]) => [n, f] as const))("%s => closed, liveCallsAllowed false", (_n, make) => {
    const cfg = make();
    expect(evaluateLiveGate(cfg)).toEqual({ open: false, reason: "config_unreadable" });
    expect(liveCallsAllowed(cfg)).toBe(false);
  });
  it.each(forged.map(([n, f]) => [n, f] as const))("%s => zero provider calls through startGuarded", async (_n, make) => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const r = await runTriggerStage(deps(w, prov, { config: make() }), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "gate_closed", providerCalled: false });
    expect(prov.counts).toEqual({ start: 0, poll: 0, fetchPart: 0 });
    expect(await snapCount()).toBe(0);
    expect(await ledgerRows()).toBe(0);
  });
});

describe("guarded poll / fetchPart", () => {
  it("require a binding issued by the fenced read: forged/spread bindings are refused without a call", async () => {
    const prov = recording({ bodies: [] });
    const j = await mkJob(w);
    const c = await claim(w, j);
    expect((await runTriggerStage(deps(w, prov), triggerInput(j, c))).kind).toBe("triggered");
    const c2 = await reclaim(w, j, 10_000);
    const b = await createD1RunStore(db, w.clock).readRunBinding(j.jobId, { attempts: c2.attempts });
    if (!b.ok) throw new Error("binding refused");
    const spread = { ...b.binding };
    const forged = JSON.parse(JSON.stringify(b.binding));
    const signal = new AbortController().signal;
    expect(await pollGuarded(prov, spread as never, signal)).toEqual({ kind: "refused", reason: "run_not_bound" });
    expect(await pollGuarded(prov, forged as never, signal)).toEqual({ kind: "refused", reason: "run_not_bound" });
    expect(await fetchPartGuarded(prov, spread as never, 0, null, signal)).toEqual({ kind: "refused", reason: "run_not_bound" });
    // a triggered (not ready) snapshot cannot be downloaded even with a genuine binding
    expect(await fetchPartGuarded(prov, b.binding, 0, null, signal)).toEqual({ kind: "refused", reason: "snapshot_not_ready" });
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
  });

  it("a stale claim (older attempts) or a ref-less snapshot never polls", async () => {
    const prov = recording({ bodies: [] });
    const j = await mkJob(w);
    const c = await claim(w, j);
    await runTriggerStage(deps(w, prov), triggerInput(j, c));
    const c2 = await reclaim(w, j, 10_000);
    expect(await runIngestStage(deps(w, prov), ingestInput(c2, { claim: { jobId: j.jobId, attempts: c2.attempts - 1 } }))).toMatchObject({ kind: "refused", reason: "job_not_owned", providerCalls: 0 });
    // ref-less: a crashed trigger (requested, no ref)
    const crashed = recording({ crashAfterStart: true });
    const j2 = await mkJob(w);
    const c3 = await claim(w, j2);
    expect((await runTriggerStage(deps(w, crashed), triggerInput(j2, c3))).kind).toBe("outcome_unknown");
    expect(await runIngestStage(deps(w, crashed), ingestInput(c3))).toMatchObject({ kind: "refused", reason: "no_provider_ref", providerCalls: 0 });
    expect(prov.counts.poll + crashed.counts.poll + prov.counts.fetchPart + crashed.counts.fetchPart).toBe(0);
  });

  it("admin recovery download: closed gate, run bindings, forged/live-job recovery bindings are all refused without a call", async () => {
    const prov = recording({ bodies: [] });
    const j = await mkJob(w);
    await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    const c2 = await reclaim(w, j, 10_000);
    const run = await createD1RunStore(db, w.clock).readRunBinding(j.jobId, { attempts: c2.attempts });
    if (!run.ok) throw new Error("binding refused");
    const signal = new AbortController().signal;
    const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
    // the job is live: no recovery binding is issued
    expect(await readRecoveryBinding(db, w.clock, j.jobId, j.snapshotId)).toEqual({ ok: false, reason: "job_not_terminal" });
    expect(await fetchPartForRecovery(prov, readProviderConfig({ SCRAPING_ENABLED: "false" }), run.binding as never, 0, 10, signal)).toEqual({ kind: "gate_closed", reason: "scraping_disabled" });
    expect(await fetchPartForRecovery(prov, open, run.binding as never, 0, 10, signal)).toEqual({ kind: "refused", reason: "run_not_bound" });
    expect(await fetchPartForRecovery(prov, open, { ...run.binding } as never, 0, 10, signal)).toEqual({ kind: "refused", reason: "run_not_bound" });
    // a plain object shaped like a binding is refused by the run-path wrapper as well
    expect(await fetchPartGuarded(prov, { providerRef: "x", provider: P, snapshotStatus: "ready", recordsIngested: 0 } as never, 0, 10, signal)).toEqual({ kind: "refused", reason: "run_not_bound" });
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
  });
});
