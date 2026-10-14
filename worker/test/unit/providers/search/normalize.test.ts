import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { EpochMs } from "@valuescope/contracts";
import { normalizePrice, normalizeRecord, parseNutrientValue, sanitizeJson, LIMITS } from "../../../../src/providers/search";
import type { NormalizeContext } from "../../../../src/providers/search";
import { parseEmbeddedNutrition } from "../../../../src/providers/search";
import type { ProductId } from "@valuescope/contracts";
import { netOf, packCountOf } from "../../../../src/domain/ranking";

const T = 1_700_000_000_000 as EpochMs;
const ctx = (pages: number, ordinal = 0): NormalizeContext => ({
  marketplace: "US", ordinal, pagesRequested: pages, observedAt: T, identitySalt: "salt", embeddedNutritionTtlMs: 1000,
});
const fx = <T>(n: string): T => JSON.parse(readFileSync(`test/fixtures/providers/brightdata/${n}`, "utf8")) as T;

describe("page hints (spoofing)", () => {
  const f = fx<{ pagesRequested: number; cases: { name: string; body: unknown; page: number | null; evidence: string }[] }>("page-hints.json");
  for (const c of f.cases) {
    it(c.name, () => {
      const o = normalizeRecord(c.body, ctx(f.pagesRequested));
      expect(o.kind).toBe("record");
      if (o.kind === "record") expect([o.record.pageHint.page, o.record.pageHint.evidence]).toEqual([c.page, c.evidence]);
    });
  }
  it("single page request ignores the provider field entirely", () => {
    const o = normalizeRecord({ asin: "B0AAAAAAA1", page_number: 99 }, ctx(1));
    expect(o.kind === "record" && [o.record.pageHint.page, o.record.pageHint.evidence]).toEqual([1, "single_page_request"]);
  });
});

describe("price normalisation", () => {
  const f = fx<{ cases: { name: string; raw: unknown; currency: unknown; state: string; amountMinor?: number }[] }>("prices.json");
  for (const c of f.cases) {
    it(c.name, () => {
      const p = normalizePrice(c.raw, c.currency, T);
      expect(p.state).toBe(c.state);
      if (p.state === "verified" || p.state === "unverified") {
        expect(p.value.amountMinor).toBe(c.amountMinor);
        expect(p.value.currency).toBe("USD");
        expect(p.provenance).toMatchObject({ source: "amazon_listing", observedAt: T });
        if (p.state === "unverified") expect(p.why).toBe("assumed_default");
      }
    });
  }
  it("never yields a zero or negative amount", () => {
    for (const raw of [0, "0", "0.00", -0.01, "-1", "$0.00", Number.NaN, Infinity]) {
      expect(normalizePrice(raw, "USD", T).state).toBe("missing");
    }
  });
});

describe("embedded nutrition", () => {
  type Exp = { basisKind: string | null; basisIssue: string | null; proteinG?: number | null; caloriesKcal?: number | null; fatG?: number | null; carbsG?: number | null; sodiumMg?: number | null; servingsPerPackage?: number } | null;
  const f = fx<{ cases: { name: string; body: unknown; expect: Exp }[] }>("embedded-nutrition.json");
  for (const c of f.cases) {
    it(c.name, () => {
      const n = parseEmbeddedNutrition(c.body, { productId: "asin:US:B0AAAAAAA1" as ProductId, title: "t", brand: null, fetchedAt: T, ttlMs: 10 });
      if (c.expect === null) { expect(n).toBeNull(); return; }
      expect(n).not.toBeNull();
      if (n === null) return;
      expect(n.source).toBe("listing_embedded");
      expect(n.basis?.kind ?? null).toBe(c.expect.basisKind);
      expect(n.basisIssue).toBe(c.expect.basisIssue);
      if (n.basisIssue !== null) expect(n.basis).toBeNull();
      const { basisKind: _b, basisIssue: _i, servingsPerPackage, ...amounts } = c.expect;
      for (const [k, v] of Object.entries(amounts)) expect((n.amounts as unknown as Record<string, number | null>)[k]).toBe(v);
      if (servingsPerPackage !== undefined) expect(n.servingsPerPackage).toBe(servingsPerPackage);
      expect(n.expiresAt).toBe(T + 10);
      expect(n.nutritionId).toBe("listing_embedded:asin:US:B0AAAAAAA1");
    });
  }
  it("serving size text yields household text and a mass quantity", () => {
    const n = parseEmbeddedNutrition(f.cases[0]?.body, { productId: "p" as ProductId, title: null, brand: null, fetchedAt: T, ttlMs: 1 });
    expect(n?.basis).toEqual({ kind: "per_serving", serving: { quantity: { value: 60, unit: "g" }, householdText: "1 bar (60 g)", piecesPerServing: null } });
  });
  it("value parser: one numeric token only", () => {
    expect(parseNutrientValue("20 g (30% DV)", "proteinG")).toBe(20);
    expect(parseNutrientValue("1,200 mg", "sodiumMg")).toBe(1200);
    expect(parseNutrientValue("per 100g: 21.5g", "proteinG")).toBeNull();
    expect(parseNutrientValue("5 to 10 g", "proteinG")).toBeNull();
    expect(parseNutrientValue("<1 g", "proteinG")).toBeNull();
    expect(parseNutrientValue("20 oz", "proteinG")).toBeNull();
    expect(parseNutrientValue(-3, "proteinG")).toBeNull();
    expect(parseNutrientValue("200 g", "caloriesKcal")).toBeNull();
  });
});

describe("record normalisation", () => {
  it("non-object entries are dropped; arrays and strings too", () => {
    for (const v of [null, undefined, 5, "x", true, [], [{ asin: "B0AAAAAAA1" }]]) {
      expect(normalizeRecord(v, ctx(1))).toEqual({ kind: "dropped", reason: "not_object" });
    }
  });
  it("blank ASIN never shares a key: distinct unidentified/raw identities by position", () => {
    const a = normalizeRecord({ asin: "   " }, ctx(1, 0));
    const b = normalizeRecord({ asin: "   " }, ctx(1, 1));
    expect(a.kind === "record" && b.kind === "record" && a.record.identity.productId !== b.record.identity.productId).toBe(true);
    if (a.kind === "record") expect(a.record.identity.kind).toBe("unidentified");
  });
  it("same asin yields the same product id (dedupe happens at ingest)", () => {
    const a = normalizeRecord({ asin: " b0aaaaaaa1 " }, ctx(1, 0));
    const b = normalizeRecord({ asin: "B0AAAAAAA1", name: "other" }, ctx(1, 7));
    expect(a.kind === "record" && b.kind === "record" && a.record.identity.productId === b.record.identity.productId).toBe(true);
  });
  it("aliases: title/image/price fallbacks; non-https image rejected", () => {
    const o = normalizeRecord({ asin: "B0AAAAAAA1", title: "T", image_url: "http://x/y.jpg", price: "9.99", list_price: 12 }, ctx(1));
    if (o.kind !== "record") throw new Error("record");
    expect(o.record.title).toBe("T");
    expect(o.record.imageUrl).toBeNull();
    expect(o.record.offer.price).toMatchObject({ value: { amountMinor: 999 } });
    expect(o.record.offer.listPrice).toMatchObject({ value: { amountMinor: 1200 } });
    expect(o.record.packaging.packCount.state).toBe("missing");
    expect(o.record.packaging.cues).toEqual([]);
  });
  it("__proto__ keys are inert data", () => {
    const body = JSON.parse('{"asin":"B0AAAAAAA1","__proto__":{"polluted":true},"page_number":1}') as unknown;
    const o = normalizeRecord(body, ctx(3));
    expect(o.kind).toBe("record");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
  it("sanitizeJson enforces depth, key, array and string caps", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 50; i++) deep = [deep];
    const s = sanitizeJson({ deep, s: "x".repeat(LIMITS.maxString + 5), a: new Array(500).fill(1), big: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i])) }) as Record<string, unknown>;
    expect((s["s"] as string).length).toBe(LIMITS.maxString);
    expect((s["a"] as unknown[]).length).toBe(LIMITS.maxArray);
    expect(Object.keys(s["big"] as object).length).toBe(LIMITS.maxKeys);
    let d = s["deep"];
    let levels = 0;
    while (Array.isArray(d)) { d = d[0]; levels++; }
    expect(levels).toBeLessThanOrEqual(LIMITS.maxDepth);
  });
});

describe("price edge cases", () => {
  it("European format and huge numbers are missing, never guessed", () => {
    const eu = normalizePrice("1.299,99", "USD", T); // unambiguous: the domain parser reads it as 1299.99, never as 1.30 or 129.999
    expect(eu.state === "verified" && eu.value.amountMinor).toBe(129999);
    for (const raw of ["99999999999999999999", 1e21, "9".repeat(400), "1e5"]) {
      expect(normalizePrice(raw, "USD", T).state, String(raw).slice(0, 12)).toBe("missing");
    }
  });
});

describe("titles never supply package quantities (M19 decision)", () => {
  // Title-derived package sizes failed open in three QA rounds (per-piece sizes, nutrient doses, fractions, multipacks),
  // so the normaliser derives NO packaging from titles: every listing gets MISSING_PACKAGING until a structured package
  // field is evidenced. Package-dependent metrics are then unrankable (never a synthesized quantity).
  const pk = (title: string) => {
    const o = normalizeRecord({ asin: "B0AAAAAAA1", title }, ctx(1));
    if (o.kind !== "record") throw new Error("not a record");
    const p = o.record.packaging;
    const count = packCountOf(p);
    return { o, p, net: netOf(p, count) };
  };
  const TITLES = [
    // QA rounds 1-3 failure examples
    "Protein Bars, 12 Count, 1.76 oz", "Quest Protein Bar, 21g Protein, 12 Count", "Pack of 12, 20g Protein", "Chips 1 oz bags x40",
    "Vegan Protein Powder - 21g Plant Based Protein", "Protein Bar, 20gm Protein, Pack of 12", "Creatine Monohydrate 5000mg",
    "Granola Bars, 1.49 oz, 12 Bars", "Chocolate, 0.5 oz, 24 Pieces", "Snack Variety Pack, 1 oz",
    "Beef Jerky 1/2 lb", "Organic Whole Milk, 1/2 Gallon", "Melatonin 10mg", "Whey Isolate 25g", "Spring Water 16.9 fl oz, Bottle of 24",
    "Sparkling Water 12 fl oz (24)", "Peanut Butter Powder 2 tbsp", "Lemonade Drink Mix, Makes 8 Quarts",
    // formerly accepted simple sizes: also no packaging now
    "Whey Protein Powder, 2 lb", "Mineral Water 500 ml", "Pumpkin Seeds 16 oz",
  ];
  it.each(TITLES)("no packaging cue and no net quantity: %s", (t) => {
    const { p, net } = pk(t);
    expect(p.cues).toEqual([]);
    for (const f of [p.packCount, p.unitNetQuantity, p.totalNetQuantity, p.servingsPerPackage, p.pieceCount]) expect(f.state).toBe("missing");
    expect(net.ok).toBe(false);
  });
  it("title nutrient claims never populate nutrition measurements", () => {
    for (const t of ["Quest Protein Bar, 21g Protein, 12 Count", "Electrolyte Drink, 300mg Potassium, 16.9 fl oz", "Melatonin 10mg"]) {
      const { o } = pk(t);
      expect(o.kind === "record" && o.record.embeddedNutrition, t).toBeNull();
    }
  });
});
