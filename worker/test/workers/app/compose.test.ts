// Composition root: whatever the env says, M5 never selects a live transport (LIVE_TRANSPORT_WIRED = false).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdempotencyKey, ProductId } from "@valuescope/contracts";
import { buildAppDeps, LIVE_TRANSPORT_WIRED, MAX_ALERTS_PER_INVOCATION } from "../../../src/app/compose";
import { isValidatedProviderConfig } from "../../../src/providers/config";
import { createCallBudget } from "../../../src/providers/nutrition";
import { encodeRunRef } from "../../../src/providers/search";
import { createDenyRecorder } from "../../../src/providers/net-guard";
import { collect, prodEnv, SECRET_BD, SECRET_FDC } from "./app-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(() => {
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());

const signal = (): AbortSignal => new AbortController().signal;

/** Drives every provider entry point once; returns the recorded deny attempts. */
async function driveAll(over: Record<string, unknown>, live = true) {
  const c = collect();
  const recorder = createDenyRecorder();
  const app = buildAppDeps(prodEnv(over), { liveTransportEnabled: live, sink: c.sink, recorder });
  const sp = app.searchProvider;
  const start = await sp.start({ marketplace: "US", query: "whey", pagesRequested: 1, idempotencyKey: "k:1" as IdempotencyKey }, signal());
  const poll = await sp.poll({ provider: "brightdata", ref: encodeRunRef("s_abc123", 1) }, signal());
  const nut = [];
  for (const p of app.nutritionProviders) {
    nut.push(await p.lookup({ productId: "asin:US:B000000001" as ProductId, title: "whey protein", brand: "acme", gtins: [] }, createCallBudget(3), signal()));
  }
  return { app, c, recorder, start, poll, nut };
}

describe("buildAppDeps", () => {
  it("LIVE_TRANSPORT_WIRED is false in M5", () => {
    expect(LIVE_TRANSPORT_WIRED).toBe(false);
  });

  it("production-shaped env (SCRAPING_ENABLED 'true', keys present) + injected liveTransportEnabled: deny client everywhere", async () => {
    const r = await driveAll({});
    expect(isValidatedProviderConfig(r.app.config)).toBe(true);
    expect(r.app.config?.scrapingEnabled).toBe(true);
    expect(r.app.config?.liveTransportEnabled).toBe(false);
    expect(r.app.liveTransport).toBe(false);
    expect(r.start.ok).toBe(false);
    expect(r.poll).toMatchObject({ ok: false, error: { code: "live_calls_disabled" } });
    // start + poll reached the deny client (recorded host only), and USDA too (key present)
    const hosts = r.recorder.attempts.map((a) => a.host);
    expect(hosts.filter((h) => h === "api.brightdata.com").length).toBeGreaterThanOrEqual(2);
    expect(hosts).toContain("api.nal.usda.gov");
    expect(JSON.stringify(r.c.records)).not.toContain(SECRET_BD);
    expect(JSON.stringify(r.c.records)).not.toContain(SECRET_FDC);
  });

  for (const [label, v] of [["'TRUE'", "TRUE"], ["' true'", " true"], ["'true\\n'", "true\n"], ["'1'", "1"], ["undefined", undefined]] as const) {
    it(`SCRAPING_ENABLED ${label}: config closed, deny client`, async () => {
      const r = await driveAll({ SCRAPING_ENABLED: v });
      expect(r.app.config?.scrapingEnabled).toBe(false);
      expect(r.app.liveTransport).toBe(false);
      expect(r.poll).toMatchObject({ ok: false, error: { code: "live_calls_disabled" } });
    });
  }

  for (const [label, over] of [
    ["whitespace BD key", { BRIGHT_DATA_API_KEY: ` ${SECRET_BD} ` }],
    ["DEMO_KEY fdc", { FDC_API_KEY: "DEMO_KEY" }],
    ["trailing newline fdc", { FDC_API_KEY: `${SECRET_FDC}\n` }],
  ] as const) {
    it(`malformed key (${label}): no throw, config null, deny, alert without the secret`, async () => {
      const r = await driveAll(over);
      expect(r.app.config).toBeNull();
      expect(r.poll.ok).toBe(false);
      expect(r.start.ok).toBe(false);
      expect(r.c.alerts()).toContain("provider_config_invalid");
      const text = JSON.stringify(r.c.records);
      expect(text).not.toContain(SECRET_BD);
      expect(text).not.toContain(SECRET_FDC);
    });
  }

  it("absent keys: deny, no credential-bearing request", async () => {
    const r = await driveAll({ BRIGHT_DATA_API_KEY: undefined, FDC_API_KEY: undefined });
    expect(r.app.config?.brightDataApiKey).toBeNull();
    expect(r.start.ok).toBe(false);
  });

  it("logger and alerts: redacted, scalar-only, bounded", () => {
    const c = collect();
    const app = buildAppDeps(prodEnv(), { sink: c.sink });
    app.logger.log("x", { a: `key=${SECRET_BD}`, b: 1, bad: { nested: true } as unknown as string, "bad key": "v" });
    for (let i = 0; i < MAX_ALERTS_PER_INVOCATION + 10; i++) app.alerts.alert({ code: "a", fields: { secret: SECRET_FDC } });
    const text = JSON.stringify(c.records);
    expect(text).not.toContain(SECRET_BD);
    expect(text).not.toContain(SECRET_FDC);
    expect(c.records[0]?.fields).toEqual({ a: expect.any(String), b: 1, bad: null });
    expect(c.records.filter((r) => r.kind === "alert")).toHaveLength(MAX_ALERTS_PER_INVOCATION + 1);
    expect(c.alerts().at(-1)).toBe("alerts_suppressed");
  });

  it("search consumer deps carry the nutrition producer and uuid ids (production wiring, no injection)", () => {
    const app = buildAppDeps(prodEnv());
    const d = app.searchDeps(new AbortController().signal);
    expect(d.nutritionProducer).toBe(app.nutritionProducer);
    expect(typeof d.nutritionProducer?.send).toBe("function");
    expect(d.ids).toBe(app.ids);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(d.ids?.messageId()).toMatch(uuid);
    expect(d.ids?.traceId()).toMatch(uuid);
    expect(d.ids?.messageId()).not.toBe(d.ids?.messageId());
  });

  it("a throwing sink never escapes", () => {
    const app = buildAppDeps(prodEnv(), { sink: () => { throw new Error("boom"); } });
    expect(() => app.alerts.alert({ code: "a", fields: {} })).not.toThrow();
    expect(() => app.logger.log("e", {})).not.toThrow();
  });
});
