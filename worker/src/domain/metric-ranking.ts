// M15 public metric layer (pure; no I/O, no clock). Connects stored nutrition (NutrientRow / legacy amounts), packaging and
// price evidence of a search's items to the M14 metric engine and shapes the frozen public contract (public/metrics.ts).
// Conservative by construction: package totals only from resolved packaging (the same pack-count / net-quantity / servings
// resolvers as ranking.ts), price only in the expected currency (no FX), low-confidence matches never feed an operand, and an
// operand is 'verified' only when its nutrition match is verified AND its datum is. Never throws on hostile input.
import type {
  CurrencyCode, EpochMs, IsoTimestamp, MetricDirection, MetricItemResult, MetricNoticeCode, MetricOperandView, MetricPreset,
  MetricReasonCode, MetricRankingResponse, MetricRegistryResponse, MetricVerification, NutrientBasis, NutritionFacts,
  ProductSummary, Quantity, SearchId,
} from "@valuescope/contracts";
import { MINOR_EXPONENT } from "@valuescope/contracts";
import type { FreshnessPolicy } from "../internal/freshness";
import type { NutrientRow } from "../internal/nutrient-rows";
import { rowsToDatums } from "../providers/nutrition/nutrient-map";
export { rowsToDatums }; // M34: re-exported so http/ reuses the engine mapper without importing providers/
import { classifyFreshness } from "./freshness";
import { labelGate, labelOnlyItem, parseEligibility, specUsesPackageQuantity, specUsesPrice } from "./label-eligibility";
import { convertAmount, NUTRIENT_IDS, NUTRIENT_REGISTRY, parseCountServing } from "./measures";
import type { MeasurementBasis, NutrientDatum, NutrientId, PackagingInput, PriceDatum, ServingCount, Verification } from "./measures";
import { rank } from "./metric-engine";
import type { EngineItem, EngineMetricSpec, EngineOperandTrace, EngineOutcome, Expr } from "./metric-engine";
import { weakest } from "./metrics";
import { PROTEIN_VS_MASS_TOLERANCE } from "./nutrition";
import type { Stated } from "./packaging";
import { resolveServings } from "./packaging";
import type { RankingInputItem } from "./ranking";
import { explicitServings, netOf, packCountOf, pieceCountOf } from "./ranking";
import { gramsOf, millilitresOf } from "./units";

// ---------------------------------------------------------------- registry

export const OPERAND_PRICE = "price";
export const OPERAND_NET_MASS = "net_mass_g";
export const METRIC_LIMIT_DEFAULT = 25;
export const METRIC_LIMIT_MAX = 100;

const NUTRIENT_LABELS: Readonly<Record<NutrientId, string>> = {
  energy: "Calories", protein: "Protein", fat: "Total fat", saturated_fat: "Saturated fat", trans_fat: "Trans fat",
  carbohydrate: "Carbohydrate", sugar: "Total sugars", added_sugar: "Added sugars", fiber: "Dietary fiber", sodium: "Sodium",
  potassium: "Potassium", magnesium: "Magnesium", calcium: "Calcium", iron: "Iron", zinc: "Zinc", phosphorus: "Phosphorus",
  cholesterol: "Cholesterol", vitamin_a: "Vitamin A (RAE)", vitamin_c: "Vitamin C", vitamin_d: "Vitamin D",
  vitamin_b12: "Vitamin B12", folate: "Folate (DFE)", caffeine: "Caffeine",
  vitamin_e: "Vitamin E", vitamin_k: "Vitamin K", thiamin: "Thiamin", riboflavin: "Riboflavin", niacin: "Niacin",
  vitamin_b6: "Vitamin B6", pantothenic_acid: "Pantothenic acid", biotin: "Biotin", iodine: "Iodine", selenium: "Selenium",
  chromium: "Chromium", molybdenum: "Molybdenum", copper: "Copper", manganese: "Manganese", choline: "Choline",
  chloride: "Chloride", polyunsaturated_fat: "Polyunsaturated fat", monounsaturated_fat: "Monounsaturated fat",
  soluble_fiber: "Soluble fiber", insoluble_fiber: "Insoluble fiber", sugar_alcohol: "Sugar alcohols", epa: "EPA", dha: "DHA",
};
const OPERAND_LABELS: Readonly<Record<string, string>> = { [OPERAND_PRICE]: "Price", [OPERAND_NET_MASS]: "Net weight" };

const preset = (id: string, label: string, numerator: string, denominator: string, direction: MetricDirection): MetricPreset =>
  ({ id, label, numerator, denominator, direction });

/** Presets: two registry operands each. price_per_100g is price / net_mass_g (a net_mass_g denominator is expressed per 100 g). */
export const METRIC_PRESETS: readonly MetricPreset[] = [
  preset("protein_per_dollar", "Protein per dollar", "protein", OPERAND_PRICE, "higher_is_better"),
  preset("magnesium_per_dollar", "Magnesium per dollar", "magnesium", OPERAND_PRICE, "higher_is_better"),
  preset("magnesium_per_sodium", "Magnesium per sodium", "magnesium", "sodium", "higher_is_better"),
  preset("calories_per_protein", "Calories per gram of protein", "energy", "protein", "lower_is_better"),
  preset("potassium_per_calorie", "Potassium per calorie", "potassium", "energy", "higher_is_better"),
  preset("fiber_per_calorie", "Fiber per calorie", "fiber", "energy", "higher_is_better"),
  preset("price_per_100g", "Price per 100 g", OPERAND_PRICE, OPERAND_NET_MASS, "lower_is_better"),
];

export const METRIC_CURRENCIES: readonly CurrencyCode[] = ["USD" as CurrencyCode];

export function buildMetricRegistry(): MetricRegistryResponse {
  return {
    nutrients: NUTRIENT_IDS.map((id) => ({ key: id, label: NUTRIENT_LABELS[id], unit: NUTRIENT_REGISTRY[id].canonicalUnit })),
    operands: [OPERAND_PRICE, OPERAND_NET_MASS].map((key) => ({ key, label: OPERAND_LABELS[key] as string })),
    presets: METRIC_PRESETS,
    currencies: METRIC_CURRENCIES,
  };
}

const OPERAND_SET: ReadonlySet<string> = new Set<string>([...NUTRIENT_IDS, OPERAND_PRICE, OPERAND_NET_MASS]);
const isNutrientKey = (k: string): k is NutrientId => OPERAND_SET.has(k) && k !== OPERAND_PRICE && k !== OPERAND_NET_MASS;

// ---------------------------------------------------------------- query parsing

export type ParsedMetricQuery =
  | { readonly ok: true; readonly numerator: string; readonly denominator: string; readonly direction: MetricDirection; readonly limit: number }
  | { readonly ok: false; readonly code: "invalid_operand" | "same_operand" | "invalid_direction" | "invalid_limit"; readonly message: string };

const QUERY_KEYS: ReadonlySet<string> = new Set(["numerator", "denominator", "direction", "limit"]);

function presetFor(numerator: string, denominator: string): MetricPreset | null {
  return METRIC_PRESETS.find((p) => p.numerator === numerator && p.denominator === denominator) ?? null;
}

/**
 * Untrusted query parameters -> a whitelisted metric query. Operands are exact registry keys (case-sensitive), 'price' or
 * 'net_mass_g'; unknown parameters, non-string values and duplicates folded into one value ('a,b') are rejected.
 * direction defaults to the matching preset's, else higher_is_better; limit defaults to 25, integer 1..100.
 */
export function parseMetricQuery(params: Record<string, string | undefined>): ParsedMetricQuery {
  const bad = (code: Extract<ParsedMetricQuery, { ok: false }>["code"], message: string): ParsedMetricQuery => ({ ok: false, code, message });
  try {
    if (typeof params !== "object" || params === null || Array.isArray(params)) return bad("invalid_operand", "Query parameters are missing.");
    const keys = Object.keys(params);
    for (const k of keys) if (!QUERY_KEYS.has(k)) return bad("invalid_operand", "Unknown query parameter.");
    const get = (k: string): string | undefined | null => {
      if (!Object.prototype.hasOwnProperty.call(params, k)) return undefined;
      const v: unknown = params[k];
      return v === undefined ? undefined : typeof v === "string" ? v : null; // null = not a string (rejected)
    };
    const num = get("numerator");
    const den = get("denominator");
    if (typeof num !== "string" || !OPERAND_SET.has(num)) return bad("invalid_operand", "numerator must be a registry nutrient, 'price' or 'net_mass_g'.");
    if (typeof den !== "string" || !OPERAND_SET.has(den)) return bad("invalid_operand", "denominator must be a registry nutrient, 'price' or 'net_mass_g'.");
    if (num === den) return bad("same_operand", "numerator and denominator must differ.");
    const dirRaw = get("direction");
    let direction: MetricDirection;
    if (dirRaw === undefined || dirRaw === "") direction = presetFor(num, den)?.direction ?? "higher_is_better";
    else if (dirRaw === "higher_is_better" || dirRaw === "lower_is_better") direction = dirRaw;
    else return bad("invalid_direction", "direction must be 'higher_is_better' or 'lower_is_better'.");
    const limRaw = get("limit");
    let limit = METRIC_LIMIT_DEFAULT;
    if (limRaw !== undefined) {
      if (typeof limRaw !== "string" || !/^[0-9]{1,3}$/.test(limRaw)) return bad("invalid_limit", `limit must be an integer from 1 to ${METRIC_LIMIT_MAX}.`);
      limit = Number(limRaw);
      if (limit < 1 || limit > METRIC_LIMIT_MAX) return bad("invalid_limit", `limit must be an integer from 1 to ${METRIC_LIMIT_MAX}.`);
    }
    return { ok: true, numerator: num, denominator: den, direction, limit };
  } catch {
    return bad("invalid_operand", "Query parameters could not be read.");
  }
}

// ---------------------------------------------------------------- inputs

export interface MetricRankingItemInput {
  readonly item: RankingInputItem;
  /** ReadNutrientRows-like (table rows + legacy-synthesised rows of the item's nutrition record); null = not read. */
  readonly rows: { readonly rows: readonly NutrientRow[] } | null;
}

export interface BuildMetricRankingInput {
  readonly numerator: string;
  readonly denominator: string;
  readonly direction: MetricDirection;
  readonly limit: number;
  readonly searchId: SearchId;
  readonly computedAt: IsoTimestamp;
  readonly items: readonly MetricRankingItemInput[];
  readonly expectedCurrency: CurrencyCode;
  readonly summarize: (item: RankingInputItem) => ProductSummary;
  /** Optional price freshness (ranking.ts rule): an expired price is not used. Absent => prices are not age-checked here. */
  readonly freshness?: { readonly now: EpochMs; readonly policy: FreshnessPolicy };
}

// ---------------------------------------------------------------- per-item preparation

type PriceProblem = "missing" | "invalid" | "expired" | "out_of_stock" | null;

interface Prepared {
  readonly productId: string;
  readonly product: ProductSummary;
  readonly engine: EngineItem;
  readonly nutritionUsable: boolean;
  readonly nutritionWhy: string | null;
  /** M16: no readable pair AND the lookup is not settled (none / in_progress / retry_wait; matched-but-unreadable stays no_nutrition_match): 'nutrition_pending'. */
  readonly nutritionPending: boolean;
  readonly priceProblem: PriceProblem;
  readonly priceUsable: boolean;
  /** Servings per unit came from an unverified source (text, approximate): weakens per_serving_x_servings operands. */
  readonly servingsUnverified: boolean;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const posFinite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

const LEGACY_KEYS: readonly { readonly field: keyof NutritionFacts["amounts"]; readonly key: NutrientId; readonly unit: "g" | "mg" | "kcal" }[] = [
  { field: "proteinG", key: "protein", unit: "g" }, { field: "caloriesKcal", key: "energy", unit: "kcal" },
  { field: "fatG", key: "fat", unit: "g" }, { field: "carbsG", key: "carbohydrate", unit: "g" },
  { field: "fiberG", key: "fiber", unit: "g" }, { field: "sugarG", key: "sugar", unit: "g" },
  { field: "sodiumMg", key: "sodium", unit: "mg" },
];

const rowShapeOk = (r: unknown): r is NutrientRow =>
  isObj(r) && typeof r["nutrientKey"] === "string" && typeof r["state"] === "string";

/**
 * Rows of ONE record: the reader's rows (else facts.nutrients), then the legacy seven amounts for keys without a row (as the
 * reader merges them). Rows naming another record are dropped (cross-wired input).
 */
export function recordRows(facts: NutritionFacts, read: MetricRankingItemInput["rows"]): NutrientRow[] {
  const id = facts.nutritionId;
  let base: NutrientRow[] = [];
  if (read !== null && read !== undefined && Array.isArray(read.rows)) {
    base = read.rows.filter((r) => rowShapeOk(r) && (typeof r.nutritionId !== "string" || r.nutritionId === id));
  } else if (Array.isArray(facts.nutrients)) {
    base = facts.nutrients.filter((o) => isObj(o) && typeof o.nutrientKey === "string").map((o) => ({ ...o, nutritionId: id }) as NutrientRow);
  }
  const have = new Set(base.map((r) => r.nutrientKey));
  const out = [...base];
  const a = isObj(facts.amounts) ? facts.amounts : null;
  for (const l of LEGACY_KEYS) {
    const v = a === null ? null : a[l.field];
    if (have.has(l.key) || typeof v !== "number" || !Number.isFinite(v) || v < 0) continue;
    out.push({
      nutritionId: id, nutrientKey: l.key, state: v === 0 ? "zero" : "present", amount: v, unit: l.unit, sourceNutrientId: null,
      originalName: null, originalValue: null, originalUnit: null, qualifier: null, note: null,
    });
  }
  return out;
}

/**
 * M31 count identity for same-basis ratios ONLY: a serving quantity in 'piece' units whose household text strictly parses to
 * the same count (parseCountServing). Anything else => null (the per_serving basis then needs g/ml as before).
 */
function countIdentity(q: Quantity | null, householdText: string | null): ServingCount | null {
  if (q === null || !isObj(q) || q.unit !== "piece" || typeof q.value !== "number" || !Number.isFinite(q.value) || q.value <= 0) return null;
  const c = parseCountServing(householdText);
  return c !== null && c.count === q.value ? c : null;
}

/** Record basis -> M13 basis. per_serving carries the serving size (same-basis ratios) or the resolved servings (package metrics). */
export function measurementBasis(facts: NutritionFacts, servings: number | null, forPackage: boolean): MeasurementBasis {
  const b: NutrientBasis | null = facts.basisIssue === null ? facts.basis : null;
  if (b === null || !isObj(b)) return { kind: "unknown" };
  switch (b.kind) {
    case "per_100g": return { kind: "per_100g" };
    case "per_100ml": return { kind: "per_100ml" };
    case "per_package": return { kind: "per_package" };
    case "per_serving": {
      // Package metrics: ONLY the servings resolved by resolveServings (S1-S3 with the conflict check); the serving size is
      // withheld so the engine cannot derive servings from net / serving on its own (that would bypass the conflict check).
      if (forPackage) return { kind: "per_serving", servingG: null, servingMl: null, servingsPerPackage: servings };
      const q = b.serving?.quantity ?? null;
      return {
        kind: "per_serving", servingG: q === null ? null : gramsOf(q), servingMl: q === null ? null : millilitresOf(q), servingsPerPackage: null,
        servingCount: countIdentity(q, b.serving?.householdText ?? null),
      };
    }
    default: return { kind: "unknown" };
  }
}

/** Plausibility (ranking.ts protein rules, generalised to every mass nutrient; energy capped at 900 kcal per 100 g/ml). */
export function plausible(d: NutrientDatum, servingG: number | null): NutrientDatum {
  if ((d.state !== "present" && d.state !== "zero") || typeof d.value !== "number") return d;
  const info = NUTRIENT_REGISTRY[d.nutrient];
  let bad = false;
  if (info.dimension === "energy") bad = (d.basis.kind === "per_100g" || d.basis.kind === "per_100ml") && d.value > 900;
  else {
    const g = convertAmount(d.value, info.canonicalUnit, "g");
    const grams = g.ok ? g.value : Number.NaN;
    if (!Number.isFinite(grams)) bad = true;
    else if (d.basis.kind === "per_100g" || d.basis.kind === "per_100ml") bad = grams > 100;
    else if (d.basis.kind === "per_serving" && servingG !== null) bad = grams > PROTEIN_VS_MASS_TOLERANCE * servingG;
  }
  return bad ? { ...d, state: "invalid", value: null, note: "implausible_value" } : d;
}

function prepare(input: MetricRankingItemInput, ctx: { needsPackage: boolean; currency: string; freshness: BuildMetricRankingInput["freshness"] }, summarize: BuildMetricRankingInput["summarize"]): Prepared | null {
  const item = input.item;
  const productId = item.product.identity.productId;
  if (typeof productId !== "string" || productId === "") return null;
  const product = summarize(item);

  // Nutrition pair: same cross-wire rule as ranking.ts; a low-confidence match never feeds an operand.
  const { match, facts } = item;
  const pair = match !== null && facts !== null && isObj(match) && isObj(facts) && match.productId === productId &&
    match.nutritionId === facts.nutritionId && match.source === facts.source ? { match, facts } : null;
  let nutritionWhy: string | null = null;
  let nutritionVerification: Verification = "unverified";
  const nutritionPending = pair === null && (item.lookup === null || item.lookup === "in_progress" || item.lookup === "retry_wait");
  if (pair === null) nutritionWhy = nutritionPending ? "Nutrition data is still being looked up for this product." : "No nutrition data is matched to this product.";
  else if (pair.match.confidence === "low") nutritionWhy = "The nutrition data match is too uncertain to use.";
  else {
    const labelExtracted = pair.match.method === "label_extraction" || pair.facts.source === "label_extraction";
    const embedded = pair.match.method === "listing_embedded"; // listing panels are 'high' at best (ranking.ts)
    nutritionVerification = pair.match.verified === true && pair.match.confidence === "verified" && !labelExtracted && !embedded ? "verified" : "unverified";
  }
  const usablePair = nutritionWhy === null ? pair : null;

  // Packaging (ranking.ts resolvers).
  const pc = packCountOf(item.packaging);
  const net = netOf(item.packaging, pc);
  const netMassG = net.ok ? gramsOf(net.value.total) : null;
  const netVolumeMl = net.ok ? millilitresOf(net.value.total) : null;
  const packaging: PackagingInput = {
    netMassG, netVolumeMl, netVerification: net.ok && net.state === "verified" ? "verified" : "unverified", netSource: null, netObservedAt: null,
    packCount: pc.ok ? pc.value : null, packCountVerified: pc.ok && (pc.state === "verified" || pc.value === 1), perPackageScope: "retail_unit",
  };

  // Servings per retail unit for per_serving records (package metrics only).
  let servings: number | null = null;
  let servingsUnverified = false;
  const basis = usablePair?.facts.basisIssue === null ? usablePair.facts.basis : null;
  if (usablePair !== null && basis !== null && basis.kind === "per_serving" && pc.ok) {
    const explicit = explicitServings(usablePair.facts, item.packaging);
    const netUnit: Stated<Quantity> | null = net.ok
      ? net.state === "verified" ? { value: net.value.unit, level: "verified" } : { value: net.value.unit, level: "unverified", why: net.why ?? "text_parse" }
      : null;
    const s = resolveServings({ explicit: explicit.value, serving: basis.serving, netUnit, pieceCount: pieceCountOf(item.packaging) });
    if (s.ok) {
      servings = s.value;
      servingsUnverified = s.state === "unverified" || (s.rule === "S1" && explicit.unverified !== null);
    }
  }

  let data: NutrientDatum[] = [];
  if (usablePair !== null) {
    const f = usablePair.facts;
    const mb = measurementBasis(f, servings, ctx.needsPackage);
    const sb = f.basisIssue === null && f.basis?.kind === "per_serving" && f.basis.serving?.quantity ? gramsOf(f.basis.serving.quantity) : null;
    data = rowsToDatums(recordRows(f, input.rows), mb, f.source, f.fetchedAt, nutritionVerification).map((d) => plausible(d, sb));
  }

  // Price (ranking.ts evalPrice rules; the listing price is the whole-offer price).
  let priceProblem: PriceProblem = null;
  let price: PriceDatum | null = null;
  const pf = item.price;
  if (!isObj(pf) || pf.state === "missing") priceProblem = "missing";
  else if (pf.state === "ambiguous") priceProblem = "invalid";
  else {
    const v: unknown = pf.value;
    const raw: unknown = isObj(v) ? v["amountMinor"] : undefined;
    const cur: unknown = isObj(v) ? v["currency"] : undefined;
    const hasCurrency = typeof cur === "string" && cur.trim() !== "";
    const currency = hasCurrency ? (/^[A-Z]{3}$/.test(cur as string) ? (cur as string) : "XXX") : ctx.currency; // absent => assumed (unverified)
    if (!(typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0)) priceProblem = "invalid";
    else if (currency === ctx.currency && MINOR_EXPONENT[ctx.currency] === undefined) priceProblem = "invalid";
    else if (ctx.freshness !== undefined && item.priceObservedAt !== null && classifyFreshness(item.priceObservedAt, ctx.freshness.now, ctx.freshness.policy.offerPrice) === "expired") priceProblem = "expired";
    else if (item.availability === "out_of_stock") priceProblem = "out_of_stock";
    else {
      price = {
        amountMinor: raw, currency, exponent: MINOR_EXPONENT[currency] ?? 2, basis: "per_item", packCount: null,
        observedAt: (item.priceObservedAt ?? 0) as EpochMs, source: "listing_embedded",
        verification: pf.state === "verified" && hasCurrency ? "verified" : "unverified",
      };
    }
  }
  return {
    productId, product, engine: { id: productId, data, packaging, price }, nutritionUsable: usablePair !== null, nutritionWhy, nutritionPending,
    priceProblem, priceUsable: price !== null && price.currency === ctx.currency, servingsUnverified,
  };
}

// ---------------------------------------------------------------- spec and views

const exprOf = (key: string, role: "numerator" | "denominator"): Expr =>
  key === OPERAND_PRICE ? { op: "price" }
  : key === OPERAND_NET_MASS ? (role === "denominator" ? { op: "scale", factor: 0.01, expr: { op: "net_mass" } } : { op: "net_mass" })
  : { op: "nutrient", id: key as NutrientId };

function staticUnit(key: string, role: "numerator" | "denominator", currency: string): string {
  if (key === OPERAND_PRICE) return currency;
  if (key === OPERAND_NET_MASS) return role === "denominator" ? "100 g" : "g";
  return isNutrientKey(key) ? NUTRIENT_REGISTRY[key].canonicalUnit : "";
}
const operandUnit = (key: string, currency: string): string => (key === OPERAND_PRICE ? currency : key === OPERAND_NET_MASS ? "g" : isNutrientKey(key) ? NUTRIENT_REGISTRY[key].canonicalUnit : "");
const labelOf = (key: string): string => (isNutrientKey(key) ? NUTRIENT_LABELS[key] : OPERAND_LABELS[key] ?? key);

function traceKey(t: EngineOperandTrace): string {
  const o = t.operand;
  return o.kind === "nutrient" ? o.nutrient : o.kind === "price" ? OPERAND_PRICE : o.kind === "mass" ? OPERAND_NET_MASS : "net_volume";
}

function traceVerification(t: EngineOperandTrace, p: Prepared): MetricVerification {
  return t.formula === "per_serving_x_servings" && p.servingsUnverified ? weakest([t.verification, "unverified"]) : t.verification;
}

function views(keys: { numerator: string; denominator: string }, traces: readonly EngineOperandTrace[] | null, p: Prepared, currency: string): MetricOperandView[] {
  return (["numerator", "denominator"] as const).map((role) => {
    const key = keys[role];
    const t = traces?.find((x) => traceKey(x) === key) ?? null;
    if (t === null) return { role, key, amount: null, unit: operandUnit(key, currency), verification: null, basis: null, source: null };
    const nutrient = t.operand.kind === "nutrient";
    return {
      role, key, amount: t.value, unit: t.unit, verification: traceVerification(t, p),
      basis: t.formula === "same_basis" ? t.basis : "package",
      source: nutrient ? t.source : "amazon_listing",
    };
  });
}

const PRICE_MESSAGES: Readonly<Record<Exclude<PriceProblem, null>, string>> = {
  missing: "No price was found for this listing.",
  invalid: "The listing price could not be read reliably.",
  expired: "The price is too old to compare.",
  out_of_stock: "This product is out of stock, so its price is not used.",
};
const PACKAGE_REASONS: ReadonlySet<string> = new Set(["net_quantity_missing", "serving_size_missing", "servings_per_package_missing", "pack_count_unverified"]);
const PACKAGE_MESSAGES: Readonly<Record<string, string>> = {
  net_quantity_missing: "The package weight or volume is unknown or unverified.",
  serving_size_missing: "The serving size is unknown, so a package total cannot be computed.",
  servings_per_package_missing: "The number of servings per package is unknown, so a package total cannot be computed.",
  pack_count_unverified: "The number of units in the pack is not verified.",
};

type Reason = { readonly code: MetricReasonCode; readonly message: string };

function reasonsFor(o: EngineOutcome, p: Prepared, keys: { numerator: string; denominator: string }, usesNutrient: boolean, usesPrice: boolean): Reason[] {
  const out: Reason[] = [];
  const add = (code: MetricReasonCode, message: string): void => {
    if (!out.some((r) => r.code === code)) out.push({ code, message });
  };
  if (usesNutrient && !p.nutritionUsable) {
    if (p.nutritionPending) add("nutrition_pending", p.nutritionWhy ?? "Nutrition data is still being looked up.");
    else add("no_nutrition_match", p.nutritionWhy ?? "No usable nutrition data.");
  }
  if (usesPrice && p.priceProblem !== null) add("price_unavailable", PRICE_MESSAGES[p.priceProblem]);
  const roleOf = (key: string): "numerator" | "denominator" => (keys.numerator === key ? "numerator" : "denominator");
  switch (o.status) {
    case "computable": break;
    case "zero_denominator": add("zero_denominator", `The ${labelOf(keys.denominator).toLowerCase()} value is zero.`); break;
    case "incompatible_basis": add("incompatible_basis", /mass_volume/.test(o.detail) ? "Weight and volume cannot be combined without the product density." : "The nutrition data does not say what amount it refers to, or the amounts are not comparable."); break;
    case "incomparable_currency": add("incomparable_currency", `Priced in a currency other than ${o.expected}${o.found === "XXX" ? "" : ` (${o.found})`}; not compared (no currency conversion).`); break;
    case "unverifiable": add("unverifiable", "The values could not be verified."); break;
    case "invalid_input": add("invalid_input", "The stored data for this product could not be used."); break;
    case "insufficient_data":
      o.missing.forEach((m, i) => {
        const why = o.reasons[i] ?? "";
        if (m.kind === "price") {
          if (p.priceProblem === null) add("price_unavailable", PRICE_MESSAGES.missing);
          return;
        }
        if (m.kind === "nutrient" && !p.nutritionUsable) return; // no_nutrition_match already says it
        if (PACKAGE_REASONS.has(why)) {
          add("package_quantity_unverified", PACKAGE_MESSAGES[why] ?? "The package quantity is not verified.");
          return;
        }
        const key = m.kind === "nutrient" ? m.nutrient : m.kind === "mass" ? OPERAND_NET_MASS : "net_volume";
        const role = roleOf(key);
        const detail = why.startsWith("datum_") && why !== "datum_missing" ? ` (${why.slice(6)})` : "";
        add(role === "numerator" ? "missing_numerator" : "missing_denominator", `${labelOf(key)} is not reported${detail}.`);
      });
      break;
  }
  if (out.length === 0 && o.status !== "computable") add("invalid_input", "The stored data for this product could not be used.");
  return out;
}

// ---------------------------------------------------------------- M29 label gate

/** Label evidence of one product for the gated route: eligibility candidate, its own label record and that record's rows. */
export interface LabelGateItemInput {
  readonly eligibility: unknown;
  readonly facts: NutritionFacts | null;
  readonly rows: { readonly rows: readonly NutrientRow[] } | null;
}

export interface BuildLabelGatedMetricRankingInput extends BuildMetricRankingInput {
  /** By productId. A product without an entry has no eligibility and is excluded (fail closed). */
  readonly labels: ReadonlyMap<string, LabelGateItemInput>;
}

const GATE_MESSAGES = {
  no_nutrition_match: "No usable Nutrition Facts label was found for this product.",
  no_label_record: "No label nutrition data is stored for this product.",
  unverifiable: "Price metrics need a verified link between the label and a purchasable offer; none exists yet.",
  package_quantity_unverified: "Package quantities read from label images are not verified, so they are not used.",
} as const;

type Gated = { readonly allowed: true; readonly prepared: Prepared } | { readonly allowed: false; readonly prepared: Prepared; readonly reasons: Reason[] };

/**
 * labelGate per item. Allowed: the engine sees ONLY the product's own label record (labelOnlyItem: label_extraction per-serving /
 * per-100 data, no servings per package, no net quantity, no price), every datum 'unverified'. Blocked: the reasons are the gate's
 * codes (existing MetricReasonCode values): not label_usable -> no_nutrition_match (only when the metric needs a nutrient),
 * price operand -> unverifiable, net mass operand -> package_quantity_unverified.
 */
function gateItem(pr: Prepared, label: LabelGateItemInput | undefined, spec: EngineMetricSpec, usesNutrient: boolean): Gated {
  const decision = labelGate(label?.eligibility, spec);
  if (!decision.allowed) {
    const reasons: Reason[] = [];
    const usable = parseEligibility(label?.eligibility)?.state === "label_usable";
    if (usesNutrient && !usable) reasons.push({ code: "no_nutrition_match", message: GATE_MESSAGES.no_nutrition_match });
    if (specUsesPrice(spec)) reasons.push({ code: "unverifiable", message: GATE_MESSAGES.unverifiable });
    if (specUsesPackageQuantity(spec)) reasons.push({ code: "package_quantity_unverified", message: GATE_MESSAGES.package_quantity_unverified });
    if (reasons.length === 0) reasons.push({ code: decision.code, message: GATE_MESSAGES[decision.code] });
    return { allowed: false, prepared: pr, reasons };
  }
  const f = label?.facts ?? null;
  if (f === null || !isObj(f) || f.source !== "label_extraction" || f.sourceRef !== pr.productId) {
    return { allowed: false, prepared: pr, reasons: [{ code: "no_nutrition_match", message: GATE_MESSAGES.no_label_record }] };
  }
  const mb = measurementBasis(f, null, false);
  const sb = f.basisIssue === null && f.basis?.kind === "per_serving" && f.basis.serving?.quantity ? gramsOf(f.basis.serving.quantity) : null;
  const data = rowsToDatums(recordRows(f, label?.rows ?? null), mb, "label_extraction", f.fetchedAt, "unverified").map((d) => plausible(d, sb));
  const engine = labelOnlyItem({ id: pr.productId, data, packaging: pr.engine.packaging, price: null });
  return {
    allowed: true,
    prepared: { ...pr, engine, nutritionUsable: true, nutritionWhy: null, nutritionPending: false, priceProblem: null, priceUsable: false, servingsUnverified: false },
  };
}

// ---------------------------------------------------------------- build

/** Ungated builder (any matched record feeds the engine). The public route uses buildLabelGatedMetricRanking (M29). */
export function buildMetricRanking(input: BuildMetricRankingInput): MetricRankingResponse {
  return buildCore(input, null);
}

/**
 * M29 route builder (E1): every item passes labelGate on its label_evidence first; USDA / OFF / listing matches are ignored
 * entirely. Nutrient-only ratios use basisPolicy same_basis (per-serving ratio within the one label record).
 */
export function buildLabelGatedMetricRanking(input: BuildLabelGatedMetricRankingInput): MetricRankingResponse {
  const labels = isObj(input) && input.labels instanceof Map ? input.labels : new Map<string, LabelGateItemInput>();
  return buildCore(input, labels);
}

function buildCore(input: BuildMetricRankingInput, labels: ReadonlyMap<string, LabelGateItemInput> | null): MetricRankingResponse {
  const numerator = String(input.numerator);
  const denominator = String(input.denominator);
  const direction: MetricDirection = input.direction === "lower_is_better" ? "lower_is_better" : "higher_is_better";
  const limit = Number.isInteger(input.limit) && input.limit >= 1 ? Math.min(input.limit, METRIC_LIMIT_MAX) : METRIC_LIMIT_DEFAULT;
  const currency = String(input.expectedCurrency);
  const keys = { numerator, denominator };
  const valid = OPERAND_SET.has(numerator) && OPERAND_SET.has(denominator) && numerator !== denominator;
  const unit = `${staticUnit(numerator, "numerator", currency)} per ${staticUnit(denominator, "denominator", currency)}`;
  const p = presetFor(numerator, denominator);
  const label = p?.label ?? `${labelOf(numerator)} per ${labelOf(denominator)}`;
  const usesNutrient = isNutrientKey(numerator) || isNutrientKey(denominator);
  const usesPrice = numerator === OPERAND_PRICE || denominator === OPERAND_PRICE;
  const nutrientOnly = isNutrientKey(numerator) && isNutrientKey(denominator);

  const spec: EngineMetricSpec = {
    id: valid ? `${numerator}_per_${denominator}`.slice(0, 64) : "invalid",
    label: label.slice(0, 120),
    numerator: exprOf(numerator, "numerator"),
    denominator: exprOf(denominator, "denominator"),
    direction, basisPolicy: labels !== null && nutrientOnly ? "same_basis" : "per_package_total", currency, requires: { verification: "any" },
  };

  const prepared: Prepared[] = [];
  const blocked: { readonly pr: Prepared; readonly reasons: Reason[] }[] = [];
  const list = Array.isArray(input.items) ? input.items : [];
  for (const it of list) {
    try {
      const pr = prepare(it, { needsPackage: !nutrientOnly, currency, freshness: input.freshness }, input.summarize);
      if (pr === null) continue;
      if (labels === null) {
        prepared.push(pr);
        continue;
      }
      const g = gateItem(pr, labels.get(pr.productId), spec, usesNutrient);
      if (g.allowed) prepared.push(g.prepared);
      else blocked.push({ pr: g.prepared, reasons: g.reasons });
    } catch {
      // unreadable item (no product id / summary): it cannot be shown at all, so it is skipped
    }
  }

  const ranked: MetricItemResult[] = [];
  const unrankable: MetricItemResult[] = [];
  const result = valid ? rank(spec, prepared.map((x) => x.engine)) : { ranked: [], unrankable: prepared.map((x, index) => ({ id: x.productId, index, outcome: { status: "invalid_input", metricId: "invalid", detail: "invalid_metric" } as EngineOutcome })) };
  result.ranked.forEach((e, i) => {
    const pr = prepared[e.index] as Prepared;
    const o = e.outcome as Extract<EngineOutcome, { status: "computable" }>;
    const ops = views(keys, o.operands, pr, currency);
    ranked.push({
      productId: pr.product.productId, product: pr.product, status: "ranked", rank: i + 1, value: o.value, unit,
      verification: weakest(ops.map((v) => v.verification ?? "unverified")), operands: ops, reasons: [],
    });
  });
  for (const e of result.unrankable) {
    const pr = prepared[e.index] as Prepared;
    const o = e.outcome;
    const traces = o.status === "zero_denominator" || o.status === "unverifiable" ? o.operands : null;
    unrankable.push({
      productId: pr.product.productId, product: pr.product, status: "unrankable", rank: null, value: null, unit,
      verification: null, operands: views(keys, traces, pr, currency), reasons: reasonsFor(o, pr, keys, usesNutrient, usesPrice),
    });
  }

  // Gate-blocked items (M29) follow the engine's unrankable items, in input order.
  for (const b of blocked) {
    unrankable.push({
      productId: b.pr.product.productId, product: b.pr.product, status: "unrankable", rank: null, value: null, unit,
      verification: null, operands: views(keys, null, b.pr, currency), reasons: b.reasons,
    });
  }
  const considered = [...prepared, ...blocked.map((b) => b.pr)];

  const notices: { code: MetricNoticeCode; message: string }[] = [];
  if (usesPrice && considered.length > 0 && !considered.some((x) => x.priceUsable && labels === null)) {
    notices.push({
      code: "no_priced_products",
      message: labels !== null
        ? "Price- and package-based rankings for label-derived nutrition are blocked until offer and package linkage is verified."
        : `No product in this search has a usable ${currency} price.`,
    });
  }
  if (usesPrice && unrankable.some((u) => u.reasons.some((r) => r.code === "package_quantity_unverified"))) {
    notices.push({ code: "price_metric_needs_package_quantity", message: "Some products are not ranked because their package quantity is unknown or unverified." });
  }
  if (usesNutrient && unrankable.some((u) => u.reasons.some((r) => r.code === "no_nutrition_match" || r.code === "nutrition_pending" || r.code === "missing_numerator" || r.code === "missing_denominator"))) {
    notices.push({ code: "partial_nutrition", message: "Some products lack the nutrition data this metric needs." });
  }

  return {
    searchId: input.searchId,
    metric: { numerator, denominator, direction, unit, label },
    computedAt: input.computedAt,
    counts: { ranked: ranked.length, unrankable: unrankable.length, total: ranked.length + unrankable.length },
    ranked: ranked.slice(0, limit),
    unrankable: unrankable.slice(0, limit),
    notices,
  };
}
