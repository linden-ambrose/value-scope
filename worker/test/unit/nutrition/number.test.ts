import { describe, expect, it } from "vitest";
import type { CurrencyCode } from "@valuescope/contracts";
import { parseAmount, parseDecimalString, parsePriceMinor, roundHalfUp, US_HINT } from "../../../src/domain/number";
import type { SeparatorHint } from "../../../src/domain/number";

const EU: SeparatorHint = { decimal: ",", group: "." };
const USD = "USD" as CurrencyCode;
const val = (s: string, h: SeparatorHint = US_HINT): unknown => {
  const r = parseDecimalString(s, h);
  return r.ok ? r.value : r.reason;
};

describe("section 4.1 parser vectors (24/24)", () => {
  // [input, hint, expected]; "any" rows are asserted under both the US and the EU hint.
  const any: [string, number | string][] = [
    ["1.299,99", 1299.99],
    ["1.234,56", 1234.56],
    ["1.234.567,89", 1234567.89],
    ["1.2.3", "ambiguous_separator"],
    ["12,345,678", 12345678],
    ["1 299,99", 1299.99],
    ["+5", 5],
    ["-5", -5],
    ["−5", -5],
    ["10-12 g", "range"],
    ["free", "no_number"],
    ["", "empty"],
  ];
  for (const [input, expected] of any) {
    it(`any hint: ${JSON.stringify(input)} -> ${expected}`, () => {
      expect(val(input, US_HINT)).toBe(expected);
      expect(val(input, EU)).toBe(expected);
    });
  }
  const us: [string, number | string][] = [
    ["$1,299.99", 1299.99],
    ["1,29.9", "ambiguous_separator"],
    ["12,50", 12.5], // intentional change: prototype parse_number gave 1250.0
    ["1,234", 1234],
    ["1,500", 1500],
    ["0,500", 0.5],
    ["0.500", 0.5],
    ["1,5", 1.5],
    ["USD 12", 12],
    ["12.999", 12.999],
    ["12.990", 12.99],
  ];
  for (const [input, expected] of us) {
    it(`US: ${JSON.stringify(input)} -> ${expected}`, () => {
      expect(val(input)).toBe(expected);
    });
  }
  it("group='.' locale: 1.299 -> 1299 (grouping)", () => {
    expect(val("1.299", { decimal: ",", group: "." })).toBe(1299);
  });
  it("US vs EU hint differ only where the doc says so", () => {
    expect(val("1.299", US_HINT)).toBe(1.299);
    expect(val("1,234", EU)).toBe(1.234);
  });
  it("signed generic parser, rejecting wrappers (vector -5 and U+2212 5)", () => {
    expect(parseAmount("-5", US_HINT)).toEqual({ ok: false, reason: "negative" }); // prototype _float: 5.0
    expect(parseAmount("−5", US_HINT)).toEqual({ ok: false, reason: "negative" });
    expect(parsePriceMinor("-5", USD, US_HINT)).toEqual({ ok: false, reason: "negative" });
  });
  it("price vectors: 12.999 -> price_invalid, 12.990 -> 1299, 0,500 -> 50, $1,299.99 -> 129999", () => {
    expect(parsePriceMinor("12.999", USD, US_HINT)).toEqual({ ok: false, reason: "price_invalid" });
    expect(parsePriceMinor("12.990", USD, US_HINT)).toEqual({ ok: true, amountMinor: 1299 });
    expect(parsePriceMinor("0,500", USD, US_HINT)).toEqual({ ok: true, amountMinor: 50 });
    expect(parsePriceMinor("$1,299.99", USD, US_HINT)).toEqual({ ok: true, amountMinor: 129999 });
    expect(parsePriceMinor("12,50", USD, US_HINT)).toEqual({ ok: true, amountMinor: 1250 }); // E19
  });
});

describe("decimals field and edge shapes", () => {
  it("reports decimals from the text", () => {
    expect(parseDecimalString("0,500", US_HINT)).toEqual({ ok: true, value: 0.5, decimals: 3 });
    expect(parseDecimalString("1,234", US_HINT)).toEqual({ ok: true, value: 1234, decimals: 0 });
    expect(parseDecimalString("12", US_HINT)).toEqual({ ok: true, value: 12, decimals: 0 });
  });
  it("sign handling around symbols", () => {
    expect(val("$-5")).toBe(-5);
    expect(val("-$5")).toBe(-5);
    expect(val("-0")).toBe(0);
    const z = parseDecimalString("-0", US_HINT);
    expect(z.ok && Object.is(z.value, 0)).toBe(true); // never negative zero
  });
  it("space and NBSP grouping", () => {
    expect(val("1 299,99")).toBe(1299.99);
    expect(val("1 299")).toBe(1299);
    expect(val("1  299")).toBe("ambiguous_separator");
    expect(val("1 29")).toBe("ambiguous_separator");
    expect(val("1 299.99,5")).toBe("ambiguous_separator");
    expect(val("1,299 000")).toBe("ambiguous_separator");
  });
  it("ambiguous shapes are rejected, not guessed", () => {
    expect(val("1.234,56,7")).toBe("ambiguous_separator");
    expect(val("1,2.3.4")).toBe("ambiguous_separator");
    expect(val("1234,567")).toBe(1234.567); // head 4 digits: decimal, not grouping
    expect(val(".5")).toBe("ambiguous_separator"); // ASSUMPTION documented in number.ts
    expect(val("12,34,56")).toBe("ambiguous_separator");
  });
  it("huge values and non-finite", () => {
    expect(val("9".repeat(400))).toBe("not_finite");
    expect(parseAmount(Number.NaN, US_HINT)).toEqual({ ok: false, reason: "not_finite" });
    expect(parseAmount(Infinity, US_HINT)).toEqual({ ok: false, reason: "not_finite" });
    expect(parseAmount(-Infinity, US_HINT)).toEqual({ ok: false, reason: "not_finite" });
    expect(parsePriceMinor(Number.NaN, USD, US_HINT)).toEqual({ ok: false, reason: "not_finite" });
    expect(parsePriceMinor("9".repeat(30), USD, US_HINT)).toEqual({ ok: false, reason: "price_invalid" });
    expect(parsePriceMinor(1e21, USD, US_HINT)).toEqual({ ok: false, reason: "price_invalid" });
  });
});

describe("ported from tests/test_ranking.py parse_number", () => {
  it("None/bool/number/NaN/inf/strings", () => {
    expect(parseAmount(null, US_HINT)).toEqual({ ok: false, reason: "empty" });
    expect(parseAmount(true, US_HINT)).toEqual({ ok: false, reason: "no_number" }); // bool rejected
    expect(parseAmount(5, US_HINT)).toEqual({ ok: true, value: 5, decimals: 0 });
    expect(parseAmount("$1,299.99", US_HINT)).toEqual({ ok: true, value: 1299.99, decimals: 2 });
    expect(parseAmount("USD 12", US_HINT)).toEqual({ ok: true, value: 12, decimals: 0 });
    expect(parseAmount("free", US_HINT)).toEqual({ ok: false, reason: "no_number" });
    expect(parseAmount("", US_HINT)).toEqual({ ok: false, reason: "empty" });
  });
  it("dict extraction moved to the adapter: objects are not numbers here", () => {
    expect(parseAmount({ amount: "4.50" }, US_HINT)).toEqual({ ok: false, reason: "no_number" });
    expect(parseAmount({}, US_HINT)).toEqual({ ok: false, reason: "no_number" });
  });
});

describe("ported from tests/test_ranking.py extract_price (value level only)", () => {
  it("string and numeric prices become minor units", () => {
    expect(parsePriceMinor("$9.99", USD, US_HINT)).toEqual({ ok: true, amountMinor: 999 });
    expect(parsePriceMinor("$5", USD, US_HINT)).toEqual({ ok: true, amountMinor: 500 });
    expect(parsePriceMinor("$7.25", USD, US_HINT)).toEqual({ ok: true, amountMinor: 725 });
    expect(parsePriceMinor(3, USD, US_HINT)).toEqual({ ok: true, amountMinor: 300 });
    expect(parsePriceMinor(9.99, USD, US_HINT)).toEqual({ ok: true, amountMinor: 999 });
    expect(parsePriceMinor(0.1 + 0.2, USD, US_HINT)).toEqual({ ok: false, reason: "price_invalid" }); // 0.30000000000000004: no float rounding
    expect(parsePriceMinor("n/a", USD, US_HINT)).toEqual({ ok: false, reason: "no_number" });
    expect(parsePriceMinor(null, USD, US_HINT)).toEqual({ ok: false, reason: "empty" });
    expect(parsePriceMinor({}, USD, US_HINT)).toEqual({ ok: false, reason: "no_number" });
  });
  it("negative: number -4 and string '-4' are both rejected (intentional change: prototype turned '-4' into 4.0)", () => {
    expect(parsePriceMinor(-4, USD, US_HINT)).toEqual({ ok: false, reason: "negative" });
    expect(parsePriceMinor("-4", USD, US_HINT)).toEqual({ ok: false, reason: "negative" });
  });
  it("zero parses (the > 0 gate lives in proteinPerDollar / price validity)", () => {
    expect(parsePriceMinor(0, USD, US_HINT)).toEqual({ ok: true, amountMinor: 0 });
  });
  it("currency exponent: JPY 0 decimals, unknown currency", () => {
    expect(parsePriceMinor("1,200", "JPY" as CurrencyCode, US_HINT)).toEqual({ ok: true, amountMinor: 1200 });
    expect(parsePriceMinor("12.5", "JPY" as CurrencyCode, US_HINT)).toEqual({ ok: false, reason: "price_invalid" });
    expect(parsePriceMinor("12.5", "XXX" as CurrencyCode, US_HINT)).toEqual({ ok: false, reason: "price_invalid" });
  });
});

describe("ported from tests/test_nutrition.py _float (parseAmount)", () => {
  const cases: [unknown, number | null][] = [
    [null, null], [3, 3], [2.5, 2.5], ["25 g", 25], ["1.5g", 1.5], ["n/a", null], ["", null], [{}, null],
  ];
  for (const [input, expected] of cases) {
    it(`${JSON.stringify(input)} -> ${expected}`, () => {
      const r = parseAmount(input, US_HINT);
      expect(r.ok ? r.value : null).toBe(expected);
    });
  }
  it("'-5' is now rejected (intentional change: prototype _float returned 5.0; test_float_negative xfail)", () => {
    expect(parseAmount("-5", US_HINT)).toEqual({ ok: false, reason: "negative" });
  });
  it("ranges rejected", () => {
    expect(parseAmount("10-12 g", US_HINT)).toEqual({ ok: false, reason: "range" });
  });
});

describe("roundHalfUp", () => {
  it("half up at the documented places", () => {
    expect(roundHalfUp(24.19966, 3)).toBe(24.2);
    expect(roundHalfUp(1.0005, 3)).toBe(1.001);
    expect(roundHalfUp(1.005, 2)).toBe(1.01);
    expect(roundHalfUp(2.5, 0)).toBe(3);
    expect(roundHalfUp(0.04, 1)).toBe(0);
    expect(roundHalfUp(9.95, 1)).toBe(10);
    expect(roundHalfUp(99.9996, 3)).toBe(100);
    expect(roundHalfUp(-2.5, 0)).toBe(-3);
    expect(roundHalfUp(725.747792, 1)).toBe(725.7);
  });
  it("passes non-finite through", () => {
    expect(Number.isNaN(roundHalfUp(Number.NaN, 2))).toBe(true);
    expect(roundHalfUp(Infinity, 2)).toBe(Infinity);
  });
});

describe("correction cycle 1: no number from a prefix of a longer expression", () => {
  for (const bad of ["1e-7", "1e5", "1E5", "1/2", "1 1/2", "3x4", "3 x 4", "3*4", "5+3", "5%", "5 %", "1×2"]) {
    it(`amount and price reject ${JSON.stringify(bad)}`, () => {
      expect(parseAmount(bad, US_HINT).ok).toBe(false);
      expect(parsePriceMinor(bad, USD, US_HINT).ok).toBe(false);
    });
  }
  it("exact reasons", () => {
    expect(parseAmount("1e-7", US_HINT)).toEqual({ ok: false, reason: "ambiguous_separator" });
    expect(parsePriceMinor("1e5", USD, US_HINT)).toEqual({ ok: false, reason: "ambiguous_separator" });
    expect(parseAmount("1-2", US_HINT)).toEqual({ ok: false, reason: "range" });
  });
  it("legitimate trailing units and parentheses still parse", () => {
    expect(parseAmount("20 g (15%)", US_HINT)).toMatchObject({ ok: true, value: 20 });
    expect(parseAmount("5 g", US_HINT)).toMatchObject({ ok: true, value: 5 });
    expect(parseAmount("1.5e", US_HINT)).toMatchObject({ ok: true, value: 1.5 });
    expect(parseAmount("12 eggs", US_HINT)).toMatchObject({ ok: true, value: 12 });
  });
});

describe("correction cycle 1: sign separated by whitespace", () => {
  it("'- 5' and '- $5' are negative", () => {
    expect(val("- 5")).toBe(-5);
    expect(val("- $5")).toBe(-5);
    expect(val("-  5")).toBe(-5);
    expect(parseAmount("- 5", US_HINT)).toEqual({ ok: false, reason: "negative" });
    expect(parseAmount("- $5", US_HINT)).toEqual({ ok: false, reason: "negative" });
    expect(parsePriceMinor("- 5", USD, US_HINT)).toEqual({ ok: false, reason: "negative" });
    expect(parsePriceMinor("- $5", USD, US_HINT)).toEqual({ ok: false, reason: "negative" });
    expect(val("− 5")).toBe(-5);
  });
  it("no sign means positive", () => {
    expect(val("USD 5")).toBe(5);
  });
});

describe("correction cycle 2: vulgar fractions, super/subscripts, full-width digits", () => {
  for (const bad of ["2½ cups", "1¼", "3¾", "2 ½", "1⁄ 2", "1⅓2", "2²", "5³", "H2₂", "1₂", "1２", "½5", "²5"]) {
    it(`amount and price reject ${JSON.stringify(bad)}`, () => {
      expect(parseAmount(bad, US_HINT).ok).toBe(false);
      expect(parsePriceMinor(bad, USD, US_HINT).ok).toBe(false);
    });
  }
  it("lone fractions / full-width digits are errors, never numbers", () => {
    for (const s of ["½", "¾", "⅓", "１２", "²"]) {
      expect(parseAmount(s, US_HINT)).toEqual({ ok: false, reason: "no_number" });
      expect(parsePriceMinor(s, USD, US_HINT).ok).toBe(false);
    }
  });
  it("2½ is ambiguous_separator", () => {
    expect(parseAmount("2½ cups", US_HINT)).toEqual({ ok: false, reason: "ambiguous_separator" });
  });
});
