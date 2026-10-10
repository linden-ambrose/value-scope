import { describe, expect, it } from "vitest";
import { buildIdentity, canonicalJson, dedupeByIdentity, parseAsin, type IdentityInput } from "../../../src/domain/identity";
import { sha256Hex } from "../../../src/domain/sha256";

const base = { marketplace: "US", searchId: "s1", ordinal: 0 } as const;
const id = (o: Partial<IdentityInput>) => buildIdentity({ ...base, ...o });
const BLANKS = [undefined, null, "", "   ", "\t\n"];

describe("parseAsin (ports test_record_asin_variants, with documented change)", () => {
  it("valid: trim + uppercase", () => {
    expect(parseAsin(" b0abc12345 ")).toEqual({ status: "valid", asin: "B0ABC12345" });
    expect(parseAsin("B0ABC12345")).toEqual({ status: "valid", asin: "B0ABC12345" });
  });
  it.each(BLANKS)("blank %j is missing, never the shared key", (b) => expect(parseAsin(b)).toEqual({ status: "missing" }));
  it("non-text objects are missing", () => expect(parseAsin({})).toEqual({ status: "missing" }));
  it("INTENTIONAL DIFFERENCE vs Python: short/numeric values are malformed (python accepted B0001, 123)", () => {
    expect(parseAsin("B0001")).toEqual({ status: "malformed" });
    expect(parseAsin(123)).toEqual({ status: "malformed" });
    expect(parseAsin("B0ABC1234!")).toEqual({ status: "malformed" });
    expect(parseAsin("B0ABC123456")).toEqual({ status: "malformed" });
  });
});

describe("buildIdentity fallback order (ports test_item_key_*)", () => {
  it("asin field wins over url and content; case/whitespace variants share one key", () => {
    const a = id({ asinField: " b0abc12345 ", url: "https://www.amazon.com/x/pd/1", content: { a: 1 } });
    expect(a.identity).toMatchObject({ productId: "asin:US:B0ABC12345", kind: "asin", confidence: "high", asin: "B0ABC12345", asinSource: "record_field" });
    expect(id({ asinField: "B0ABC12345", ordinal: 9 }).identity.productId).toBe(a.identity.productId);
  });
  it("no field: asin from url path (url_path), high confidence", () =>
    expect(id({ url: "https://www.amazon.com/dp/B0ABC12345/ref=sr_1_5?qid=1" }).identity).toMatchObject({ productId: "asin:US:B0ABC12345", asinSource: "url_path", confidence: "high" }));
  it("malformed field falls through to url asin and is reported", () => {
    const r = id({ asinField: "123", url: "/dp/B0ABC12345" });
    expect(r.identity.productId).toBe("asin:US:B0ABC12345");
    expect(r.asinMalformed).toBe(true);
  });
  it.each(BLANKS)("blank asin %j falls through to url, raw, unidentified, never asin:", (b) => {
    const u = id({ asinField: b, url: "https://www.amazon.com/Acme/pd/1" }).identity;
    expect(u.kind).toBe("url");
    expect(u.productId.startsWith("url:US:")).toBe(true);
    expect(id({ asinField: b, url: "  https://www.amazon.com/Acme/pd/1 " }).identity.productId).toBe(u.productId);
    expect(id({ asinField: b, url: "https://www.amazon.com/Acme/pd/2" }).identity.productId).not.toBe(u.productId);
    const raw = id({ asinField: b, content: { a: 1 } }).identity;
    expect(raw).toMatchObject({ kind: "raw", confidence: "low" });
    expect(raw.productId.startsWith("raw:US:")).toBe(true);
    expect(id({ asinField: b, url: "   ", content: { a: 1 } }).identity.productId).toBe(raw.productId);
    expect(id({ asinField: b, content: { a: 2 } }).identity.productId).not.toBe(raw.productId);
    expect(raw.productId).not.toBe("asin:");
    expect(id({ asinField: b }).asinMalformed).toBe(false);
  });
  it("url key is stable regardless of other data; tracking variants collapse", () => {
    const k = (o: Partial<IdentityInput>) => id({ url: "https://www.amazon.com/Acme/pd/1", ...o }).identity.productId;
    expect(k({ content: { other: 1 } })).toBe(k({}));
    expect(id({ url: "https://www.amazon.com/Acme/pd/1?ref_=sr_1_2" }).identity.productId).toBe(k({}));
  });
  it("raw key ignores key order, differs on values; hash of canonical JSON", () => {
    expect(id({ content: { a: 1, b: 2 } }).identity.productId).toBe(id({ content: { b: 2, a: 1 } }).identity.productId);
    expect(id({ content: { a: 1, b: 2 } }).identity.productId).not.toBe(id({ content: { a: 1, b: 3 } }).identity.productId);
    expect(id({ content: { b: 2, a: [{ y: 1, x: 2 }] } }).identity.productId).toBe(`raw:US:${sha256Hex('{"a":[{"x":2,"y":1}],"b":2}')}`);
  });
  it("shared storefront url + content -> raw, never a shared url: key", () => {
    const r = id({ url: "https://www.amazon.com/stores/Acme/page/1", content: { title: "A" } }).identity;
    expect(r.kind).toBe("raw");
  });
  it("unidentified rows are position-unique and stable (ports position-unique test)", () => {
    for (const b of BLANKS) {
      const k1 = id({ asinField: b, searchId: "q", ordinal: 0 }).identity;
      expect(k1).toMatchObject({ kind: "unidentified", confidence: "low", productId: "unidentified:US:q:0", asin: null, asinSource: null });
      expect(id({ asinField: b, searchId: "q", ordinal: 1 }).identity.productId).not.toBe(k1.productId);
      expect(id({ asinField: b, searchId: "q2", ordinal: 0 }).identity.productId).not.toBe(k1.productId);
      expect(id({ asinField: b, searchId: "q", ordinal: 0 }).identity.productId).toBe(k1.productId);
    }
    expect(id({ content: {} }).identity.kind).toBe("unidentified");
    expect(id({ content: { a: null, b: "  ", c: [] } }).identity.kind).toBe("unidentified");
  });
  it("valid asin unchanged by position", () => expect(id({ asinField: " b0abc12345 ", searchId: "q", ordinal: 3 }).identity.productId).toBe("asin:US:B0ABC12345"));
  it("non-string url is ignored", () => expect(id({ url: 5 }).identity.kind).toBe("unidentified"));
  it("gtins normalised, deduped, invalid counted", () => {
    const r = id({ asinField: "B0ABC12345", gtins: ["012345678905", "0012345678905", "012345678906", null] });
    expect(r.identity.gtins).toEqual(["00012345678905"]);
    expect(r.rejectedGtins).toBe(2);
  });
});

describe("canonicalJson", () => {
  it("sorts keys, drops undefined", () => expect(canonicalJson({ b: undefined, a: { d: 1, c: "x" } })).toBe('{"a":{"c":"x","d":1}}'));
});

describe("dedupeByIdentity (ports iter_cache_items / load_query_items dedupe)", () => {
  const row = (name: string, o: Partial<IdentityInput>, ordinal: number) => ({ name, ...buildIdentity({ ...base, ordinal, ...o }) });
  it("valid ASIN case/whitespace variants collapse, first wins, reported", () => {
    const rows = [row("a", { asinField: "B0ABC12345" }, 0), row("b", { asinField: " b0abc12345 " }, 1), row("c", { asinField: "B0ABC12346" }, 2)];
    const r = dedupeByIdentity(rows);
    expect(r.kept.map((x) => x.name)).toEqual(["a", "c"]);
    expect(r.duplicates).toEqual([{ productId: "asin:US:B0ABC12345", keptIndex: 0, droppedIndex: 1 }]);
    expect(r.counts).toEqual({ input: 3, kept: 2, duplicates: 1 });
  });
  it("distinct blank-ASIN products with different urls/data stay distinct", () => {
    const rows = [
      row("u1", { asinField: "", url: "https://www.amazon.com/A/pd/1" }, 0),
      row("u2", { asinField: "  ", url: "https://www.amazon.com/A/pd/2" }, 1),
      row("r1", { asinField: null, content: { t: 1 } }, 2),
      row("r2", { asinField: null, content: { t: 2 } }, 3),
    ];
    expect(dedupeByIdentity(rows).counts).toEqual({ input: 4, kept: 4, duplicates: 0 });
  });
  it("unidentified rows at different positions are not merged", () => {
    const rows = [row("x", {}, 0), row("y", {}, 1), row("z", {}, 2)];
    expect(dedupeByIdentity(rows).kept).toHaveLength(3);
  });
  it("empty input", () => expect(dedupeByIdentity([]).counts).toEqual({ input: 0, kept: 0, duplicates: 0 }));
});

describe("ASIN width and normalisation", () => {
  it("9 and 11 alphanumerics are rejected as malformed; exactly 10 accepted", () => {
    for (const v of ["B0ABC1234", "B0ABC123456"]) {
      expect(parseAsin(v)).toEqual({ status: "malformed" });
      const r = id({ asinField: v });
      expect(r.asinMalformed, v).toBe(true);
      expect(r.identity.kind).toBe("unidentified");
    }
    expect(parseAsin("B0ABC12345")).toEqual({ status: "valid", asin: "B0ABC12345" });
    expect(id({ asinField: "B0ABC12345" }).asinMalformed).toBe(false);
  });
  it("lowercase and whitespace-padded 10 accepted after normalisation", () => {
    expect(parseAsin("  b0abc12345\t")).toEqual({ status: "valid", asin: "B0ABC12345" });
    expect(parseAsin("b0abc12345")).toEqual({ status: "valid", asin: "B0ABC12345" });
  });
});
