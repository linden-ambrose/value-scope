import { describe, expect, it } from "vitest";
import { createHttpClient, parseRetryAfterMs, redactSecrets } from "../../../src/providers/http";
import { createDenyFetch, createDenyHttpClient, createDenyRecorder } from "../../../src/providers/net-guard";
import type { FetchLike, HttpRequest } from "../../../src/providers/http-types";
import { installNetworkGuard } from "./global-guard";

installNetworkGuard();

const H = ["api.example.com"];
const NEVER = { aborted: false } as never;
const req = (over: Partial<HttpRequest> = {}): HttpRequest => ({ method: "GET", url: "https://api.example.com/v1/x?q=1", timeoutMs: 1000, maxResponseBytes: 100, ...over });
const reply = (status: number, body = "", headers: Record<string, string> = {}): FetchLike => async () => ({
  status,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  text: async () => body,
});

describe("http client", () => {
  it("2xx returns body", async () => {
    const r = await createHttpClient({ allowedHosts: H, fetch: reply(200, "hi") }).request(req(), NEVER);
    expect(r).toEqual({ ok: true, value: { status: 200, body: "hi", retryAfterMs: null } });
  });
  it("rejects non-https, userinfo, relative, and hosts outside the allowlist", async () => {
    const c = createHttpClient({ allowedHosts: H, fetch: reply(200) });
    for (const url of ["http://api.example.com/", "/rel", "https://u:p@api.example.com/", "https://evil.com/", "https://api.example.com/ x", "ftp://a.b/"]) {
      const r = await c.request(req({ url }), NEVER);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("permanent");
    }
  });
  it("maps statuses", async () => {
    const run = async (s: number, h: Record<string, string> = {}) => {
      const r = await createHttpClient({ allowedHosts: H, fetch: reply(s, "x", h) }).request(req(), NEVER);
      if (r.ok) throw new Error("expected error");
      return r.error;
    };
    expect(await run(429, { "retry-after": "30" })).toEqual({ kind: "rate_limited", code: "http_429", retryAfterMs: 30000, httpStatus: 429 });
    expect((await run(429)).retryAfterMs).toBeNull();
    expect((await run(401)).code).toBe("auth_rejected");
    expect((await run(403)).kind).toBe("permanent");
    expect((await run(408)).kind).toBe("transient");
    expect((await run(503)).kind).toBe("transient");
    expect((await run(404)).kind).toBe("permanent");
    expect((await run(302)).kind).toBe("permanent");
  });
  it("parses Retry-After seconds, dates and clamps", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfterMs("5", now)).toBe(5000);
    expect(parseRetryAfterMs("999999", now)).toBe(3_600_000);
    expect(parseRetryAfterMs("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60000);
    expect(parseRetryAfterMs("Wed, 31 Dec 2025 00:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfterMs("garbage", now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });
  it("rejects oversized bodies (declared and actual) instead of truncating", async () => {
    const big = "x".repeat(101);
    for (const f of [reply(200, big), reply(200, "x", { "content-length": "5000" })]) {
      const r = await createHttpClient({ allowedHosts: H, fetch: f }).request(req(), NEVER);
      expect(r).toEqual({ ok: false, error: { kind: "invalid_payload", code: "response_too_large", retryAfterMs: null, httpStatus: 200 } });
    }
    const multi = await createHttpClient({ allowedHosts: H, fetch: reply(200, "é".repeat(60)) }).request(req(), NEVER);
    expect(multi.ok).toBe(false); // 120 bytes
  });
  it("timeout aborts the fetch signal and reports timeout", async () => {
    const hang: FetchLike = (_u, init) => new Promise((_res, rej) => {
      (init.signal as unknown as { addEventListener(t: string, f: () => void): void }).addEventListener("abort", () => rej(new Error("secret-url-here")));
    });
    const r = await createHttpClient({ allowedHosts: H, fetch: hang }).request(req({ timeoutMs: 10 }), NEVER);
    expect(r).toEqual({ ok: false, error: { kind: "transient", code: "timeout", retryAfterMs: null, httpStatus: null } });
  });
  it("caller abort and network error are classified without echoing the thrown message", async () => {
    const ctl = new (globalThis as unknown as { AbortController: new () => { signal: unknown; abort(): void } }).AbortController();
    const hang: FetchLike = (_u, init) => new Promise((_res, rej) => {
      (init.signal as unknown as { addEventListener(t: string, f: () => void): void }).addEventListener("abort", () => rej(new Error("boom")));
    });
    const p = createHttpClient({ allowedHosts: H, fetch: hang }).request(req({ timeoutMs: 5000 }), ctl.signal as never);
    ctl.abort();
    const r = await p;
    expect(!r.ok && r.error.code).toBe("aborted");
    const pre = await createHttpClient({ allowedHosts: H, fetch: hang }).request(req(), ctl.signal as never);
    expect(!pre.ok && pre.error.code).toBe("aborted");
    const net = await createHttpClient({ allowedHosts: H, fetch: async () => { throw new Error("https://api.example.com Bearer abc"); } }).request(req(), NEVER);
    expect(net).toEqual({ ok: false, error: { kind: "transient", code: "network_error", retryAfterMs: null, httpStatus: null } });
  });
  it("logger gets host/method/outcome only, scrubbed", async () => {
    const lines: unknown[] = [];
    const c = createHttpClient({ allowedHosts: H, fetch: reply(500, "x"), logger: { log: (e, f) => lines.push([e, f]) } });
    await c.request(req({ headers: { authorization: "Bearer SENTINEL" }, url: "https://api.example.com/p?api_key=SENTINEL" }), NEVER);
    const s = JSON.stringify(lines);
    expect(s).toContain("api.example.com");
    expect(s).not.toContain("SENTINEL");
    expect(s).not.toContain("api_key");
  });
  it("redactor scrubs token patterns", () => {
    const out = redactSecrets("Authorization: Bearer abc.def x-api-key=sekret1 token: zzz ?api_key=q1 " + "A".repeat(40));
    expect(out).not.toMatch(/abc\.def|sekret1|zzz|q1|AAAA/);
  });
});

const stream = (chunks: number[], onRead: (n: number) => void, cancelled: { v: boolean }): FetchLike => async () => ({
  status: 200,
  headers: { get: () => null },
  text: async () => { throw new Error("text() must not be used when a body stream exists"); },
  body: {
    getReader: () => {
      let i = 0;
      return {
        read: async () => {
          if (i >= chunks.length) return { done: true };
          onRead(i);
          return { done: false, value: new Uint8Array(chunks[i++] as number).fill(97) };
        },
        cancel: async () => { cancelled.v = true; },
      };
    },
  },
});

describe("redirects, hosts, ports, status validation, streaming, stuck fetch", () => {
  it("always sends redirect manual and refuses 3xx / status 0 without following", async () => {
    const seen: Array<{ redirect: string; url: string }> = [];
    const f = (status: number, location: string): FetchLike => async (url, init) => {
      seen.push({ redirect: init.redirect, url });
      return { status, headers: { get: (n) => (n === "location" ? location : null) }, text: async () => "" };
    };
    for (const [status, loc] of [[302, "https://evil.example.net/x"], [301, "http://api.example.com/x"], [307, "/rel"], [0, ""]] as const) {
      const r = await createHttpClient({ allowedHosts: H, fetch: f(status, loc) }).request(req({ headers: { authorization: "Bearer X" } }), NEVER);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ kind: "permanent", code: "redirect_refused", retryAfterMs: null });
      expect(JSON.stringify(r)).not.toContain("evil");
    }
    expect(seen.length).toBe(4);
    expect(seen.every((x) => x.redirect === "manual" && x.url.startsWith("https://api.example.com/"))).toBe(true);
  });
  it("requires a non-empty allowlist; exact case-insensitive host; ports; IP literals", async () => {
    expect(() => createHttpClient({ fetch: reply(200), allowedHosts: [] })).toThrow("allowed_hosts_required");
    expect(() => createHttpClient({ fetch: reply(200) } as never)).toThrow("allowed_hosts_required");
    const c = createHttpClient({ allowedHosts: ["API.Example.com"], fetch: reply(200, "ok") });
    expect((await c.request(req({ url: "https://api.EXAMPLE.com/x" }), NEVER)).ok).toBe(true);
    expect((await c.request(req({ url: "https://api.example.com:443/x" }), NEVER)).ok).toBe(true);
    const code = async (url: string, cl = c) => { const r = await cl.request(req({ url }), NEVER); return r.ok ? "ok" : r.error.code; };
    expect(await code("https://api.example.com:8443/x")).toBe("port_not_allowed");
    expect(await code("https://sub.api.example.com/x")).toBe("host_not_allowed");
    expect(await code("https://api.example.com.evil.com/x")).toBe("host_not_allowed");
    const c2 = createHttpClient({ allowedHosts: ["api.example.com"], allowedPorts: [8443], fetch: reply(200, "ok") });
    expect(await code("https://api.example.com:8443/x", c2)).toBe("ok");
    const c3 = createHttpClient({ allowedHosts: ["127.0.0.1", "0x7f.1", "2130706433"], fetch: reply(200) });
    for (const u of ["https://127.0.0.1/", "https://0x7f.1/", "https://2130706433/", "https://[::1]/"]) expect(await code(u, c3)).toBe("invalid_url");
  });
  it("rejects non-integer / out-of-range status", async () => {
    for (const s of [NaN, 200.5, 99, 600, -1, Infinity]) {
      const r = await createHttpClient({ allowedHosts: H, fetch: reply(s, "x") }).request(req(), NEVER);
      expect(r).toEqual({ ok: false, error: { kind: "permanent", code: "invalid_response", retryAfterMs: null, httpStatus: null } });
    }
  });
  it("streams with a running cap and cancels without reading the rest", async () => {
    const reads: number[] = [];
    const cancelled = { v: false };
    const big = stream([40, 40, 40, 1e9, 1e9], (i) => reads.push(i), cancelled);
    const r = await createHttpClient({ allowedHosts: H, fetch: big }).request(req(), NEVER);
    expect(r).toMatchObject({ ok: false, error: { kind: "invalid_payload", code: "response_too_large" } });
    expect(cancelled.v).toBe(true);
    expect(reads).toEqual([0, 1, 2]);
    const okc = { v: false };
    const ok = await createHttpClient({ allowedHosts: H, fetch: stream([10, 10], () => undefined, okc) }).request(req(), NEVER);
    expect(ok).toMatchObject({ ok: true, value: { body: "a".repeat(20) } });
    expect(okc.v).toBe(false);
  });
  it("a fetch that ignores the signal still times out", async () => {
    const stuck: FetchLike = () => new Promise(() => undefined);
    const r = await createHttpClient({ allowedHosts: H, fetch: stuck }).request(req({ timeoutMs: 15 }), NEVER);
    expect(r).toMatchObject({ ok: false, error: { kind: "transient", code: "timeout" } });
  });
});

describe("deny transport", () => {
  it("returns live_calls_disabled and records host+method only", async () => {
    const rec = createDenyRecorder();
    const r = await createDenyHttpClient(rec).request(req({ method: "POST", url: "https://api.brightdata.com/secret/path?k=v", body: "{}" }), NEVER);
    expect(r).toEqual({ ok: false, error: { kind: "permanent", code: "live_calls_disabled", retryAfterMs: null, httpStatus: null } });
    expect(rec.attempts).toEqual([{ host: "api.brightdata.com", method: "POST" }]);
  });
  it("deny fetch rejects and records; global fetch is guarded", async () => {
    const rec = createDenyRecorder();
    await expect(createDenyFetch(rec)("https://a.b/c", { method: "GET", redirect: "manual" })).rejects.toThrow();
    expect(rec.attempts).toEqual([{ host: "a.b", method: "GET" }]);
    const g = globalThis as unknown as { fetch: (u: string) => unknown };
    expect(() => g.fetch("https://a.b")).toThrow("UNSTUBBED_NETWORK_CALL");
  });
});
