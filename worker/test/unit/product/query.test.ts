import { describe, expect, it } from "vitest";
import { normalizeQuery, queryKey, searchKey } from "../../../src/domain/query";

const ok = (queryNormalized: string, queryDisplay: string) => ({ ok: true, queryNormalized, queryDisplay });
const rej = (reason: string) => ({ ok: false, reason });

describe("normalizeQuery: queue-lifecycle.md section 2 table", () => {
  it.each([
    ["  Protein   BARS ", ok("protein bars", "Protein BARS")],
    ["Whey & Casein", ok("whey & casein", "Whey & Casein")],
    ["protein\u200B bars", ok("protein bars", "protein bars")],
    ["a", rej("too_short")],
    ["https://x.com/a", rej("url_like")],
  ])("%j", (raw, expected) => {
    expect(normalizeQuery(raw)).toEqual(expected);
  });
});

describe("normalizeQuery: NFKC, case and whitespace", () => {
  it.each([
    ["ＷＨＥＹ  Ｐｒｏｔｅｉｎ", ok("whey protein", "WHEY Protein")],
    ["５０ G", ok("50 g", "50 G")],
    ["\tPROTEIN\n\tBars\r\n", ok("protein bars", "PROTEIN Bars")],
    ["Pro\ttein", ok("pro tein", "Pro tein")],
    ["   Mixed\u00A0\u00A0Case  ", ok("mixed case", "Mixed Case")],
  ])("%j", (raw, expected) => {
    expect(normalizeQuery(raw)).toEqual(expected);
  });
});

describe("normalizeQuery: zero-width, bidi and control characters are removed", () => {
  it.each([
    ["pro\u200Bte\u200Din", ok("protein", "protein")],
    ["pro\u2060tein", ok("protein", "protein")],
    ["pro\uFEFFtein", ok("protein", "protein")],
    ["wh\u200Fe\u202Ay \u2067protein\u2069", ok("whey protein", "whey protein")],
    ["\u202Ewhey\u202C protein", ok("whey protein", "whey protein")],
    ["whey\u0007 protein", ok("whey protein", "whey protein")],
    ["\u200B\u200B", rej("too_short")],
    ["\u200Ba", rej("too_short")],
    ["   ", rej("too_short")],
  ])("%j", (raw, expected) => {
    expect(normalizeQuery(raw)).toEqual(expected);
  });
});

describe("normalizeQuery: length boundaries (code points, after cleaning)", () => {
  const cp = (n: number, ch: string) => ch.repeat(n);
  it("1 code point is too_short", () => expect(normalizeQuery("a")).toEqual(rej("too_short")));
  it("2 code points is ok", () => expect(normalizeQuery("ab")).toEqual(ok("ab", "ab")));
  it("100 code points is ok", () => expect(normalizeQuery(cp(100, "a"))).toEqual(ok(cp(100, "a"), cp(100, "a"))));
  it("101 code points is too_long", () => expect(normalizeQuery(cp(101, "a"))).toEqual(rej("too_long")));
  it("100 non-BMP mathematical letters fold by NFKC to 100 code points", () => {
    // U+1D400 MATHEMATICAL BOLD CAPITAL A: 2 UTF-16 code units each, NFKC folds to 'A'.
    expect(normalizeQuery(cp(100, "\u{1D400}"))).toEqual(ok(cp(100, "a"), cp(100, "A")));
  });
  it("101 non-BMP mathematical letters is too_long", () => {
    expect(normalizeQuery(cp(101, "\u{1D400}"))).toEqual(rej("too_long"));
  });
  it("length is checked after cleaning: zero-width padding does not count", () => {
    expect(normalizeQuery(`${cp(50, "\u200B")}a${cp(50, "\u200B")}`)).toEqual(rej("too_short"));
  });
  it("a raw input over 1,000 code units is rejected as too_long before the heavy steps", () => {
    expect(normalizeQuery(cp(1001, "a"))).toEqual(rej("too_long"));
  });
  it("emoji are disallowed characters, never letters", () => {
    expect(normalizeQuery("ab\u{1F600}")).toEqual(rej("disallowed_character"));
    expect(normalizeQuery("\u{1F600}\u{1F600}")).toEqual(rej("disallowed_character"));
  });
});

describe("normalizeQuery: token limit (12 tokens)", () => {
  it("12 tokens is ok", () => {
    const q = "one two three four five six seven eight nine ten eleven twelve";
    expect(normalizeQuery(q)).toEqual(ok(q, q));
  });
  it("13 tokens is too_many_tokens", () => {
    const q = "one two three four five six seven eight nine ten eleven twelve thirteen";
    expect(normalizeQuery(q)).toEqual(rej("too_many_tokens"));
  });
});

describe("normalizeQuery: allowed punctuation", () => {
  it.each(["whey & casein", "o'brien", "non-gmo", "vitamin c.", "a,b", "c+d", "100%", "ac/dc"])("%j is ok", (q) => {
    expect(normalizeQuery(q)).toEqual(ok(q, q));
  });
});

describe("normalizeQuery: disallowed characters", () => {
  it.each(["<", ">", "{", "}", "|", "\\", "^", "~", "[", "]", ";", "!", "?", "#", "@", "$", "*", "(", ")", '"', "_", "=", ":"])(
    "ab %j cd is disallowed_character",
    (ch) => {
      expect(normalizeQuery(`ab${ch}cd`)).toEqual(rej("disallowed_character"));
    },
  );
  it("lone surrogates do not throw and are disallowed", () => {
    expect(normalizeQuery("ab\uDC00")).toEqual(rej("disallowed_character"));
    expect(normalizeQuery("a\uD800b")).toEqual(rej("disallowed_character"));
  });
});

describe("normalizeQuery: url_like (checked after lower-casing, before the charset rule)", () => {
  it.each(["HTTP://x", "www.x.com", "chttps", "x://y", "Example://X", "https://x"])("%j is url_like", (q) => {
    expect(normalizeQuery(q)).toEqual(rej("url_like"));
  });
  it("'www' without a dot is an ordinary word", () => {
    expect(normalizeQuery("www")).toEqual(ok("www", "www"));
  });
  it("'ww.x' is not url_like", () => {
    expect(normalizeQuery("ww.x")).toEqual(ok("ww.x", "ww.x"));
  });
});

describe("normalizeQuery: letters, digits and accents", () => {
  it("accented letters are kept", () => {
    expect(normalizeQuery("Crème Brûlée")).toEqual(ok("crème brûlée", "Crème Brûlée"));
  });
  it("decomposed accents are composed by NFKC before the check", () => {
    expect(normalizeQuery("Cre\u0300me Bru\u0302le\u0301e")).toEqual(ok("crème brûlée", "Crème Brûlée"));
  });
  it("digits and units", () => {
    expect(normalizeQuery("protein 20g")).toEqual(ok("protein 20g", "protein 20g"));
    expect(normalizeQuery("Protein 20G")).toEqual(ok("protein 20g", "Protein 20G"));
  });
});

describe("normalizeQuery: non-strings", () => {
  it.each([null, undefined, 5, {}, [], true, new String("ab")])("%s is not_a_string", (raw) => {
    expect(normalizeQuery(raw)).toEqual(rej("not_a_string"));
  });
});

describe("normalizeQuery: idempotence", () => {
  const samples = [
    "  Protein   BARS ",
    "ＷＨＥＹ  Ｐｒｏｔｅｉｎ",
    "Crème Brûlée",
    "whey & casein",
    "KelvinK",
    "ﬁsh oil",
    "\u{1D400}\u{1D401}",
  ];
  it.each(samples)("%j", (raw) => {
    const first = normalizeQuery(raw);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = normalizeQuery(first.queryNormalized);
    expect(second.ok && second.queryNormalized).toBe(first.queryNormalized);
    const fromDisplay = normalizeQuery(first.queryDisplay);
    expect(fromDisplay.ok && fromDisplay.queryNormalized).toBe(first.queryNormalized);
  });
  it("U+0130 lower-cases to 'i' + U+0307 (a combining mark, not a letter), so it is disallowed_character", () => {
    expect(normalizeQuery("İstanbul")).toEqual(rej("disallowed_character"));
  });


  it("every code point (single character in context) is idempotent and never throws", () => {
    const failures: string[] = [];
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const r = normalizeQuery(`ab${String.fromCodePoint(c)}cd`);
      if (!r.ok) continue;
      const again = normalizeQuery(r.queryNormalized);
      if (!again.ok || again.queryNormalized !== r.queryNormalized) failures.push(c.toString(16));
    }
    expect(failures).toEqual([]);
  });
});

describe("keys", () => {
  it("searchKey is <marketplace>|<queryNormalized>|<pages>", () => {
    expect(searchKey("US", "whey protein", 1)).toBe("US|whey protein|1");
    expect(searchKey("US", "whey protein", 3)).toBe("US|whey protein|3");
    expect(searchKey("US", "whey protein", 5)).toBe("US|whey protein|5");
  });
  it("queryKey is <marketplace>|<queryNormalized>", () => {
    expect(queryKey("US", "whey protein")).toBe("US|whey protein");
  });
  it("two spellings of one query give the same searchKey", () => {
    const spellings = ["  Protein   BARS ", "protein bars", "PROTEIN\tBARS", "Ｐｒｏｔｅｉｎ Ｂａｒｓ", "protein\u200B bars", "protein bars\u0007"];
    const keys = spellings.map((raw) => {
      const r = normalizeQuery(raw);
      if (!r.ok) throw new Error(`unexpected rejection for ${JSON.stringify(raw)}: ${r.reason}`);
      return searchKey("US", r.queryNormalized, 1);
    });
    expect(new Set(keys)).toEqual(new Set(["US|protein bars|1"]));
  });
  it("different queries and different pages give different keys", () => {
    const queries = ["protein bars", "protein bar", "protein-bars", "protein bars.", "protein bars&", "protein bars,"];
    const keys = new Set<string>();
    for (const q of queries) {
      const r = normalizeQuery(q);
      if (!r.ok) throw new Error(`unexpected rejection for ${q}`);
      for (const p of [1, 3, 5] as const) keys.add(searchKey("US", r.queryNormalized, p));
    }
    expect(keys.size).toBe(queries.length * 3);
    expect(queryKey("US", "protein bars")).not.toBe(queryKey("US", "protein bar"));
  });
});
