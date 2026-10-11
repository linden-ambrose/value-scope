// Provider record normaliser (M4 P2). Turns ONE raw provider JSON entry into a provider-neutral AmazonProductRecord.
// Provider field names and aliases live ONLY in this directory (data-contracts.md section 5; U17 names, semantics UNVERIFIED).
// Pure: no I/O, no clock (observedAt is an explicit argument). Never throws for data-dependent input: unusable entries are
// reported as `dropped`, unusable fields become `missing` (never a guessed value, never a thrown part).
import type {
  AvailabilityState, CurrencyCode, EpochMs, Field, Marketplace, Money, NutrientAmounts, NutrientBasis, NutritionFacts,
  NutritionId, ProductId, Provenance, Quantity, ServingSize,
} from "@valuescope/contracts";
import { MINOR_EXPONENT } from "@valuescope/contracts";
import { buildIdentity } from "../../domain/identity";
import { extractPageHint } from "../../domain/pagination";
import { US_HINT, parsePriceMinor } from "../../domain/number";
import { MARKETPLACE_HOSTS, canonicalizeProductUrl } from "../../domain/url";
import type { AmazonProductRecord, PackagingFacts } from "../../internal/records";

// ---------------------------------------------------------------- trust-boundary bounds

export const LIMITS = {
  maxDepth: 8, // nesting depth kept inside one entry; deeper values become null
  maxKeys: 100, // object keys kept per object
  maxArray: 100, // array items kept per array (listing-nutrition lists are bounded at 100 by the prototype)
  maxString: 2049, // any string is truncated here; one above maxUrl so a truncated URL is rejected, never accepted
  maxNodes: 5000, // total nodes kept per entry
  maxTitle: 1000,
  maxBrand: 200,
  maxUrl: 2048,
} as const;

/**
 * Bounded deep clone of untrusted JSON-parsed data: depth, key, array, string and node caps; non-finite numbers and
 * non-JSON types become null; objects are prototype-free so a `__proto__` key is plain data. Never throws.
 */
export function sanitizeJson(value: unknown): unknown {
  const budget = { nodes: LIMITS.maxNodes };
  const walk = (v: unknown, depth: number): unknown => {
    if (budget.nodes-- <= 0) return null;
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string") return v.length > LIMITS.maxString ? v.slice(0, LIMITS.maxString) : v;
    if (typeof v !== "object") return null;
    if (depth >= LIMITS.maxDepth) return null;
    if (Array.isArray(v)) return v.slice(0, LIMITS.maxArray).map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let n = 0;
    for (const k of Object.keys(v as object)) {
      if (n++ >= LIMITS.maxKeys) break;
      out[k] = walk((v as Record<string, unknown>)[k], depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------- field aliases (U17 names; first present wins)

export const ALIASES = {
  asin: ["asin"],
  title: ["name", "title", "product_name"],
  brand: ["brand", "brand_name"],
  url: ["url", "product_url", "link"],
  image: ["image", "image_url", "image_link"],
  price: ["final_price", "price", "current_price"],
  listPrice: ["initial_price", "list_price", "original_price"],
  currency: ["currency"],
  gtin: ["gtin", "upc", "ean", "barcode"],
  availability: ["availability", "availability_status"],
} as const;

function firstPresent(o: Obj, names: readonly string[]): unknown {
  for (const n of names) {
    if (!Object.prototype.hasOwnProperty.call(o, n)) continue;
    const v = o[n];
    if (v !== null && v !== undefined && !(typeof v === "string" && v.trim() === "")) return v;
  }
  return null;
}

function textField(o: Obj, names: readonly string[], max: number): string | null {
  const v = firstPresent(o, names);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t.length > max ? t.slice(0, max) : t;
}

function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.length === 0 || t.length > LIMITS.maxUrl || /\s/.test(t)) return null;
  return /^https:\/\/[^/?#]+/i.test(t) ? t : null;
}

// ---------------------------------------------------------------- price

const MISSING_NOT_PROVIDED: Field<never> = { state: "missing", reason: "not_provided" };

function provenance(observedAt: EpochMs): Provenance {
  return { source: "amazon_listing", method: "structured_field", observedAt, ref: null };
}

/**
 * Price field from a provider value. Non-positive, negative, non-numeric or unsupported-currency input is `missing`
 * (M4 hard gate 8), never an exception and never a zero price. A missing currency assumes the marketplace currency and
 * is therefore `unverified` (U17: `currency` presence unverified).
 */
export function normalizePrice(raw: unknown, currencyRaw: unknown, observedAt: EpochMs): Field<Money> {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) return MISSING_NOT_PROVIDED;
  let currency = "USD";
  let assumed = true;
  if (typeof currencyRaw === "string" && currencyRaw.trim() !== "") {
    const c = currencyRaw.trim().toUpperCase();
    currency = c === "$" ? "USD" : c;
    assumed = false;
    if (MINOR_EXPONENT[currency] === undefined) return { state: "missing", reason: "unparseable" };
  }
  let parsed: ReturnType<typeof parsePriceMinor>;
  try {
    parsed = parsePriceMinor(raw, currency as CurrencyCode, US_HINT);
  } catch {
    return { state: "missing", reason: "unparseable" };
  }
  if (!parsed.ok) return { state: "missing", reason: parsed.reason === "negative" ? "negative_or_invalid" : "unparseable" };
  if (!Number.isSafeInteger(parsed.amountMinor) || parsed.amountMinor <= 0) return { state: "missing", reason: "negative_or_invalid" };
  const value: Money = { amountMinor: parsed.amountMinor, currency: currency as CurrencyCode };
  const p = provenance(observedAt);
  return assumed
    ? { state: "unverified", value, provenance: p, why: "assumed_default" }
    : { state: "verified", value, provenance: p };
}

function normalizeAvailability(v: unknown): AvailabilityState {
  if (typeof v !== "string") return "unknown";
  const t = v.toLowerCase();
  if (/out of stock|unavailable|sold out/.test(t)) return "out_of_stock";
  if (/only\s+\d+\s+left|limited/.test(t)) return "limited";
  if (/in stock|available/.test(t)) return "in_stock";
  return "unknown";
}

// ---------------------------------------------------------------- embedded nutrition (nutrition-normalization.md 5.3)

const CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "nutrition", "nutrition_facts", "nutritionfacts", "nutrients", "nutritional_information", "nutritionalinformation",
]);
const MAX_CONTAINER_DEPTH = 5;
const MAX_FLATTEN_DEPTH = 3;

const NUTRIENT_KEYS = {
  caloriesKcal: ["calories", "calorie", "energy", "energy_kcal", "calories_kcal"],
  proteinG: ["protein", "proteins", "protein_g"],
  carbsG: ["carbs", "carbohydrates", "carbohydrate", "total_carbohydrate", "total_carbohydrates", "carbs_g"],
  fatG: ["fat", "fats", "total_fat", "fat_g"],
  fiberG: ["fiber", "fibre", "dietary_fiber", "dietary_fibre"],
  sugarG: ["sugar", "sugars", "total_sugars", "total_sugar"],
  sodiumMg: ["sodium", "sodium_mg"],
} as const;
type NutrientName = keyof typeof NUTRIENT_KEYS;

const normKey = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

function findContainer(node: unknown, depth: number): unknown {
  if (depth > MAX_CONTAINER_DEPTH) return null;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, LIMITS.maxArray)) {
      const r = findContainer(item, depth + 1);
      if (r !== null) return r;
    }
    return null;
  }
  if (!isObj(node)) return null;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (CONTAINER_KEYS.has(normKey(k)) && (isObj(v) || Array.isArray(v))) return v;
  }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (isObj(v) || Array.isArray(v)) {
      const r = findContainer(v, depth + 1);
      if (r !== null) return r;
    }
  }
  return null;
}

/** Flatten a container to normalised-key -> scalar. Outer keys win; name/value pair lists are supported. */
function flatten(node: unknown, depth: number, out: Map<string, unknown>): void {
  if (Array.isArray(node)) {
    for (const item of node.slice(0, LIMITS.maxArray)) {
      if (isObj(item)) {
        const name = item["name"] ?? item["label"] ?? item["nutrient"];
        const val = item["value"] ?? item["amount"];
        if (typeof name === "string" && val !== undefined && val !== null && typeof val !== "object") {
          const k = normKey(name);
          if (!out.has(k)) out.set(k, val);
          continue;
        }
      }
      if (depth < MAX_FLATTEN_DEPTH) flatten(item, depth + 1, out);
    }
    return;
  }
  if (!isObj(node)) return;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (isObj(v) || Array.isArray(v)) continue;
    const nk = normKey(k);
    if (!out.has(nk)) out.set(nk, v);
  }
  if (depth < MAX_FLATTEN_DEPTH) {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (isObj(v) || Array.isArray(v)) flatten(v, depth + 1, out);
    }
  }
}

const DV_TAIL = /\s*\(?\s*\d+(?:\.\d+)?\s*%\s*(?:dv|daily value)?\s*\)?\s*$/i;
const VALUE_RE = /^(\d+(?:\.\d+)?)\s*(mg|mcg|µg|ug|g|kg|kcal|cal|calories)?\.?$/i;

/**
 * One nutrient value with its unit. Exactly ONE numeric token (an optional trailing "% DV" is ignored); free text with
 * several numbers ("per 100g: 21.5g", "5 to 10", "<1 g") is `null`, never the first token. A bare number takes the
 * nutrient's canonical unit. Negative/unparseable/unsupported unit => null.
 */
export function parseNutrientValue(raw: unknown, nutrient: NutrientName): number | null {
  let amount: number;
  let unit = "";
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    amount = raw;
  } else if (typeof raw === "string") {
    const s = raw.trim().replace(/(?<=\d),(?=\d{3}(?!\d))/g, "").replace(DV_TAIL, "");
    const m = VALUE_RE.exec(s);
    if (m === null) return null;
    amount = Number(m[1]);
    unit = (m[2] ?? "").toLowerCase();
    if (!Number.isFinite(amount)) return null;
  } else return null;
  let out: number | null;
  if (nutrient === "caloriesKcal") {
    out = unit === "" || unit === "kcal" || unit === "cal" || unit === "calories" ? amount : null;
  } else if (nutrient === "sodiumMg") {
    out = unit === "" || unit === "mg" ? amount : unit === "g" ? amount * 1000 : unit === "mcg" || unit === "µg" || unit === "ug" ? amount / 1000 : null;
  } else {
    out = unit === "" || unit === "g" ? amount : unit === "mg" ? amount / 1000 : unit === "mcg" || unit === "µg" || unit === "ug" ? amount / 1e6 : unit === "kg" ? amount * 1000 : null;
  }
  return out === null ? null : Math.round(out * 1e6) / 1e6;
}

const BASIS_TEXT_KEYS = new Set([
  "basis", "per", "serving_basis", "nutrition_basis", "title", "label", "header", "heading", "amount_per",
  "amount_per_serving", "nutrition_per", "nutrients_per", "panel", "description",
]);
type BasisKind = "per_100g" | "per_100ml" | "per_serving" | "per_package";

function detectBases(texts: readonly string[]): ReadonlySet<BasisKind> {
  const found = new Set<BasisKind>();
  for (const raw of texts) {
    const t = raw.toLowerCase();
    if (/per\s*100\s*g\b/.test(t)) found.add("per_100g");
    if (/per\s*100\s*ml\b/.test(t)) found.add("per_100ml");
    if (/per\s+serving|amount per serving|daily value/.test(t)) found.add("per_serving");
    if (/per\s+(?:container|package)/.test(t)) found.add("per_package");
  }
  return found;
}

function servingFrom(text: string | null): ServingSize {
  if (text === null) return { quantity: null, householdText: null, piecesPerServing: null };
  const m = /(\d+(?:\.\d+)?)\s*(g|ml)\b/i.exec(text);
  let quantity: Quantity | null = null;
  if (m !== null) {
    const value = Number(m[1]);
    if (Number.isFinite(value) && value > 0) quantity = { value, unit: (m[2] ?? "g").toLowerCase() as "g" | "ml" };
  }
  return { quantity, householdText: text.slice(0, 200), piecesPerServing: null };
}

export interface EmbeddedNutritionContext {
  readonly productId: ProductId;
  readonly title: string | null;
  readonly brand: string | null;
  readonly fetchedAt: EpochMs;
  readonly ttlMs: number;
}

/** Listing-embedded panel (>= 2 of calories/protein/carbs/fat required), or null. Never throws. */
export function parseEmbeddedNutrition(body: unknown, ctx: EmbeddedNutritionContext): NutritionFacts | null {
  const container = findContainer(body, 0);
  if (container === null) return null;
  const flat = new Map<string, unknown>();
  flatten(container, 0, flat);

  const amounts: Record<NutrientName, number | null> = {
    caloriesKcal: null, proteinG: null, carbsG: null, fatG: null, fiberG: null, sugarG: null, sodiumMg: null,
  };
  for (const name of Object.keys(NUTRIENT_KEYS) as NutrientName[]) {
    for (const key of NUTRIENT_KEYS[name]) {
      if (!flat.has(key)) continue;
      const v = parseNutrientValue(flat.get(key), name);
      if (v !== null) { amounts[name] = v; break; }
    }
  }
  const macros = [amounts.caloriesKcal, amounts.proteinG, amounts.carbsG, amounts.fatG].filter((x) => x !== null).length;
  if (macros < 2) return null;

  const texts: string[] = [];
  for (const [k, v] of flat) if (BASIS_TEXT_KEYS.has(k) && typeof v === "string") texts.push(v.slice(0, 300));
  const bases = detectBases(texts);
  const servingText = ((): string | null => {
    for (const k of ["serving_size", "servingsize", "serving"]) {
      const v = flat.get(k);
      if (typeof v === "string" && v.trim() !== "") return v.trim();
    }
    return null;
  })();
  let basis: NutrientBasis | null = null;
  let basisIssue: "mixed" | "unknown" | null = null;
  if (bases.size > 1) basisIssue = "mixed";
  else if (bases.size === 0) basisIssue = "unknown";
  else {
    const only = [...bases][0] as BasisKind;
    basis = only === "per_serving" ? { kind: "per_serving", serving: servingFrom(servingText) } : { kind: only };
  }

  let servingsPerPackage: number | null = null;
  for (const k of ["servings_per_container", "servings_per_package", "servings"]) {
    if (!flat.has(k)) continue;
    const raw = flat.get(k);
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(raw) ? Number(raw) : null;
    if (n !== null && Number.isFinite(n) && n > 0) { servingsPerPackage = n; break; }
  }

  const a: NutrientAmounts = {
    proteinG: amounts.proteinG, caloriesKcal: amounts.caloriesKcal, fatG: amounts.fatG, carbsG: amounts.carbsG,
    fiberG: amounts.fiberG, sugarG: amounts.sugarG, sodiumMg: amounts.sodiumMg,
  };
  return {
    nutritionId: `listing_embedded:${ctx.productId}` as NutritionId,
    source: "listing_embedded",
    sourceRef: ctx.productId,
    basisIssue,
    basis,
    amounts: a,
    servingsPerPackage,
    name: ctx.title,
    brand: ctx.brand,
    gtin: null,
    fetchedAt: ctx.fetchedAt,
    expiresAt: (ctx.fetchedAt + ctx.ttlMs) as EpochMs,
  };
}

// ---------------------------------------------------------------- record

export interface NormalizeContext {
  readonly marketplace: Marketplace;
  readonly ordinal: number; // 0-based index in the provider output
  readonly pagesRequested: number; // 1..5
  readonly observedAt: EpochMs;
  readonly identitySalt: string; // position-unique key part for unidentified records (a hash, never a provider id)
  readonly embeddedNutritionTtlMs: number;
}

export type NormalizeOutcome =
  | { readonly kind: "record"; readonly record: AmazonProductRecord; readonly asinMalformed: boolean }
  | { readonly kind: "dropped"; readonly reason: "not_object" | "error_entry" };

const MISSING_PACKAGING: PackagingFacts = {
  packCount: { state: "missing", reason: "not_provided" },
  unitNetQuantity: { state: "missing", reason: "not_provided" },
  totalNetQuantity: { state: "missing", reason: "not_provided" },
  servingsPerPackage: { state: "missing", reason: "not_provided" },
  pieceCount: { state: "missing", reason: "not_provided" },
  cues: [],
};

/** Normalise one raw entry. `entry` may be any JSON value; it is sanitised first. Never throws. */
export function normalizeRecord(entry: unknown, ctx: NormalizeContext): NormalizeOutcome {
  const clean = sanitizeJson(entry);
  if (!isObj(clean)) return { kind: "dropped", reason: "not_object" };
  const o = clean;

  const title = textField(o, ALIASES.title, LIMITS.maxTitle);
  const brand = textField(o, ALIASES.brand, LIMITS.maxBrand);
  const urlRaw = firstPresent(o, ALIASES.url);
  const asinRaw = firstPresent(o, ALIASES.asin);
  const gtinRaw = ALIASES.gtin.map((n) => o[n]).filter((v) => v !== undefined && v !== null);

  // Provider error rows ({error: ...}) with no identity/title are not listings.
  const hasErr = typeof o["error"] === "string" || typeof o["error_code"] === "string";
  if (hasErr && asinRaw === null && urlRaw === null && title === null) return { kind: "dropped", reason: "error_entry" };

  const priceRaw = firstPresent(o, ALIASES.price);
  const listRaw = firstPresent(o, ALIASES.listPrice);
  const currencyRaw = firstPresent(o, ALIASES.currency);

  const built = buildIdentity({
    marketplace: ctx.marketplace,
    asinField: asinRaw,
    url: typeof urlRaw === "string" ? urlRaw : undefined,
    content: { title, brand, price: typeof priceRaw === "string" || typeof priceRaw === "number" ? priceRaw : null },
    gtins: gtinRaw,
    searchId: ctx.identitySalt,
    ordinal: ctx.ordinal,
  });
  const identity = built.identity;

  let productUrl: string | null = null;
  if (identity.asin !== null) productUrl = `https://${MARKETPLACE_HOSTS[ctx.marketplace]}/dp/${identity.asin}`;
  else if (typeof urlRaw === "string") {
    const c = canonicalizeProductUrl(urlRaw, ctx.marketplace);
    if (c.kind !== "none") productUrl = c.url;
  }

  const price = normalizePrice(priceRaw, currencyRaw, ctx.observedAt);
  const listPrice = normalizePrice(listRaw, currencyRaw, ctx.observedAt);

  const record: AmazonProductRecord = {
    identity,
    ordinal: ctx.ordinal,
    title,
    brand,
    productUrl,
    imageUrl: httpsUrl(firstPresent(o, ALIASES.image)),
    offer: {
      price,
      listPrice,
      unitPrice: { state: "missing", reason: "not_provided" },
      availability: normalizeAvailability(firstPresent(o, ALIASES.availability)),
    },
    packaging: MISSING_PACKAGING,
    embeddedNutrition: parseEmbeddedNutrition(o, {
      productId: identity.productId, title, brand, fetchedAt: ctx.observedAt, ttlMs: ctx.embeddedNutritionTtlMs,
    }),
    // Page attribution comes ONLY from the provider page field (or a single-page request); `ref=sr_` is never read (PD15).
    pageHint: extractPageHint(o, ctx.pagesRequested),
  };
  return { kind: "record", record, asinMalformed: built.asinMalformed };
}
