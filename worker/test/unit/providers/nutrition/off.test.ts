import { describe, expect, it } from "vitest";
import { createCallBudget } from "../../../../src/providers/nutrition/call-budget";
import { createOffProvider, offProductState, parseOffProduct } from "../../../../src/providers/nutrition/off";
import { fakeHttp, fixture, G_BAR, G_COLA, G_MILK, NOT_ABORTED, query, respond } from "./helpers";

const NOW = () => 1_700_000_000_000;
const mk = (responder: (url: string) => ReturnType<typeof respond>) => {
  const http = fakeHttp((r) => responder(r.url));
  return { http, p: createOffProvider({ http, userAgent: "ValueScopeTest/0", now: NOW }) };
};

describe("OFF adapter", () => {
  it("prefers *_100g and reads ALL nutrients from the 100g keys only (never the serving keys)", async () => {
    const { p } = mk(() => respond(200, fixture("off/product-100g.json")));
    const r = await p.lookup(query([G_COLA]), createCallBudget(3), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    const c = r.value[0];
    expect(c?.facts.basis).toEqual({ kind: "per_100g" });
    expect(c?.facts.amounts).toEqual({ proteinG: 10.5, caloriesKcal: 90, fatG: null, carbsG: 4, fiberG: null, sugarG: 3.5, sodiumMg: 50 });
    expect(c?.gtinMatch).toBe(true);
  });

  it("never mixes: no proteins_100g => per_serving keys only, carbs_100g is not borrowed", async () => {
    const { p } = mk(() => respond(200, fixture("off/product-mixed.json")));
    const r = await p.lookup(query([G_BAR]), createCallBudget(3), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    const f = r.value[0]?.facts;
    expect(f?.basis).toEqual({ kind: "per_serving", serving: { quantity: { value: 30, unit: "g" }, householdText: "30 g", piecesPerServing: null } });
    expect(f?.amounts.proteinG).toBe(6);
    expect(f?.amounts.fatG).toBe(2);
    expect(f?.amounts.carbsG).toBeNull();
    expect(f?.amounts.caloriesKcal).toBeNull();
  });

  it("search results: unknown product state => basisIssue unknown; liquid => per_100ml; junk, bad codes, empty records dropped, zero kept as 0", async () => {
    const { p } = mk(() => respond(200, fixture("off/search.json")));
    const r = await p.lookup(query([], "yogurt"), createCallBudget(3), NOT_ABORTED);
    if (!r.ok) throw new Error("expected ok");
    const by = (code: string) => r.value.find((c) => c.facts.sourceRef === code);
    expect(by("5449000000996")?.facts.basis).toEqual({ kind: "per_100ml" });
    expect(by("4006381333931")?.facts.basisIssue).toBe("unknown");
    expect(by("4006381333931")?.facts.basis).toBeNull();
    expect(by("5000112637922")?.facts.amounts.proteinG).toBe(140); // domain flags implausible_value
    expect(by("5000112637939")?.facts.amounts.proteinG).toBe(0);
    for (const gone of ["111", "5000112637946"]) expect(by(gone)).toBeUndefined();
    expect(r.value.every((c) => !c.gtinMatch)).toBe(true);
  });

  it("404 / status 0 on a barcode is no match, 429 keeps retryAfter, malformed is invalid_payload", async () => {
    const nf = await mk(() => respond(404, fixture("off/not-found.json"))).p.lookup(query([G_COLA]), createCallBudget(3), NOT_ABORTED);
    expect(nf).toEqual({ ok: true, value: [] });
    const s0 = await mk(() => respond(200, fixture("off/not-found.json"))).p.lookup(query([G_COLA]), createCallBudget(3), NOT_ABORTED);
    expect(s0).toEqual({ ok: true, value: [] });
    const rl = await mk(() => respond(429, "", 9000)).p.lookup(query([G_COLA]), createCallBudget(3), NOT_ABORTED);
    expect(rl.ok === false && rl.error).toMatchObject({ kind: "rate_limited", retryAfterMs: 9000, httpStatus: 429 });
    const bad = await mk(() => respond(200, "<html>")).p.lookup(query([G_COLA]), createCallBudget(3), NOT_ABORTED);
    expect(bad.ok === false && bad.error.kind).toBe("invalid_payload");
  });

  it("uses the injected User-Agent, trims the barcode, and stops after an exact GTIN hit", async () => {
    const { http, p } = mk(() => respond(200, fixture("off/product-100g.json")));
    await p.lookup(query([G_COLA], "yogurt"), createCallBudget(3), NOT_ABORTED);
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]?.headers?.["user-agent"]).toBe("ValueScopeTest/0");
    expect(http.requests[0]?.url).toContain("/api/v2/product/5449000000996.json");
    const milk = mk(() => respond(200, "{}"));
    await milk.p.lookup(query([G_MILK]), createCallBudget(3), NOT_ABORTED);
    expect(milk.http.requests[0]?.url).toContain("/product/0012345678905.json");
  });

  it("product state from unit and quantity text", () => {
    expect(offProductState("g", null)).toBe("solid");
    expect(offProductState("ml", "x")).toBe("liquid");
    expect(offProductState(null, "250 g (2 x 125 g)")).toBe("solid");
    expect(offProductState(null, "1.5 L")).toBe("liquid");
    expect(offProductState(null, "500 g / 500 ml")).toBe("unknown");
    expect(offProductState(null, "6 pack")).toBe("unknown");
  });

  it("strict validation: non-object, NaN-like and string garbage never produce a record", () => {
    expect(parseOffProduct(null)).toBeNull();
    expect(parseOffProduct({ code: "5449000000996", nutriments: null })).toBeNull();
    expect(parseOffProduct({ code: "5449000000996", quantity: "100 g", nutriments: { proteins_100g: "abc", fat_100g: Number.NaN } })).toBeNull();
    expect(parseOffProduct({ code: "5449000000996", quantity: "100 g", nutriments: { proteins_100g: -3, fat_100g: -4 } })).toBeNull(); // negative keys are not a basis; bare keys absent
    // M16: a positive non-protein *_100g key is a basis on its own; the negative protein is simply missing
    expect(parseOffProduct({ code: "5449000000996", quantity: "100 g", nutriments: { proteins_100g: -3, fat_100g: 4 } })?.facts).toMatchObject({ basis: { kind: "per_100g" }, amounts: { proteinG: null, fatG: 4 } });
  });
});
