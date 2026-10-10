import { describe, expect, it } from "vitest";
import {
  pagesAllowedForPublic, parseProductId, parseSearchId, validateAdminScrapingBody, validateCreateSearchRequest,
  validateGetSearchQuery,
} from "../../../src/api/validate";
import { validateQueueMessage } from "../../../src/internal/validate-queue";

const cfg = { maxPages: 3 };
const fail = (code: string, field: string, problem: string) => ({ ok: false, code, details: [{ field, problem }] });

describe("validateCreateSearchRequest", () => {
  it("accepts a minimal body with defaults", () => {
    expect(validateCreateSearchRequest({ query: "  Protein   BARS " }, cfg)).toEqual({
      ok: true,
      value: { query: "Protein BARS", queryNormalized: "protein bars", marketplace: "US", pages: 1 },
    });
  });
  it("accepts explicit marketplace and pages up to maxPages", () => {
    const r = validateCreateSearchRequest({ query: "whey", marketplace: "US", pages: 3 }, cfg);
    expect(r).toMatchObject({ ok: true, value: { pages: 3, marketplace: "US" } });
  });
  it("rejects pages above maxPages and above the hard cap of 5", () => {
    expect(validateCreateSearchRequest({ query: "whey", pages: 4 }, cfg)).toEqual(fail("invalid_request", "pages", "too_large"));
    expect(validateCreateSearchRequest({ query: "whey", pages: 6 }, { maxPages: 99 })).toEqual(fail("invalid_request", "pages", "too_large"));
    expect(validateCreateSearchRequest({ query: "whey", pages: 5 }, { maxPages: 99 })).toMatchObject({ ok: true });
  });
  it.each([[0, "too_small"], [-1, "too_small"], [1.5, "not_an_integer"], ["2", "not_an_integer"], [null, "not_an_integer"], [NaN, "not_an_integer"]])(
    "rejects pages %s", (pages, problem) => {
      expect(validateCreateSearchRequest({ query: "whey", pages }, cfg)).toEqual(fail("invalid_request", "pages", problem));
    });
  it("treats a bad maxPages config as 1", () => {
    expect(validateCreateSearchRequest({ query: "whey", pages: 2 }, { maxPages: NaN })).toMatchObject({ ok: false, code: "invalid_request" });
  });
  it.each([null, [], "x", 5, true, undefined])("rejects non-object body %s", (b) => {
    expect(validateCreateSearchRequest(b, cfg)).toEqual(fail("invalid_request", "body", "not_an_object"));
  });
  it("rejects unknown keys including prototype-ish keys without echoing them", () => {
    expect(validateCreateSearchRequest({ query: "whey", extra: 1 }, cfg)).toEqual(fail("invalid_request", "body", "unknown_key"));
    const proto: unknown = JSON.parse('{"query":"whey","__proto__":{"x":1}}');
    expect(validateCreateSearchRequest(proto, cfg)).toEqual(fail("invalid_request", "body", "unknown_key"));
    const ctor: unknown = JSON.parse('{"query":"whey","constructor":1}');
    expect(validateCreateSearchRequest(ctor, cfg)).toEqual(fail("invalid_request", "body", "unknown_key"));
  });
  it("rejects unsupported marketplaces", () => {
    expect(validateCreateSearchRequest({ query: "whey", marketplace: "UK" }, cfg)).toEqual(fail("unsupported_marketplace", "marketplace", "unsupported"));
    expect(validateCreateSearchRequest({ query: "whey", marketplace: "us" }, cfg)).toMatchObject({ code: "unsupported_marketplace" });
    expect(validateCreateSearchRequest({ query: "whey", marketplace: null }, cfg)).toEqual(fail("unsupported_marketplace", "marketplace", "not_a_string"));
  });
  it("maps query rejection reasons to invalid_query", () => {
    expect(validateCreateSearchRequest({ query: "a" }, cfg)).toEqual(fail("invalid_query", "query", "too_short"));
    expect(validateCreateSearchRequest({ query: "https://x.com/a" }, cfg)).toEqual(fail("invalid_query", "query", "url_like"));
    expect(validateCreateSearchRequest({ query: "a<b" }, cfg)).toEqual(fail("invalid_query", "query", "disallowed_character"));
    expect(validateCreateSearchRequest({ query: 12 }, cfg)).toEqual(fail("invalid_query", "query", "not_a_string"));
    expect(validateCreateSearchRequest({}, cfg)).toEqual(fail("invalid_query", "query", "not_a_string"));
  });
  it("precedence: invalid_request beats unsupported_marketplace beats invalid_query", () => {
    expect(validateCreateSearchRequest({ query: "a", marketplace: "UK", pages: 9 }, cfg)).toMatchObject({ code: "invalid_request" });
    expect(validateCreateSearchRequest({ query: "a", marketplace: "UK" }, cfg)).toMatchObject({ code: "unsupported_marketplace" });
  });
  it("never echoes input values in details", () => {
    const secret = "SECRET-VALUE-123";
    const outs = [
      validateCreateSearchRequest({ query: secret + "<>" }, cfg),
      validateCreateSearchRequest({ query: "whey", marketplace: secret }, cfg),
      validateCreateSearchRequest({ query: "whey", [secret]: 1 }, cfg),
      validateCreateSearchRequest({ query: "whey", pages: secret }, cfg),
    ];
    for (const o of outs) expect(JSON.stringify(o)).not.toContain(secret);
  });
  it("never throws on hostile inputs", () => {
    const hostile: unknown[] = [Object.create(null), new Date(), () => 1, Symbol("x"), 10n, { query: { toString() { throw new Error("x"); } } }];
    for (const h of hostile) expect(() => validateCreateSearchRequest(h, cfg)).not.toThrow();
  });
});

describe("pagesAllowedForPublic", () => {
  it.each([
    [false, false, 1, true],
    [false, false, 2, false],
    [true, false, 3, true],
    [false, true, 3, true],
    [true, true, 5, true],
    [true, true, 0, false],
    [true, true, 1.5, false],
  ])("cached=%s curated=%s pages=%s -> %s", (c, u, p, exp) => {
    expect(pagesAllowedForPublic(c, u, p)).toBe(exp);
  });
});

describe("validateGetSearchQuery", () => {
  it("defaults", () => {
    expect(validateGetSearchQuery({})).toEqual({ ok: true, value: { limit: 25 } });
  });
  it("accepts limit, section and cursor", () => {
    expect(validateGetSearchQuery({ limit: "100", section: "ranked", cursor: "abc_DEF-123=" })).toEqual({
      ok: true, value: { limit: 100, section: "ranked", cursor: "abc_DEF-123=" },
    });
    for (const s of ["ranked", "rankedUnverified", "unrankable"]) expect(validateGetSearchQuery({ section: s })).toMatchObject({ ok: true });
  });
  it.each(["0", "101", "-1", "1.5", "abc", "", "01", " 5", "1e2", "1000"])("rejects limit %j", (limit) => {
    expect(validateGetSearchQuery({ limit })).toMatchObject({ ok: false, code: "invalid_request" });
  });
  it("rejects bad section, cursor without section, empty/oversized/odd cursor, unknown params", () => {
    expect(validateGetSearchQuery({ section: "Ranked" })).toMatchObject({ ok: false });
    expect(validateGetSearchQuery({ cursor: "abc" })).toEqual(fail("invalid_request", "cursor", "requires_section"));
    expect(validateGetSearchQuery({ section: "ranked", cursor: "" })).toEqual(fail("invalid_request", "cursor", "empty"));
    expect(validateGetSearchQuery({ section: "ranked", cursor: "a".repeat(513) })).toEqual(fail("invalid_request", "cursor", "too_long"));
    expect(validateGetSearchQuery({ section: "ranked", cursor: "a".repeat(512) })).toMatchObject({ ok: true });
    expect(validateGetSearchQuery({ section: "ranked", cursor: "a b" })).toEqual(fail("invalid_request", "cursor", "malformed"));
    expect(validateGetSearchQuery({ foo: "1" })).toEqual(fail("invalid_request", "query", "unknown_parameter"));
    expect(validateGetSearchQuery({ __proto__x: "1" } as Record<string, string>)).toMatchObject({ ok: false });
  });
  it("accepts an entries() source and rejects repeated parameters", () => {
    const mk = (pairs: [string, string][]) => ({ entries: () => pairs });
    expect(validateGetSearchQuery(mk([["limit", "5"]]))).toEqual({ ok: true, value: { limit: 5 } });
    expect(validateGetSearchQuery(mk([["limit", "5"], ["limit", "6"]]))).toEqual(fail("invalid_request", "query", "duplicate_parameter"));
  });
});

describe("id parsers", () => {
  it("parseSearchId", () => {
    expect(parseSearchId("srch_0123456789abcdefghij")).toBe("srch_0123456789abcdefghij");
    expect(parseSearchId("srch_0123456789abcdefghi")).toBeNull();
    expect(parseSearchId("srch_0123456789abcdefghijk")).toBeNull();
    expect(parseSearchId("job_0123456789abcdefghij")).toBeNull();
    expect(parseSearchId("srch_0123456789abcdefgh!j")).toBeNull();
    expect(parseSearchId("")).toBeNull();
  });
  it("parseProductId", () => {
    const h = "a".repeat(64);
    for (const ok of ["asin:US:B0ABC12345", `url:US:${h}`, `raw:US:${h}`, "unidentified:US:srch_0123456789abcdefghij:0"]) {
      expect(parseProductId(ok)).toBe(ok);
    }
    for (const bad of ["asin:US:b0abc12345", "asin::B0ABC12345", "asin:US:", "asin:US:B0ABC1234", "url:US:xyz", "", "asin:US:B0ABC12345\n", "x".repeat(500)]) {
      expect(parseProductId(bad)).toBeNull();
    }
  });
});

describe("validateAdminScrapingBody", () => {
  it("accepts { enabled: boolean } only", () => {
    expect(validateAdminScrapingBody({ enabled: false })).toEqual({ ok: true, value: { enabled: false } });
    expect(validateAdminScrapingBody({ enabled: "true" })).toEqual(fail("invalid_request", "enabled", "not_a_boolean"));
    expect(validateAdminScrapingBody({})).toEqual(fail("invalid_request", "enabled", "not_a_boolean"));
    expect(validateAdminScrapingBody({ enabled: true, x: 1 })).toEqual(fail("invalid_request", "body", "unknown_key"));
    expect(validateAdminScrapingBody(null)).toEqual(fail("invalid_request", "body", "not_an_object"));
  });
});

describe("ProductId shape is single-sourced with the queue validator", () => {
  const SID = "srch_0123456789abcdefghij";
  const h = "a".repeat(64);
  const cases: [string, boolean][] = [
    ["asin:US:B0ABC12345", true], [`url:US:${h}`, true], [`raw:US:${h}`, true], [`unidentified:US:${SID}:0`, true],
    ["asin:US:b0abc12345", false], ["asin:US:", false], ["asin:US:B0ABC1234", false], [`url:US:${"A".repeat(64)}`, false],
    ["", false], ["asin:US:B0ABC12345\n", false], ["x".repeat(500), false], [`unidentified:US:${SID}:`, false],
  ];
  it.each(cases)("%s -> %s", (id, valid) => {
    const msg = {
      v: 1, type: "nutrition.lookup", messageId: "m2", idempotencyKey: `nutrition.lookup:${SID}:0:1`, enqueuedAt: 0,
      origin: "consumer", traceId: "t2", resend: 0, searchId: SID, productIds: [id], round: 1,
    };
    expect(parseProductId(id) !== null).toBe(valid);
    expect(validateQueueMessage(msg).ok).toBe(valid);
  });
});

describe("duplicate JSON keys", () => {
  it("are last-wins (standard JSON.parse)", () => {
    const body: unknown = JSON.parse('{"query":"first","query":"second protein"}');
    expect(validateCreateSearchRequest(body, cfg)).toMatchObject({ ok: true, value: { queryNormalized: "second protein" } });
  });
});
