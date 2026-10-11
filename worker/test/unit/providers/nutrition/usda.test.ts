import { describe, expect, it } from "vitest";
import type { NutritionCandidate } from "../../../../src/internal/providers";
import { assertNoDemoKey } from "../../../../src/providers/config";
import { createCallBudget } from "../../../../src/providers/nutrition/call-budget";
import { createUsdaProvider, dedupeUsdaFoods, parseUsdaFoods } from "../../../../src/providers/nutrition/usda";
import { fakeHttp, fixture, G_BAR, G_MILK, G_WHEY, NOT_ABORTED, query, respond, SENTINEL_KEY } from "./helpers";

const NOW = () => 1_700_000_000_000;
const search = fixture("usda/branded-search.json");
const mk = (body: string, key: string | null = SENTINEL_KEY, status = 200) => {
  const http = fakeHttp(() => respond(status, body));
  return { http, p: createUsdaProvider({ http, getApiKey: () => key, now: NOW }) };
};
const byRef = (cs: readonly NutritionCandidate[], ref: string): NutritionCandidate => {
  const c = cs.find((x) => x.facts.sourceRef === ref);
  if (c === undefined) throw new Error(`missing ${ref}`);
  return c;
};

describe("USDA adapter", () => {
  it("derives the basis only from servingSizeUnit (GRM/g, MLT/ml, oz => unknown)", async () => {
    const { p } = mk(search);
    const r = await p.lookup(query([G_WHEY, G_MILK, G_BAR], null), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    expect(byRef(r.value, "1002").facts.basis).toEqual({ kind: "per_100g" });
    expect(byRef(r.value, "1003").facts.basis).toEqual({ kind: "per_100ml" });
    const oz = byRef(r.value, "1004").facts;
    expect(oz.basis).toBeNull();
    expect(oz.basisIssue).toBe("unknown");
    expect(oz.amounts.proteinG).toBe(10); // stored, never guessed into a basis
  });

  it("duplicate branded GTIN keeps the newest publishedDate (1002 over 1001)", async () => {
    const { p } = mk(search);
    const r = await p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    const refs = r.value.map((c) => c.facts.sourceRef);
    expect(refs).toContain("1002");
    expect(refs).not.toContain("1001");
    expect(byRef(r.value, "1002").facts.amounts.proteinG).toBe(78);
    expect(byRef(r.value, "1002").gtinMatch).toBe(true);
  });

  it("dedupe compares like with like: published vs published, then modified, then fdcId; invalid/undated loses", () => {
    const tpl = (parseUsdaFoods(search) ?? [])[0];
    if (tpl === undefined) throw new Error("fixture");
    const f = (fdcId: number, published: string | null, modified: string | null) => ({ ...tpl, fdcId, published, modified });
    const win = (...fs: ReturnType<typeof f>[]) => dedupeUsdaFoods(fs.map((x) => ({ ...x, facts: { ...tpl.facts, gtin: tpl.facts.gtin } })))[0]?.fdcId;
    expect(win(f(1, "2021-01-01", null), f(2, "2020-01-01", "2030-01-01"))).toBe(1); // modified is never compared to a published date
    expect(win(f(1, null, "2030-01-01"), f(2, "2019-01-01", null))).toBe(2); // validly published beats undated
    expect(win(f(1, null, "2020-01-01"), f(2, null, "2021-01-01"))).toBe(2); // both undated: modifiedDate
    expect(win(f(5, null, null), f(9, null, null))).toBe(9); // highest fdcId
    expect(win(f(9, "2020-01-01", null), f(5, "2020-01-01", null))).toBe(9);
    const bad = parseUsdaFoods(JSON.stringify({ foods: [{ fdcId: 3, servingSizeUnit: "g", publishedDate: "06/01/2024", modifiedDate: "2020-01-01", foodNutrients: [{ nutrientId: 1003, unitName: "G", value: 5 }] }] }));
    expect(bad?.[0]).toMatchObject({ published: null, modified: "2020-01-01" });
  });

  it("title fallback error after a valid empty GTIN result is reported as the error (conservative, not no_match)", async () => {
    const http = fakeHttp((_r, n) => (n === 1 ? respond(200, fixture("usda/search-empty.json")) : respond(503, "")));
    const p = createUsdaProvider({ http, getApiKey: () => SENTINEL_KEY, now: NOW });
    const r = await p.lookup(query([G_WHEY], "whey"), createCallBudget(5), NOT_ABORTED);
    expect(http.requests).toHaveLength(2);
    expect(r.ok === false && r.error.kind).toBe("transient");
  });

  it("gtinMatch only from exact normalised GTIN-14 equality", async () => {
    const { p } = mk(search);
    const r = await p.lookup(query([G_MILK], "milk"), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    expect(byRef(r.value, "1003").gtinMatch).toBe(true);
    expect(byRef(r.value, "1004").gtinMatch).toBe(false);
    expect(byRef(r.value, "1006").gtinMatch).toBe(false);
  });

  it("converts units within kind and keeps first Energy entry; kJ energy is missing", async () => {
    const { p } = mk(search);
    const r = await p.lookup(query([G_MILK], "x"), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    expect(byRef(r.value, "1003").facts.amounts.sodiumMg).toBeCloseTo(44, 6); // 0.044 g
    expect(byRef(r.value, "1002").facts.amounts.caloriesKcal).toBe(370);
    expect(byRef(r.value, "1008").facts.amounts.caloriesKcal).toBeNull();
    expect(byRef(r.value, "1008").facts.amounts.proteinG).toBe(20);
  });

  it("zero macros stay 0, negative macros are missing; absurd magnitude and bad shapes drop the candidate; protein > 100 passes through for the domain", async () => {
    const { p } = mk(search);
    const r = await p.lookup(query([G_MILK], "x"), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    const zero = byRef(r.value, "1005").facts.amounts;
    expect(zero.proteinG).toBe(0); // verified zero stays distinct from missing (domain: protein_zero)
    expect(zero.fatG).toBeNull(); // negative => missing
    expect(zero.carbsG).toBe(2);
    expect(byRef(r.value, "1006").facts.amounts.proteinG).toBe(150);
    const refs = r.value.map((c) => c.facts.sourceRef);
    for (const gone of ["1007", "1009", "abc"]) expect(refs).not.toContain(gone); // 5000 g; string value; bad id
  });

  it("sends the key only as a header, POST Branded pageSize 20, key never in url/body", async () => {
    const { http, p } = mk(search);
    await p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    const req = http.requests[0];
    expect(req?.method).toBe("POST");
    expect(JSON.parse(req?.body ?? "{}")).toMatchObject({ dataType: ["Branded"], pageSize: 20 });
    expect(req?.url).not.toContain(SENTINEL_KEY);
    expect(req?.body).not.toContain(SENTINEL_KEY);
    expect(req?.headers?.["x-api-key"]).toBe(SENTINEL_KEY);
  });

  it("refuses the demo key (via config assertNoDemoKey), empty and missing keys before any request", async () => {
    const demo = ["DEMO", "KEY"].join("_");
    expect(() => assertNoDemoKey(demo)).toThrow();
    for (const k of [demo, demo.toLowerCase(), "  ", "", null]) {
      const { http, p } = mk(search, k);
      const r = await p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
      expect(r.ok).toBe(false);
      expect(http.requests).toHaveLength(0);
    }
  });

  it("stops after an exact GTIN hit (1 call) and falls back to a title search otherwise (2 calls)", async () => {
    const a = mk(search);
    await a.p.lookup(query([G_WHEY], "whey"), createCallBudget(5), NOT_ABORTED);
    expect(a.http.requests).toHaveLength(1);
    const b = mk(fixture("usda/search-empty.json"));
    const r = await b.p.lookup(query([G_WHEY], "whey", "acme"), createCallBudget(5), NOT_ABORTED);
    expect(b.http.requests).toHaveLength(2);
    expect(r).toEqual({ ok: true, value: [] });
  });

  it("invalid shapes and statuses map to ProviderError kinds", async () => {
    const shape = await mk(fixture("usda/search-invalid-shape.json")).p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    expect(shape.ok === false && shape.error.kind).toBe("invalid_payload");
    const auth = await mk("{}", SENTINEL_KEY, 403).p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    expect(auth.ok === false && auth.error.kind).toBe("permanent");
    const nan = await mk('{"foods":[{"fdcId":1,"servingSizeUnit":"g","foodNutrients":[{"nutrientId":1003,"unitName":"G","value":null}]}]}').p.lookup(
      query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    expect(nan).toEqual({ ok: true, value: [] });
  });

  it("huge lists are capped", async () => {
    const foods = Array.from({ length: 5000 }, (_, i) => ({
      fdcId: i + 1, servingSizeUnit: "g", description: "x", foodNutrients: [{ nutrientId: 1003, unitName: "G", value: 5 }],
    }));
    const r = await mk(JSON.stringify({ foods })).p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    expect(r.value.length).toBeLessThanOrEqual(50);
  });
});

import { computeTotalProtein } from "../../../../src/domain/nutrition";
describe("zero protein reaches the domain as protein_zero", () => {
  it("0 stays 0 (not missing) and -0 normalises to 0", async () => {
    const body = JSON.stringify({ foods: [{ fdcId: 7, servingSizeUnit: "g", description: "x", foodNutrients: [{ nutrientId: 1003, unitName: "G", value: -0 }, { nutrientId: 1004, unitName: "G", value: 1 }] }] });
    const r = await mk(body).p.lookup(query([G_WHEY]), createCallBudget(5), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    const f = r.value[0]?.facts;
    expect(Object.is(f?.amounts.proteinG, 0)).toBe(true);
    const t = computeTotalProtein({
      basis: f?.basis ?? null, basisIssue: f?.basisIssue ?? null, proteinG: f?.amounts.proteinG ?? null,
      packCount: { ok: true, value: 1, state: "verified", reason: null } as never,
      net: { ok: true, value: { total: { value: 100, unit: "g" }, unit: { value: 100, unit: "g" } }, state: "verified", notes: [] } as never,
      servingsPerPackage: null, pieceCount: null,
    });
    expect(t.status === "unrankable" && t.reasons).toContain("protein_zero");
  });
});
