import { describe, expect, it } from "vitest";
import { hasValidGtin14CheckDigit, normalizeGtin } from "../../../src/domain/gtin";

describe("normalizeGtin", () => {
  it("UPC-A (12) and EAN-13 with leading 0 normalise to the same GTIN-14", () => {
    const a = normalizeGtin("012345678905");
    const b = normalizeGtin("0012345678905");
    expect(a).toEqual({ ok: true, gtin: "00012345678905" });
    expect(b).toEqual(a);
    expect(normalizeGtin("00012345678905")).toEqual(a);
  });
  it("GTIN-8, EAN-13", () => {
    expect(normalizeGtin("96385074")).toEqual({ ok: true, gtin: "00000096385074" });
    expect(normalizeGtin("4006381333931")).toEqual({ ok: true, gtin: "04006381333931" });
  });
  it("strips non-digits", () => expect(normalizeGtin(" 0-12345 678905 ")).toEqual({ ok: true, gtin: "00012345678905" }));
  it("bad check digit -> failure value (prototype accepted it)", () => expect(normalizeGtin("012345678906")).toEqual({ ok: false, reason: "check_digit" }));
  it("length outside 8..14", () => {
    expect(normalizeGtin("1234567")).toEqual({ ok: false, reason: "length" });
    expect(normalizeGtin("123456789012345")).toEqual({ ok: false, reason: "length" });
    expect(normalizeGtin("")).toEqual({ ok: false, reason: "length" });
  });
  it("all zeros and non-text", () => {
    expect(normalizeGtin("00000000")).toEqual({ ok: false, reason: "all_zero" });
    expect(normalizeGtin(null)).toEqual({ ok: false, reason: "not_text_or_number" });
    expect(normalizeGtin({})).toEqual({ ok: false, reason: "not_text_or_number" });
  });
  it("check digit helper rejects non-14-digit input", () => expect(hasValidGtin14CheckDigit("123")).toBe(false));
});

describe("normalizeGtin extra input shapes", () => {
  it("number-typed input", () => {
    expect(normalizeGtin(96385074)).toEqual({ ok: true, gtin: "00000096385074" });
    expect(normalizeGtin(12345678905)).toEqual({ ok: true, gtin: "00012345678905" }); // 11 digits, doc allows 8..14
    expect(normalizeGtin(-5)).toEqual({ ok: false, reason: "not_text_or_number" });
    expect(normalizeGtin(1.5)).toEqual({ ok: false, reason: "not_text_or_number" });
  });
  it("abc, null, undefined", () => {
    expect(normalizeGtin("abc")).toEqual({ ok: false, reason: "length" });
    expect(normalizeGtin(null)).toEqual({ ok: false, reason: "not_text_or_number" });
    expect(normalizeGtin(undefined)).toEqual({ ok: false, reason: "not_text_or_number" });
  });
  it("8-digit and 14-digit valid, 12-digit padded", () => {
    expect(normalizeGtin("96385074")).toEqual({ ok: true, gtin: "00000096385074" });
    expect(normalizeGtin("10012345678902")).toEqual({ ok: true, gtin: "10012345678902" });
    expect(normalizeGtin("036000291452")).toEqual({ ok: true, gtin: "00036000291452" });
  });
});
