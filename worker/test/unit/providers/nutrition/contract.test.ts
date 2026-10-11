import { describe } from "vitest";
import { createFakeNutritionProvider } from "../../../../src/providers/nutrition/fake";
import { createListingProvider } from "../../../../src/providers/nutrition/listing";
import { createOffProvider } from "../../../../src/providers/nutrition/off";
import { createUsdaProvider } from "../../../../src/providers/nutrition/usda";
import { fakeHttp, fixture, G_COLA, G_WHEY, query, respond, runNutritionProviderContract, SENTINEL_KEY } from "./helpers";
import type { Scenario } from "./helpers";

const NOW = () => 1_700_000_000_000;
const httpFor = (s: Scenario, ok: string) =>
  fakeHttp(() => {
    switch (s) {
      case "match": return respond(200, ok);
      case "no_match": return respond(200, JSON.stringify({ foods: [], products: [], status: 0 }));
      case "malformed": return respond(200, "{not json");
      case "rate_limited": return respond(429, "slow down", 1500);
      case "transient": return respond(503, "oops");
    }
  });
const NET: readonly Scenario[] = ["match", "no_match", "malformed", "rate_limited", "transient"];

describe("NutritionProvider contract", () => {
  runNutritionProviderContract({
    name: "usda", source: "usda_fdc", usesBudget: true, gtinMatchAllowed: true, scenarios: NET, query: query([G_WHEY], "whey", "acme"),
    make: (s) => createUsdaProvider({ http: httpFor(s, fixture("usda/branded-search.json")), getApiKey: () => SENTINEL_KEY, now: NOW }),
  });
  runNutritionProviderContract({
    name: "off", source: "open_food_facts", usesBudget: true, gtinMatchAllowed: true, scenarios: NET, query: query([G_COLA], "yogurt"),
    make: (s) => createOffProvider({ http: httpFor(s, fixture("off/product-100g.json")), userAgent: "ValueScopeTest/0", now: NOW }),
  });
  const panel = "Nutrition Facts, Amount per serving, Serving size 30 g, Calories 120, Protein 20 g, Total Fat 2 g, Servings per container 10";
  runNutritionProviderContract({
    name: "listing_embedded", source: "listing_embedded", usesBudget: false, gtinMatchAllowed: false, scenarios: ["match", "no_match", "malformed"],
    query: query([G_WHEY]),
    make: (s) =>
      createListingProvider({
        now: NOW,
        reader: { read: () => Promise.resolve(s === "match" ? { facts: null, panelText: panel } : s === "malformed" ? { facts: null, panelText: "Protein per 100g: 21.5g" } : null) },
      }),
  });
  runNutritionProviderContract({
    name: "fake", source: "usda_fdc", usesBudget: true, gtinMatchAllowed: true, scenarios: ["no_match", "rate_limited", "transient"], query: query([G_WHEY]),
    make: (s) => createFakeNutritionProvider({ script: [s === "rate_limited" ? { kind: "rate_limited", retryAfterMs: 1500 } : s === "transient" ? { kind: "transient" } : { kind: "no_match" }] }),
  });
});
