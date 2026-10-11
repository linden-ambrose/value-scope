import { describe, expect, it, vi } from "vitest";
import { isValidatedProviderConfig, readProviderConfig } from "../../../src/providers/config";
import { createDenyRecorder, selectHttpClient } from "../../../src/providers/net-guard";
import { createHttpClient } from "../../../src/providers/http";
import type { FetchLike } from "../../../src/providers/http-types";

const NEVER = { aborted: false } as never;
const req = (url = "https://api.example.com/x") => ({ method: "GET" as const, url, timeoutMs: 100, maxResponseBytes: 1000 });
const H = ["api.example.com"];
const okFetch = () => vi.fn(async () => ({ status: 200, headers: { get: () => null }, text: async () => "ok" })) as unknown as ReturnType<typeof vi.fn> & FetchLike;

describe("selectHttpClient: deny by default", () => {
  const live = () => readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
  const cases: Array<[string, () => { config: unknown; withFetch: boolean; hosts?: string[] }]> = [
    ["SCRAPING_ENABLED false", () => ({ config: readProviderConfig({ SCRAPING_ENABLED: "false" }, { liveTransportEnabled: true }), withFetch: true })],
    ["SCRAPING_ENABLED TRUE", () => ({ config: readProviderConfig({ SCRAPING_ENABLED: "TRUE" }, { liveTransportEnabled: true }), withFetch: true })],
    ["SCRAPING_ENABLED missing", () => ({ config: readProviderConfig({}, { liveTransportEnabled: true }), withFetch: true })],
    ["live transport not injected", () => ({ config: readProviderConfig({ SCRAPING_ENABLED: "true" }), withFetch: true })],
    ["fetch missing", () => ({ config: live(), withFetch: false })],
    ["empty allowlist", () => ({ config: live(), withFetch: true, hosts: [] })],
    ["forged plain config", () => ({ config: { scrapingEnabled: true, liveTransportEnabled: true }, withFetch: true })],
    ["spread config", () => ({ config: { ...live() }, withFetch: true })],
    ["undefined config", () => ({ config: undefined, withFetch: true })],
    ["throwing config", () => ({ config: new Proxy({}, { get() { throw new Error("boom"); }, getPrototypeOf() { throw new Error("boom"); } }), withFetch: true })],
  ];
  it.each(cases.map(([n, f]) => [n, f] as const))("%s => deny client, attempt recorded, spy fetch never called", async (_n, make) => {
    const c = make();
    const spy = okFetch();
    const recorder = createDenyRecorder();
    const client = selectHttpClient({ config: c.config, ...(c.withFetch ? { fetch: spy } : {}), allowedHosts: c.hosts ?? H, recorder });
    const r = await client.request(req(), NEVER);
    expect(r).toMatchObject({ ok: false, error: { code: "live_calls_disabled" } });
    expect(recorder.attempts).toEqual([{ host: "api.example.com", method: "GET" }]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("live combination => real client; spy fetch called only for allowlisted https hosts", async () => {
    const cfg = live();
    expect(isValidatedProviderConfig(cfg)).toBe(true);
    const spy = okFetch();
    const recorder = createDenyRecorder();
    const client = selectHttpClient({ config: cfg, fetch: spy, allowedHosts: H, recorder });
    const ok = await client.request(req(), NEVER);
    expect(ok).toMatchObject({ ok: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const bad = await client.request(req("https://evil.example.net/x"), NEVER);
    expect(bad).toMatchObject({ ok: false, error: { code: "host_not_allowed" } });
    const http = await client.request(req("http://api.example.com/x"), NEVER);
    expect(http).toMatchObject({ ok: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(recorder.attempts).toEqual([]);
  });

  describe("allowedPorts validation", () => {
    const denied = (ports: unknown): boolean => {
      const spy = okFetch();
      const rec = createDenyRecorder();
      const c = selectHttpClient({ config: live(), fetch: spy, allowedHosts: H, allowedPorts: ports as never, recorder: rec });
      return c.request(req(), NEVER).then((r) => !r.ok && r.error.code === "live_calls_disabled") as never;
    };
    it.each([["string", "8443"], ["number scalar", 8443], ["string element", ["8443"]], ["zero", [0]], ["too big", [65536]], ["fraction", [1.5]]])(
      "%s => deny client",
      async (_n, v) => {
        expect(await denied(v)).toBe(true);
        expect(() => createHttpClient({ fetch: okFetch(), allowedHosts: H, allowedPorts: v as never })).toThrow("allowed_ports_invalid");
      },
    );
    it.each([["default 443", [443]], ["explicit 8443", [8443]], ["undefined", undefined]])("%s => real client", async (_n, v) => {
      expect(await denied(v)).toBe(false);
      expect(() => createHttpClient({ fetch: okFetch(), allowedHosts: H, ...(v === undefined ? {} : { allowedPorts: v }) })).not.toThrow();
    });
    it("8443 is allowed only when listed", async () => {
      const spy = okFetch();
      const c = selectHttpClient({ config: live(), fetch: spy, allowedHosts: H });
      expect(await c.request(req("https://api.example.com:8443/x"), NEVER)).toMatchObject({ ok: false, error: { code: "port_not_allowed" } });
      const c2 = selectHttpClient({ config: live(), fetch: spy, allowedHosts: H, allowedPorts: [8443] });
      expect(await c2.request(req("https://api.example.com:8443/x"), NEVER)).toMatchObject({ ok: true });
    });
  });
});
