import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Gtin14, ProductId } from "@valuescope/contracts";
import type { NutritionProvider, NutritionQuery, ProviderSignal } from "../../../../src/internal/providers";
import type { HttpClient, HttpRequest, HttpResponse } from "../../../../src/providers/http-types";
import { createCallBudget } from "../../../../src/providers/nutrition/call-budget";

export const SENTINEL_KEY = "sk_test_SENTINEL_0123456789abcdef";
export const G_WHEY = "00036000291452" as Gtin14; // valid GTIN-14 (UPC 036000291452)
export const G_MILK = "00012345678905" as Gtin14;
export const G_COLA = "05449000000996" as Gtin14;
export const G_BAR = "04006381333931" as Gtin14;

export const fixture = (path: string): string => readFileSync(`test/fixtures/providers/${path}`, "utf8");
export const NOT_ABORTED: ProviderSignal = { aborted: false } as ProviderSignal;
export const ABORTED: ProviderSignal = { aborted: true } as ProviderSignal;

export const query = (gtins: readonly Gtin14[], title: string | null = null, brand: string | null = null): NutritionQuery => ({
  productId: "prod_1" as ProductId, title, brand, gtins,
});

export type Responder = (req: HttpRequest, n: number) => HttpResponse | "transport_error";
export interface FakeHttp extends HttpClient { readonly requests: HttpRequest[] }
/** Fixture HttpClient: records requests, never touches the network. */
export function fakeHttp(responder: Responder): FakeHttp {
  const requests: HttpRequest[] = [];
  return {
    requests,
    request(req) {
      requests.push(req);
      expect(req.url.startsWith("https://")).toBe(true);
      const r = responder(req, requests.length);
      if (r === "transport_error") return Promise.resolve({ ok: false, error: { kind: "transient", code: "transport_error", retryAfterMs: null, httpStatus: null } });
      return Promise.resolve({ ok: true, value: r });
    },
  };
}
export const respond = (status: number, body: string, retryAfterMs: number | null = null): HttpResponse => ({ status, body, retryAfterMs });

export type Scenario = "match" | "no_match" | "malformed" | "rate_limited" | "transient";
export interface ContractHarness {
  readonly name: string;
  readonly make: (s: Scenario) => NutritionProvider;
  readonly query: NutritionQuery;
  readonly scenarios: readonly Scenario[];
  readonly usesBudget: boolean;
  readonly gtinMatchAllowed: boolean;
  readonly source: string;
}

const MAIN = ["proteinG", "caloriesKcal", "fatG", "carbsG", "fiberG", "sugarG", "sodiumMg"] as const;

/** Behaviour every NutritionProvider must have. */
export function runNutritionProviderContract(h: ContractHarness): void {
  const has = (s: Scenario): boolean => h.scenarios.includes(s);
  const run = (s: Scenario, budget = createCallBudget(5), signal: ProviderSignal = NOT_ABORTED) => h.make(s).lookup(h.query, budget, signal);

  it(`${h.name}: declares its source`, () => {
    expect(h.make("match").source).toBe(h.source);
  });

  if (has("match"))
    it(`${h.name}: candidates are well formed (explicit basis, missing is null, gtinMatch only on exact GTIN)`, async () => {
      const r = await run("match");
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.length).toBeGreaterThan(0);
      for (const c of r.value) {
        const f = c.facts;
        expect(f.source).toBe(h.source);
        expect(f.nutritionId.startsWith(`${h.source}:`)).toBe(true);
        expect((f.basis === null) !== (f.basisIssue === null)).toBe(true); // basis explicit on every record
        for (const k of MAIN) {
          const v = f.amounts[k];
          expect(v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0)).toBe(true);
        }
        expect(Number.isFinite(f.fetchedAt) && f.expiresAt > f.fetchedAt).toBe(true);
        if (c.gtinMatch) {
          expect(h.gtinMatchAllowed).toBe(true);
          expect(f.gtin !== null && h.query.gtins.includes(f.gtin)).toBe(true);
        }
        if (f.source === "listing_embedded") {
          expect(c.gtinMatch).toBe(false);
          expect(f.gtin).toBeNull();
        }
      }
    });

  if (has("no_match"))
    it(`${h.name}: no match is an ok empty list`, async () => {
      const r = await run("no_match");
      expect(r).toEqual({ ok: true, value: [] });
    });

  if (has("malformed"))
    it(`${h.name}: malformed upstream data never yields a candidate`, async () => {
      const r = await run("malformed");
      if (r.ok) expect(r.value).toEqual([]);
      else expect(r.error.kind).toBe("invalid_payload");
    });

  if (has("rate_limited"))
    it(`${h.name}: 429 maps to rate_limited with retryAfterMs`, async () => {
      const r = await run("rate_limited");
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.kind).toBe("rate_limited");
        expect(r.error.retryAfterMs).toBe(1500);
      }
    });

  if (has("transient"))
    it(`${h.name}: 5xx maps to transient`, async () => {
      const r = await run("transient");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("transient");
    });

  if (h.usesBudget)
    it(`${h.name}: an exhausted call budget makes no request and is rate_limited`, async () => {
      const r = await run("match", createCallBudget(0));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("rate_limited");
    });
  else
    it(`${h.name}: does not consume the call budget`, async () => {
      const spent: number[] = [];
      const budget = { maxCalls: 9, reserve: (n: number) => { spent.push(n); return Promise.resolve(true); } };
      await h.make("match").lookup(h.query, budget, NOT_ABORTED);
      expect(spent).toEqual([]);
    });

  it(`${h.name}: an aborted signal yields a transient error, not a throw`, async () => {
    const r = await run("match", createCallBudget(5), ABORTED);
    expect(r.ok).toBe(false);
  });

  it(`${h.name}: errors never carry the secret sentinel`, async () => {
    for (const s of h.scenarios) {
      const r = await run(s);
      if (!r.ok) expect(JSON.stringify(r.error)).not.toContain(SENTINEL_KEY);
    }
  });
}
