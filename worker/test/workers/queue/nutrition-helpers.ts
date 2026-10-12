// Shared fixtures for the nutrition consumer / fan-out tests. No network: providers are the real USDA/OFF adapters over a
// fake HttpClient (or scripted fakes); D1 is the local test database.
import type { CurrencyCode, EpochMs, Gtin14, ProductId, SearchId } from "@valuescope/contracts";
import type { Alert, NutritionConsumerDeps } from "../../../src/app/types";
import type { DeliveryInfo } from "../../../src/app/types";
import { DEFAULT_FRESHNESS_POLICY, effectiveSearchWindow, toPublicResult } from "../../../src/domain/freshness";
import { readMaterialisedResult } from "../../../src/db/nutrition";
import type { MaterialiseContext } from "../../../src/db/nutrition";
import type { NutritionProvider, ProviderResult, ProviderSignal } from "../../../src/internal/providers";
import type { HttpClient, HttpRequest, HttpResponse } from "../../../src/providers/http-types";
import { createOffProvider } from "../../../src/providers/nutrition/off";
import { createUsdaProvider } from "../../../src/providers/nutrition/usda";
import { db, insert, NOW } from "../db/schema-helpers";

export { db, NOW };

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const CTX: MaterialiseContext = { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "rv-queue" };
export const SIGNAL = { aborted: false } as ProviderSignal;

export interface TestClock { t: number; now(): EpochMs }
export const makeClock = (t = NOW): TestClock => ({ t, now() { return this.t as EpochMs; } });

let seq = 0;
const ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789";
function tail(n: number, width: number): string {
  let x = n * 7919 + 13;
  let s = "";
  for (let i = 0; i < width; i++) {
    s += ALNUM[x % ALNUM.length];
    x = Math.floor(x / ALNUM.length) + i * 31 + 17;
  }
  return s;
}
export const newSearchId = (): SearchId => `srch_${tail(++seq + 1000, 4)}${String(seq).padStart(16, "0")}` as SearchId;
export const newAsin = (): ProductId => `asin:US:BN${tail(++seq, 8)}` as ProductId;

const PROV = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null };
export const PACKAGING = JSON.stringify({
  packCount: { state: "verified", value: 1, provenance: PROV },
  unitNetQuantity: { state: "verified", value: { value: 500, unit: "g" }, provenance: PROV },
  totalNetQuantity: { state: "missing", reason: null },
  servingsPerPackage: { state: "missing", reason: null },
  pieceCount: { state: "missing", reason: null },
  cues: [],
});

export async function product(over: { gtin?: string | null; title?: string; brand?: string | null } = {}): Promise<ProductId> {
  const id = newAsin();
  await insert("products", {
    product_id: id, marketplace: "US", identity_kind: "asin", identity_confidence: "high", asin: id.split(":")[2] ?? "B0ABC12345",
    asin_source: "record_field", title: over.title ?? "Whey Protein 500g", brand: over.brand === undefined ? "Acme" : over.brand,
    first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW, latest_price_minor: 1000, latest_currency: "USD",
    latest_availability: "in_stock", latest_price_state: "verified", latest_observed_at: NOW, packaging_json: PACKAGING,
    gtin: over.gtin === undefined ? null : over.gtin,
  });
  return id;
}

export async function search(
  members: readonly ProductId[], over: Record<string, string | number | null> = {},
): Promise<SearchId> {
  const id = newSearchId();
  await insert("searches", {
    search_id: id, search_key: `US|q|${id}`, marketplace: "US", query_normalized: "whey", query_display: "whey",
    pages_requested: 1, status: "enriching", listing_stage: "done", nutrition_stage: "running", requested_at: NOW, updated_at: NOW,
    page_coverage: "full", as_of: NOW, products_total: members.length, nutrition_deadline_at: NOW + 30 * 60_000, ...over,
  });
  for (let i = 0; i < members.length; i++) {
    await insert("search_products", {
      search_id: id, position: i + 1, product_id: members[i]!, page: 1, position_on_page: i + 1,
      attribution: "single_page_request", snapshot_id: "snap",
    });
  }
  return id;
}

export function lookupMessage(searchId: string | null, productIds: readonly string[], round = 1, batch = 0): unknown {
  return {
    v: 1, type: "nutrition.lookup", messageId: "msg-1", idempotencyKey: `nutrition.lookup:${searchId ?? "sweep"}:${batch}:${round}`,
    enqueuedAt: NOW, origin: "consumer", traceId: "trace-1", resend: 0, searchId, productIds: [...productIds], round,
  };
}

export const delivery = (attempt = 1, now = NOW): DeliveryInfo => ({ deliveryAttempt: attempt, maxDeliveries: 5, now: now as EpochMs });

export interface Harness { alerts: Alert[]; logs: string[]; deps: NutritionConsumerDeps }
export function harness(
  providers: readonly NutritionProvider[], clock: { now(): EpochMs }, over: Partial<NutritionConsumerDeps> & { db?: D1Database; materialise?: MaterialiseContext; markSearchCompleted?: (s: string, n: EpochMs) => Promise<void>; liveGate?: () => boolean | Promise<boolean> } = {},
): Harness {
  const alerts: Alert[] = [];
  const logs: string[] = [];
  const deps = {
    db: over.db ?? db,
    clock,
    logger: { log: (e: string) => void logs.push(e) },
    alerts: { alert: (a: Alert) => void alerts.push(a) },
    signal: SIGNAL,
    providers,
    materialise: CTX,
    liveGate: () => true,
    ...over,
  } as NutritionConsumerDeps;
  return { alerts, logs, deps };
}

// ---------------------------------------------------------------- HTTP fakes

export const ok = (body: string): HttpResponse => ({ status: 200, body, retryAfterMs: null });
export interface FakeHttp extends HttpClient { readonly requests: HttpRequest[] }
export function fakeHttp(responder: (req: HttpRequest) => HttpResponse | ProviderResult<HttpResponse>): FakeHttp {
  const requests: HttpRequest[] = [];
  return {
    requests,
    request(req) {
      requests.push(req);
      const r = responder(req);
      return Promise.resolve("ok" in r ? (r as ProviderResult<HttpResponse>) : { ok: true as const, value: r as HttpResponse });
    },
  };
}

export interface UsdaFoodSpec { fdcId: number; description: string; brand?: string; gtinUpc?: string; protein?: number }
export function usdaBody(foods: readonly UsdaFoodSpec[]): string {
  return JSON.stringify({
    totalHits: foods.length,
    foods: foods.map((f) => ({
      fdcId: f.fdcId, dataType: "Branded", description: f.description, brandOwner: f.brand, brandName: f.brand, gtinUpc: f.gtinUpc,
      servingSize: 30, servingSizeUnit: "g", publishedDate: "2021-06-15",
      foodNutrients: [{ nutrientId: 1003, unitName: "G", value: f.protein ?? 80 }, { nutrientId: 1008, unitName: "KCAL", value: 380 }],
    })),
  });
}
export const usdaProvider = (http: HttpClient, now = NOW) =>
  createUsdaProvider({ http, getApiKey: () => "test-key-not-demo-0123456789", now: () => now });
export const offProvider = (http: HttpClient, now = NOW) =>
  createOffProvider({ http, userAgent: "ValueScopeTest/0.0", now: () => now });
export const OFF_EMPTY = (req: HttpRequest): HttpResponse =>
  req.url.includes("/api/v2/product/") ? { status: 404, body: "{}", retryAfterMs: null } : ok('{"products":[]}');

export function offProductBody(code: string, name: string, brand: string): string {
  return JSON.stringify({
    status: 1, code,
    product: { code, product_name: name, brands: brand, quantity: "500 g", product_quantity_unit: "g", nutriments: { proteins_100g: 20, "energy-kcal_100g": 380 } },
  });
}

// ---------------------------------------------------------------- readers

export const lookupRow = (id: string) =>
  db.prepare("SELECT status, round, attempts, next_attempt_at, last_error_code, lease_until FROM nutrition_lookups WHERE product_id = ?").bind(id)
    .first<{ status: string; round: number; attempts: number; next_attempt_at: number | null; last_error_code: string | null; lease_until: number | null }>();
export const matchRow = (id: string) =>
  db.prepare("SELECT nutrition_id, source, method, confidence, verified, score FROM nutrition_matches WHERE product_id = ?").bind(id)
    .first<{ nutrition_id: string; source: string; method: string; confidence: string; verified: number; score: number }>();
export const searchRow = (id: string) =>
  db.prepare("SELECT status, version, nutrition_resolved, nutrition_stage FROM searches WHERE search_id = ?").bind(id)
    .first<{ status: string; version: number; nutrition_resolved: number; nutrition_stage: string }>();

export interface Sections { ranked: string[]; unverified: string[]; unrankable: Record<string, string> }
export async function sections(searchId: SearchId, now: number = NOW): Promise<Sections> {
  const stored = await readMaterialisedResult(db, searchId);
  if (stored === null) throw new Error("no materialised result");
  const pub = toPublicResult(stored, {
    now: now as EpochMs, policy: DEFAULT_FRESHNESS_POLICY, searchId, sourceSearchId: searchId, servedFrom: "this_search",
    effectiveSearchWindow: effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: stored.items.length, anyPageFetchedEmpty: false }),
  });
  const unrankable: Record<string, string> = {};
  for (const u of pub.unrankable as unknown as { productId: string; reasons?: { code: string }[]; reason?: { code: string } }[]) {
    unrankable[u.productId] = u.reasons?.[0]?.code ?? u.reason?.code ?? "?";
  }
  return {
    ranked: (pub.ranked as unknown as { productId: string }[]).map((x) => x.productId),
    unverified: (pub.rankedUnverified as unknown as { productId: string }[]).map((x) => x.productId),
    unrankable,
  };
}

export const G_A = "00036000291452" as Gtin14; // the GTIN of the USDA fixture food 1001 (036000291452)

/** A valid GTIN-14 (GS1 check digit) unique per call, so records stored by one test never leak into another. */
let gtinSeq = 0;
export function newGtin(): Gtin14 {
  const base = `0${String(7_000_000_000 + ++gtinSeq * 37).padStart(12, "0")}`; // 13 digits
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(base[12 - i]) * (i % 2 === 0 ? 3 : 1);
  return `${base}${(10 - (sum % 10)) % 10}` as Gtin14;
}
