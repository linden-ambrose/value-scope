// Search provider adapters (M4 P2). Importing this module wires nothing live: the Bright Data factory requires an injected HttpClient.
export { createBrightDataProvider, EMPTY_PAGES_SIGNAL_SUPPORTED, mapProviderStatus, encodeRunRef, decodeRunRef } from "./brightdata";
export type { BrightDataOptions } from "./brightdata";
export { createFakeSearchProvider, fakeBody, FAKE_REQUEST_DAY_BUDGET } from "./fake";
export type { FakeSearchScript, FakeCallLog, FakeSearchProvider } from "./fake";
export { normalizeRecord, normalizePrice, parseEmbeddedNutrition, parseNutrientValue, sanitizeJson, LIMITS } from "./normalize";
export type { NormalizeContext, NormalizeOutcome } from "./normalize";
