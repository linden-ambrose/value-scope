// Nutrition provider adapters (M4 P3). Wiring (HttpClient, secrets, DB reader, RateCounter) happens at the Worker composition root (M5).
export { createUsdaProvider, dedupeUsdaFoods, parseUsdaFood, parseUsdaFoods, USDA_SEARCH_URL } from "./usda";
export type { UsdaFood, UsdaProviderOptions } from "./usda";
export { createOffProvider, offProductState, parseOffProduct, parseOffProductResponse, parseOffSearchResponse, OFF_BASE_URL } from "./off";
export type { OffProviderOptions, OffRecord } from "./off";
export { createListingProvider, extractListingPanel } from "./listing";
export type { ExtractedPanel, ListingNutritionReader, ListingNutritionRow, ListingProviderOptions } from "./listing";
export { createFakeNutritionProvider } from "./fake";
export type { FakeNutritionOptions, FakeNutritionProvider, FakeNutritionStep } from "./fake";
export { createCallBudget, createRateCounterBudget } from "./call-budget";
export type { RateCounter, RateCounterBudgetOptions, RateCounterParams } from "./call-budget";
