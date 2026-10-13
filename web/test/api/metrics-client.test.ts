import { describe, expect, it, vi } from "vitest";
import { createApiClient, REQUEST_TIMEOUT_MS } from "../../src/api/client";
import { sampleMetricRanking, sampleMetricRegistry } from "../../src/fixtures/sample";

const SID = "srch_AAAAAAAAAAAAAAAAAAAA";
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setup(res: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const q = [...res];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const n = q.shift();
    if (n === undefined) throw new Error("none queued");
    if (n instanceof Error) throw n;
    return n;
  });
  return { calls, client: createApiClient({ baseUrl: "https://api.test", fetch: fetchFn as unknown as typeof fetch }) };
}

describe("metric client", () => {
  it("getMetricRegistry: GET, credentials omitted, strict shape", async () => {
    const { client, calls } = setup([json(sampleMetricRegistry())]);
    const o = await client!.getMetricRegistry!();
    expect(o.kind).toBe("ok");
    expect(calls[0]!.url).toBe("https://api.test/api/metrics/registry");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.credentials).toBe("omit");
  });
  it("registry with a bad shape is bad_response", async () => {
    const { client } = setup([json({ nutrients: [{ key: "x" }], operands: [], presets: [], currencies: [] })]);
    expect(await client.getMetricRegistry!()).toEqual({ kind: "network_error", reason: "bad_response" });
  });
  it("getMetricRanking builds exactly numerator, denominator, direction (no limit unless given)", async () => {
    const body = sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better");
    const { client, calls } = setup([json(body), json(body)]);
    const o = await client.getMetricRanking!(SID, { numerator: "magnesium_mg", denominator: "price", direction: "lower_is_better" });
    expect(o.kind).toBe("ok");
    expect(calls[0]!.url).toBe(`https://api.test/api/searches/${SID}/metrics?numerator=magnesium_mg&denominator=price&direction=lower_is_better`);
    await client.getMetricRanking!(SID, { numerator: "a_b", denominator: "c", limit: 10 });
    expect(calls[1]!.url).toBe(`https://api.test/api/searches/${SID}/metrics?numerator=a_b&denominator=c&limit=10`);
  });
  it("rejects bad ids / keys / limits without a request", async () => {
    const { client, fetchFn } = (() => { const s = setup([]); return { client: s.client, fetchFn: s.calls }; })();
    const bad = { kind: "network_error", reason: "bad_response" };
    expect(await client.getMetricRanking!("nope", { numerator: "a", denominator: "b" })).toEqual(bad);
    expect(await client.getMetricRanking!(SID, { numerator: "a&x=1", denominator: "b" })).toEqual(bad);
    expect(await client.getMetricRanking!(SID, { numerator: "a", denominator: "b", limit: 101 })).toEqual(bad);
    expect(fetchFn.length).toBe(0);
  });
  it("ranked item that carries no value is a bad response; unrankable with value too", async () => {
    const body = sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better");
    const broken = { ...body, ranked: [{ ...body.ranked[0], value: null }] };
    const { client } = setup([json(broken)]);
    expect((await client.getMetricRanking!(SID, { numerator: "magnesium_mg", denominator: "price" })).kind).toBe("network_error");
  });
  it("maps api errors, offline, and timeout like the other calls", async () => {
    const err = { error: { code: "search_not_found", message: "no", retryable: false } };
    const a = setup([json(err, 404)]);
    expect((await a.client.getMetricRanking!(SID, { numerator: "a", denominator: "b" })).kind).toBe("api_error");
    const b = setup([new TypeError("x")]);
    expect(await b.client.getMetricRegistry!()).toEqual({ kind: "network_error", reason: "offline" });
    vi.useFakeTimers();
    const hang = createApiClient({ fetch: ((_u: string, init: RequestInit) => new Promise((_r, rej) => { init.signal!.addEventListener("abort", () => rej(new Error("a"))); })) as unknown as typeof fetch });
    const p = hang.getMetricRegistry!();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    expect(await p).toEqual({ kind: "network_error", reason: "timeout" });
    vi.useRealTimers();
  });
  it("caller abort", async () => {
    const { client } = setup([]);
    const ctl = new AbortController();
    ctl.abort();
    expect(await client.getMetricRegistry!(ctl.signal)).toEqual({ kind: "network_error", reason: "aborted" });
  });
});
