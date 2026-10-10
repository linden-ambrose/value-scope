import { describe, expect, it } from "vitest";
import { validateGetSearchQuery } from "../../../src/api/validate";

describe("validateGetSearchQuery with real URLSearchParams", () => {
  it("parses a typical query string", () => {
    expect(validateGetSearchQuery(new URL("http://x/api/searches/s?limit=10&section=unrankable&cursor=abc").searchParams)).toEqual({
      ok: true, value: { limit: 10, section: "unrankable", cursor: "abc" },
    });
  });
  it("rejects repeated and unknown parameters", () => {
    expect(validateGetSearchQuery(new URLSearchParams("limit=1&limit=2"))).toMatchObject({ ok: false, code: "invalid_request" });
    expect(validateGetSearchQuery(new URLSearchParams("page=2"))).toMatchObject({ ok: false });
    expect(validateGetSearchQuery(new URLSearchParams("cursor=abc"))).toMatchObject({ ok: false });
  });
  it("decodes percent-encoding before validation (space is rejected in a cursor)", () => {
    expect(validateGetSearchQuery(new URLSearchParams("section=ranked&cursor=a%20b"))).toMatchObject({ ok: false });
  });
  it("empty query string gives defaults", () => {
    expect(validateGetSearchQuery(new URLSearchParams(""))).toEqual({ ok: true, value: { limit: 25 } });
  });
});
