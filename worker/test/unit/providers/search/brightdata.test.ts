import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PRE_SEND_REJECTION_CODES } from "../../../../src/providers/search/brightdata";
import { EMPTY_PAGES_SIGNAL_SUPPORTED, createBrightDataProvider, decodeRunRef, encodeRunRef, mapProviderStatus } from "../../../../src/providers/search";
import type { BrightDataOptions } from "../../../../src/providers/search";
import type { HttpClient } from "../../../../src/providers/http-types";
import { reservationUnits } from "../../../../src/domain/budget";
import { PROVIDER_ERROR_KINDS } from "../../../../src/internal/enums";
import { createFakeHttp, live, type FakeHttp, type Reply } from "./fake-http";
import { RETRY_AFTER_MS, req, runSearchProviderContract, type ContractScenario } from "./contract";

const SECRET = "SECRET-TOKEN-do-not-leak-0123456789";
const SNAP = "s_abc123XYZ";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(`test/fixtures/providers/brightdata/${name}`, "utf8")) as unknown;
}

/** HttpClient fixture transport that behaves like the Bright Data v3 API for one scenario. */
function transport(s: ContractScenario): FakeHttp {
  let polls = 0;
  return createFakeHttp((r): Reply => {
    if (r.method === "POST" && r.url.includes("/trigger")) {
      switch (s.start ?? "ok") {
        case "rate_limited": return { status: 429, body: "{}", retryAfterMs: RETRY_AFTER_MS };
        case "timeout": return { error: { kind: "transient", code: "timeout", retryAfterMs: null, httpStatus: null } };
        case "transport_throws": return { throws: true };
        case "rejected": return { status: 400, body: `{"error":"bad input ${SECRET}"}` };
        default: return { status: 200, body: JSON.stringify({ snapshot_id: SNAP }) };
      }
    }
    if (r.url.includes("/progress/")) {
      polls++;
      const status = polls <= s.pollsUntilReady ? "running" : (s.terminal ?? "ready");
      return { status: 200, body: JSON.stringify({ status }) };
    }
    if (r.url.includes("/snapshot/")) {
      const body = s.emptyPages === undefined ? s.bodies : { data: s.bodies, empty_pages: s.emptyPages };
      return { status: 200, body: JSON.stringify(body) };
    }
    return { status: 404, body: "" };
  });
}

function options(http: HttpClient, over: Partial<BrightDataOptions> = {}): BrightDataOptions {
  return { http, getCredential: () => SECRET, now: () => 1_700_000_000_000, ...over };
}

runSearchProviderContract("brightdata adapter over fake HttpClient", (s) => ({
  provider: createBrightDataProvider(options(transport(s).client)),
  secrets: [SECRET],
}), false);

describe("brightdata capabilities and budget", () => {
  const p = createBrightDataProvider(options(createFakeHttp(() => ({ status: 500, body: "" })).client));
  it("is delivered_record / month / 5000 with estimate pages x records-per-page", () => {
    const b = p.capabilities.budget;
    expect([p.id, b.unit, b.periodKind, b.allowance, b.enforcement]).toEqual(["brightdata", "delivered_record", "month", 5000, "ledger_hard_stop"]);
    expect(b.estimate(req(3))).toBe(reservationUnits(3, 80));
    expect(b.estimate(req(1))).toBe(80);
    expect(p.capabilities.pageEvidence).toEqual(["provider_page_field", "single_page_request"]);
    expect(p.capabilities.pagination).toBe("page_count_prefix");
  });
  it("honours configured allowance and estimate", () => {
    const q = createBrightDataProvider(options(createFakeHttp(() => ({ status: 500, body: "" })).client, { allowance: 1000, recordsPerPageEstimate: 70 }));
    expect(q.capabilities.budget.allowance).toBe(1000);
    expect(q.capabilities.budget.estimate(req(2))).toBe(140);
  });
});

describe("brightdata request shapes", () => {
  it("trigger posts keyword, url, pages_to_search with the credential only in a header", async () => {
    const h = transport({ bodies: [], pollsUntilReady: 0 });
    const p = createBrightDataProvider(options(h.client));
    const r = await p.start(req(3), live);
    expect(r.ok).toBe(true);
    const t = h.requests[0];
    expect(t?.method).toBe("POST");
    expect(t?.url).toBe("https://api.brightdata.com/datasets/v3/trigger?dataset_id=gd_lwdb4vjm1ehb499uxs&format=json&uncompressed_webhook=true");
    expect(JSON.parse(t?.body ?? "null")).toEqual([{ keyword: "protein bar", url: "https://www.amazon.com", pages_to_search: 3 }]);
    expect(t?.headers?.["Authorization"]).toBe(`Bearer ${SECRET}`);
    expect(t?.url).not.toContain(SECRET);
    expect(t?.body).not.toContain(SECRET);
    expect(t?.timeoutMs).toBeGreaterThan(0);
    expect(t?.maxResponseBytes).toBeGreaterThan(0);
    expect(r.ok && r.value.kind === "async" && r.value.run.ref).toBe(encodeRunRef(SNAP, 3));
  });

  it("poll and download use the snapshot id from the ref", async () => {
    const h = transport({ bodies: [{ asin: "B0AAAAAAA1" }], pollsUntilReady: 0 });
    const p = createBrightDataProvider(options(h.client));
    const run = { provider: "brightdata", ref: encodeRunRef(SNAP, 2) } as const;
    await p.poll(run, live);
    await p.fetchPart({ run, offset: 0, limit: null }, live);
    expect(h.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET https://api.brightdata.com/datasets/v3/progress/${SNAP}`,
      `GET https://api.brightdata.com/datasets/v3/snapshot/${SNAP}?format=json`,
    ]);
  });
});

describe("brightdata construction", () => {
  it("is not constructible with a global fetch, a bare function or nothing", () => {
    const fetchLike = (async () => ({})) as unknown as HttpClient;
    expect(() => createBrightDataProvider({ http: fetchLike, getCredential: () => SECRET })).toThrow(TypeError);
    expect(() => createBrightDataProvider({ getCredential: () => SECRET } as unknown as BrightDataOptions)).toThrow(TypeError);
    expect(() => createBrightDataProvider({ http: {} as HttpClient, getCredential: () => SECRET })).toThrow(TypeError);
  });
});

describe("brightdata credential handling", () => {
  it("a missing or throwing credential getter fails closed without a network call", async () => {
    for (const getCredential of [() => null, () => "  ", (): string => { throw new Error(`boom ${SECRET}`); }]) {
      const h = transport({ bodies: [], pollsUntilReady: 0 });
      const r = await createBrightDataProvider(options(h.client, { getCredential })).start(req(1), live);
      expect(r.ok).toBe(false);
      expect(h.requests).toHaveLength(0);
      expect(JSON.stringify(r)).not.toContain(SECRET);
      if (!r.ok) expect(r.error.kind).toBe("permanent");
    }
  });
  it("errors and logs never carry the credential or response bodies", async () => {
    const lines: string[] = [];
    const logger = { log: (e: string, f: Readonly<Record<string, unknown>>): void => { lines.push(e + JSON.stringify(f)); } };
    for (const start of ["rejected", "timeout", "transport_throws", "rate_limited"] as const) {
      const h = transport({ bodies: [], pollsUntilReady: 0, start });
      const r = await createBrightDataProvider(options(h.client, { logger })).start(req(1), live);
      expect(JSON.stringify(r)).not.toContain(SECRET);
      expect(JSON.stringify(r)).not.toContain("SECRET-LEAK-CHECK");
    }
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain("SECRET-LEAK-CHECK");
  });
});

describe("brightdata start classification", () => {
  const run = async (reply: Reply) => {
    const h = createFakeHttp(() => reply);
    return createBrightDataProvider(options(h.client)).start(req(3), live);
  };
  it("5xx, 2xx without snapshot id and unparseable 2xx are outcome_unknown", async () => {
    for (const reply of [
      { status: 500, body: "" }, { status: 502, body: "" }, { status: 200, body: "{}" }, { status: 200, body: "not json" },
      { status: 200, body: JSON.stringify({ snapshot_id: "../etc/passwd" }) }, { status: 200, body: JSON.stringify({ snapshot_id: 5 }) },
    ] as Reply[]) {
      const r = await run(reply);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("outcome_unknown");
    }
  });
  it("4xx other than 408/429 are proven rejections (permanent); 408 is outcome_unknown; 429 carries retryAfterMs", async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const r = await run({ status, body: "" });
      expect(!r.ok && r.error.kind).toBe("permanent");
    }
    const r408 = await run({ status: 408, body: "" });
    expect(!r408.ok && r408.error.kind).toBe("outcome_unknown");
    const r = await run({ status: 429, body: "", retryAfterMs: 9000 });
    expect(r.ok === false && [r.error.kind, r.error.retryAfterMs, r.error.httpStatus]).toEqual(["rate_limited", 9000, 429]);
  });
  it("3xx, status 0 and other unexpected statuses are outcome_unknown", async () => {
    for (const status of [0, 100, 301, 302, 304, 600]) {
      const r = await run({ status, body: "" });
      expect(!r.ok && r.error.kind).toBe("outcome_unknown");
    }
  });
  it("transport errors: only known pre-send codes and 4xx (not 408/429) are permanent; post-send permanents are outcome_unknown", async () => {
    const e = (kind: (typeof PROVIDER_ERROR_KINDS)[number], code: string, httpStatus: number | null = null) =>
      ({ error: { kind, code, retryAfterMs: 1, httpStatus } }) as Reply;
    const kindOf = async (r: Reply) => { const x = await run(r); return x.ok ? "ok" : x.error.kind; };
    expect(await kindOf(e("rate_limited", "rate_limited", 429))).toBe("rate_limited");
    for (const code of PRE_SEND_REJECTION_CODES) expect(await kindOf(e("permanent", code))).toBe("permanent");
    expect(await kindOf(e("permanent", "credential_rejected"))).toBe("permanent");
    expect(await kindOf(e("permanent", "http_404", 404))).toBe("permanent");
    expect(await kindOf(e("permanent", "http_401", 401))).toBe("permanent");
    for (const [code, st] of [
      ["redirect_refused", 302], ["redirect_refused", 0], ["invalid_response", null], ["runtime_unsupported", null],
      ["http_408", 408], ["http_500", 500], ["something_new", null], ["x_code", null],
    ] as const) {
      expect(await kindOf(e("permanent", code, st)), `${code}/${st}`).toBe("outcome_unknown");
    }
    for (const k of ["transient", "outcome_unknown", "invalid_payload"] as const) {
      expect(await kindOf(e(k, "x_code"))).toBe("outcome_unknown");
    }
  });
  it("run ref snapshot ids: 65+ chars and '~' forms are not accepted from the provider or in refs", async () => {
    const long = "a".repeat(65);
    for (const id of [long, "ab~p1", "a~b", "~p1"]) {
      const r = await run({ status: 200, body: JSON.stringify({ snapshot_id: id }) });
      expect(!r.ok && r.error.kind).toBe("outcome_unknown");
      expect(decodeRunRef(`${id}~p1`)).toBeNull();
    }
    expect(decodeRunRef(`${"a".repeat(64)}~p1`)).not.toBeNull();
  });
  it("a code that is not a short token is replaced", async () => {
    const r = await run({ error: { kind: "transient", code: "https://api.brightdata.com/x?token=abc", retryAfterMs: null, httpStatus: null } });
    expect(r.ok === false && r.error.code).toBe("trigger_transport_error");
  });
  it("invalid requests never reach the network", async () => {
    const h = createFakeHttp(() => ({ status: 200, body: "{}" }));
    const p = createBrightDataProvider(options(h.client));
    for (const bad of [{ ...req(3), pagesRequested: 0 }, { ...req(3), pagesRequested: 6 }, { ...req(3), query: "  " }, { ...req(3), marketplace: "UK" as "US" }]) {
      expect((await p.start(bad, live)).ok).toBe(false);
    }
    expect(h.requests).toHaveLength(0);
    expect((await p.start(req(1), { aborted: true })).ok).toBe(false);
    expect(h.requests).toHaveLength(0);
  });
});

describe("brightdata status mapping (data-contracts section 7)", () => {
  it("maps the documented table; unknown strings count as running", () => {
    expect(mapProviderStatus("starting")).toEqual({ status: "pending", known: true });
    expect(mapProviderStatus("running")).toEqual({ status: "running", known: true });
    expect(mapProviderStatus(" READY ")).toEqual({ status: "ready", known: true });
    expect(mapProviderStatus("failed")).toEqual({ status: "failed", known: true });
    expect(mapProviderStatus("canceled")).toEqual({ status: "canceled", known: true });
    expect(mapProviderStatus("scheduled")).toEqual({ status: "running", known: false });
  });
  it("poll: unknown status is running with a fixed message; bad shapes are invalid_payload; 429/404/5xx classified", async () => {
    const poll = async (reply: Reply) => createBrightDataProvider(options(createFakeHttp(() => reply).client)).poll({ provider: "brightdata", ref: encodeRunRef(SNAP, 1) }, live);
    const u = await poll({ status: 200, body: JSON.stringify({ status: "weird <script>" }) });
    expect(u.ok && [u.value.status, u.value.providerMessage, u.value.statusRecognised]).toEqual(["running", "unknown_status", false]);
    const k = await poll({ status: 200, body: JSON.stringify({ status: "ready" }) });
    expect(k.ok && k.value.statusRecognised !== false).toBe(true);
    expect((await poll({ status: 200, body: "[]" }) as { error: { kind: string } }).error.kind).toBe("invalid_payload");
    expect((await poll({ status: 200, body: "nope" }) as { error: { kind: string } }).error.kind).toBe("invalid_payload");
    const r429 = await poll({ status: 429, body: "", retryAfterMs: 1234 });
    expect(r429.ok === false && [r429.error.kind, r429.error.retryAfterMs]).toEqual(["rate_limited", 1234]);
    expect((await poll({ status: 404, body: "" }) as { error: { kind: string } }).error.kind).toBe("permanent");
    expect((await poll({ status: 503, body: "" }) as { error: { kind: string } }).error.kind).toBe("transient");
    const timeout = await poll({ error: { kind: "outcome_unknown", code: "timeout", retryAfterMs: null, httpStatus: null } });
    expect(timeout.ok === false && timeout.error.kind).toBe("transient"); // polling is safe to retry
  });
});

describe("brightdata run ref", () => {
  it("round-trips and rejects anything else", () => {
    expect(decodeRunRef(encodeRunRef("s_1-A", 4))).toEqual({ snapshotId: "s_1-A", pagesRequested: 4 });
    for (const bad of ["", "s_1", "s_1~p0", "s_1~p6", "../x~p1", "s_1~p1/../", "s 1~p1", "~p1"]) expect(decodeRunRef(bad)).toBeNull();
  });
});

describe("brightdata snapshot download: trust boundary", () => {
  const download = async (reply: Reply, over: Partial<BrightDataOptions> = {}, offset = 0, limit: number | null = null) =>
    createBrightDataProvider(options(createFakeHttp(() => reply).client, over)).fetchPart(
      { run: { provider: "brightdata", ref: encodeRunRef(SNAP, 3) }, offset, limit }, live);
  const ok = (value: unknown): Reply => ({ status: 200, body: JSON.stringify(value) });

  it("malformed JSON and unknown shapes are invalid_payload (never thrown)", async () => {
    for (const body of ["{not json", "", "null", "42", '"str"', "{}", '{"data":"x"}']) {
      const r = await download({ status: 200, body });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("invalid_payload");
    }
  });
  it("accepts data/results/records wrappers (prototype tolerance)", async () => {
    for (const k of ["data", "results", "records"]) {
      const r = await download(ok({ [k]: [{ asin: "B0AAAAAAA1", page_number: 1 }] }));
      expect(r.ok && r.value.rawCount).toBe(1);
    }
  });
  it("an entry array above the cap is rejected, not partially trusted", async () => {
    const big = Array.from({ length: 2001 }, (_, i) => ({ asin: `B0${String(i).padStart(8, "0")}` }));
    const r = await download(ok(big));
    expect(r.ok === false && r.error.code).toBe("payload_too_large");
    const okSize = await download(ok(big.slice(0, 50)), { maxEntries: 50 });
    expect(okSize.ok && okSize.value.rawCount).toBe(50);
  });
  it("a snapshot at 202 is transient, 404 permanent, oversized/5xx transient", async () => {
    expect((await download({ status: 202, body: "{}" }) as { error: { kind: string; code: string } }).error).toMatchObject({ kind: "transient", code: "snapshot_not_ready" });
    expect((await download({ status: 404, body: "" }) as { error: { kind: string } }).error.kind).toBe("permanent");
    expect((await download({ status: 500, body: "" }) as { error: { kind: string } }).error.kind).toBe("transient");
    const r = await download({ status: 429, body: "", retryAfterMs: 777 });
    expect(r.ok === false && r.error.retryAfterMs).toBe(777);
  });
  it("offset beyond the snapshot is invalid_payload; invalid offset/limit are permanent", async () => {
    expect((await download(ok([{ asin: "B0AAAAAAA1" }]), {}, 2) as { error: { kind: string } }).error.kind).toBe("invalid_payload");
    expect((await download(ok([]), {}, -1) as { error: { kind: string } }).error.kind).toBe("permanent");
    expect((await download(ok([]), {}, 0, 0) as { error: { kind: string } }).error.kind).toBe("permanent");
    const end = await download(ok([{ asin: "B0AAAAAAA1" }]), {}, 1);
    expect(end.ok && [end.value.rawCount, end.value.hasMore]).toEqual([0, false]);
  });
  it("huge strings are truncated and deep nesting cannot blow the stack", async () => {
    const deep = '{"n":'.repeat(5000) + '"leaf"' + "}".repeat(5000);
    const entry = JSON.stringify({ asin: "B0AAAAAAA1", name: "x".repeat(100_000), brand: "b".repeat(5000), image: `https://e.com/${"a".repeat(5000)}` });
    const r = await download({ status: 200, body: `[${entry.slice(0, -1)},"extra":${deep}}]` });
    // JSON.parse may or may not accept 5000-deep nesting; either way nothing throws and nothing deep is kept.
    if (r.ok) {
      const rec = r.value.records[0];
      expect((rec?.title ?? "").length).toBeLessThanOrEqual(1000);
      expect((rec?.brand ?? "").length).toBeLessThanOrEqual(200);
      expect(rec?.imageUrl).toBeNull();
    } else {
      expect(r.error.kind).toBe("invalid_payload");
    }
  });
  it("empty array without a signal: no records and no proven-empty pages", async () => {
    const r = await download(ok(fixture("snapshot-empty.json")));
    expect(r.ok && [r.value.records.length, r.value.rawCount, r.value.hasMore, r.value.emptyPages]).toEqual([0, 0, false, []]);
  });
  it("EMPTY_PAGES_SIGNAL_SUPPORTED is false and the wrapper key never yields emptyPages (U20 unverified)", async () => {
    expect(EMPTY_PAGES_SIGNAL_SUPPORTED).toBe(false);
    const one = { asin: "B0AAAAAAA1", name: "One", final_price: 5, currency: "USD", page_number: 1 };
    const bodies: unknown[] = [
      fixture("snapshot-wrapped-empty-pages.json"), // 99/0/"3"/1.5 mix
      { data: [], empty_pages: [1, 2, 3] }, // all pages
      { data: [one], empty_pages: [2, 3] },
      { data: [], empty_pages: [0, 4, 99, -1] }, // out of range
      { data: [], empty_pages: ["1", "2", "3"] }, // strings
      { data: [], empty_pages: "1,2,3" },
      { data: [], emptyPages: [1, 2, 3], blank_pages: [2, 3], missing_pages: [2], pages_empty: [3], no_results_pages: [2, 3] }, // synonyms
      { data: [{ ...one, empty_pages: [2, 3], pages: { empty: [2, 3] } }] }, // nested in a record
      { results: [], empty_pages: [1, 2, 3] },
    ];
    for (const body of bodies) {
      const r = await download(ok(body));
      expect(r.ok).toBe(true);
      expect(r.ok && r.value.emptyPages).toEqual([]);
    }
    // single page and non-final part as well
    const single = createBrightDataProvider(options(createFakeHttp(() => ok({ data: [], empty_pages: [1] })).client));
    const s = await single.fetchPart({ run: { provider: "brightdata", ref: encodeRunRef(SNAP, 1) }, offset: 0, limit: null }, live);
    expect(s.ok && s.value.emptyPages).toEqual([]);
    const two = { data: [{ asin: "B0AAAAAAA1", page_number: 1 }, { asin: "B0AAAAAAA2", page_number: 1 }], empty_pages: [3] };
    const r = await download(ok(two), {}, 0, 1);
    expect(r.ok && [r.value.hasMore, r.value.emptyPages]).toEqual([true, []]);
  });
  it("contract snapshot fixture: duplicates kept in order, 2 dropped, ref marker never attributes a page", async () => {
    const r = await download(ok(fixture("snapshot-contract.json")));
    if (!r.ok) throw new Error("download");
    expect([r.value.rawCount, r.value.dropped, r.value.records.length]).toEqual([6, 2, 4]);
    expect(r.value.records.map((x) => x.pageHint.page)).toEqual([1, 2, null, 3]);
    const marker = r.value.records[2];
    expect(marker?.productUrl).toBe("https://www.amazon.com/dp/B0AAAAAAA3");
    expect(marker?.offer.price.state).toBe("missing");
    expect(r.value.records[1]?.offer.price).toMatchObject({ state: "verified", value: { amountMinor: 129999 } });
  });
  it("error rows without identity are dropped but counted", async () => {
    const r = await download(ok([{ error: "dead page", error_code: "dead_page" }, { asin: "B0AAAAAAA1", name: "ok" }]));
    expect(r.ok && [r.value.rawCount, r.value.dropped, r.value.records.length]).toEqual([2, 1, 1]);
  });
});

describe("brightdata start: credential errors make no request", () => {
  it("credential_* is permanent and sends nothing (already covered for missing/throwing getters)", async () => {
    const h = createFakeHttp(() => ({ status: 200, body: "{}" }));
    const r = await createBrightDataProvider(options(h.client, { getCredential: () => null })).start(req(1), live);
    expect(r.ok === false && [r.error.kind, r.error.code.startsWith("credential_")]).toEqual(["permanent", true]);
    expect(h.requests).toHaveLength(0);
  });
});

describe("brightdata snapshot buffer (one download per snapshot)", () => {
  const entries = Array.from({ length: 65 }, (_, i) => ({ asin: `B0${String(i).padStart(8, "0")}`, name: `n${i}`, final_price: 5, currency: "USD", page_number: 1 }));
  const mk = (over: Partial<BrightDataOptions> = {}, replies?: (n: number) => Reply) => {
    let clock = 1_000_000;
    const h = createFakeHttp((_r, n) => (replies ? replies(n) : { status: 200, body: JSON.stringify(entries) }));
    const p = createBrightDataProvider(options(h.client, { now: () => clock, ...over }));
    return { h, p, tick: (ms: number) => { clock += ms; } };
  };
  const run = (id: string) => ({ provider: "brightdata", ref: encodeRunRef(id, 2) }) as const;

  it("3+ consecutive 20-record parts cost exactly one request, with correct slices", async () => {
    const { h, p } = mk();
    const parts = [];
    for (let off = 0; off < 65; off += 20) parts.push(await p.fetchPart({ run: run("snapA"), offset: off, limit: 20 }, live));
    expect(h.requests).toHaveLength(1);
    expect(parts.map((x) => x.ok && [x.value.rawCount, x.value.hasMore, x.value.records[0]?.ordinal])).toEqual([
      [20, true, 0], [20, true, 20], [20, true, 40], [5, false, 60],
    ]);
  });
  it("a replay of the same offset within the TTL returns the same slice", async () => {
    const { h, p } = mk();
    const a = await p.fetchPart({ run: run("snapA"), offset: 20, limit: 20 }, live);
    const b = await p.fetchPart({ run: run("snapA"), offset: 20, limit: 20 }, live);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(h.requests).toHaveLength(1);
  });
  it("TTL expiry re-downloads", async () => {
    const { h, p, tick } = mk();
    await p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live);
    tick(59_000);
    await p.fetchPart({ run: run("snapA"), offset: 20, limit: 20 }, live);
    expect(h.requests).toHaveLength(1);
    tick(61_000);
    await p.fetchPart({ run: run("snapA"), offset: 40, limit: 20 }, live);
    expect(h.requests).toHaveLength(2);
  });
  it("different refs do not share the buffer", async () => {
    const { h, p } = mk();
    await p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live);
    await p.fetchPart({ run: run("snapB"), offset: 0, limit: 20 }, live);
    expect(h.requests.map((r) => r.url.includes("snapA") ? "A" : "B")).toEqual(["A", "B"]);
  });
  it("errors and invalid bodies are not cached", async () => {
    const { h, p } = mk({}, (n) => (n === 1 ? { status: 500, body: "" } : n === 2 ? { status: 200, body: "{bad" } : { status: 200, body: JSON.stringify(entries) }));
    expect((await p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live)).ok).toBe(false);
    expect((await p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live)).ok).toBe(false);
    expect((await p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live)).ok).toBe(true);
    expect((await p.fetchPart({ run: run("snapA"), offset: 20, limit: 20 }, live)).ok).toBe(true);
    expect(h.requests).toHaveLength(3);
  });
  it("final part then confirmation fetch at offset == length costs no extra request", async () => {
    const { h, p } = mk();
    const last = await p.fetchPart({ run: run("snapA"), offset: 60, limit: 20 }, live);
    const conf = await p.fetchPart({ run: run("snapA"), offset: 65, limit: 20 }, live);
    expect(last.ok && [last.value.rawCount, last.value.hasMore]).toEqual([5, false]);
    expect(conf.ok && [conf.value.rawCount, conf.value.hasMore, conf.value.emptyPages, conf.value.records.length]).toEqual([0, false, [], 0]);
    expect(h.requests).toHaveLength(1);
  });
  it("offset beyond the snapshot is invalid_payload and drops the buffer", async () => {
    const { h, p } = mk();
    const r = await p.fetchPart({ run: run("snapA"), offset: 66, limit: 20 }, live);
    expect(r.ok).toBe(false);
    await p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live);
    expect(h.requests).toHaveLength(2);
  });
  it("TTL expiry after the final part still re-downloads", async () => {
    const { h, p, tick } = mk();
    await p.fetchPart({ run: run("snapA"), offset: 60, limit: 20 }, live);
    tick(61_000);
    await p.fetchPart({ run: run("snapA"), offset: 65, limit: 20 }, live);
    expect(h.requests).toHaveLength(2);
  });
  it("memory bound: oversized bodies are not buffered", async () => {
    const b = mk({ snapshotCacheMaxBytes: 10 });
    await b.p.fetchPart({ run: run("snapA"), offset: 60, limit: 20 }, live);
    await b.p.fetchPart({ run: run("snapA"), offset: 65, limit: 20 }, live);
    expect(b.h.requests).toHaveLength(2);
  });
  it("a fresh instance re-downloads", async () => {
    const a = mk();
    const b = mk();
    await a.p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live);
    await b.p.fetchPart({ run: run("snapA"), offset: 0, limit: 20 }, live);
    expect([a.h.requests.length, b.h.requests.length]).toEqual([1, 1]);
  });
});
