// USDA FoodData Central (branded) NutritionProvider. docs/nutrition-normalization.md section 5.1.
// Basis comes ONLY from servingSizeUnit (g/grm => per_100g, ml/mlt => per_100ml, else basisIssue 'unknown').
// Network only through the injected HttpClient; the API key comes from an injected opaque getter (never env, never logged).
import type { Gtin14, NutrientAmounts, NutrientObservation, NutritionFacts, NutritionId } from "@valuescope/contracts";
import type { CallBudget, NutritionCandidate, NutritionProvider, NutritionQuery, ProviderResult, ProviderSignal } from "../../internal/providers";
import { normalizeGtin } from "../../domain/gtin";
import { assertNoDemoKey } from "../config";
import { convertQuantity, parseUnit } from "../../domain/units";
import type { HttpClient } from "../http-types";
import type { NutrientRow } from "../../internal/nutrient-rows";
import { mapUsdaLabelNutrients, mapUsdaNutrients } from "./nutrient-map";
import {
  aborted, classifyStatus, cleanText, DEFAULT_TTL_MS, fail, hasAnyAmount, isRecord, MAX_ITEMS_PER_RESPONSE, MAX_NUTRIENT_ENTRIES,
  MAX_RESPONSE_BYTES, NO_AMOUNTS, parseJson, REQUEST_TIMEOUT_MS, sanitiseAmounts, toEpoch, trimGtin,
} from "./common";

export const USDA_SEARCH_URL = "https://api.nal.usda.gov/fdc/v1/foods/search";

export const USDA_DETAIL_URL = "https://api.nal.usda.gov/fdc/v1/food";

export interface UsdaProviderOptions {
  readonly http: HttpClient;
  /** Opaque secret getter (Worker secret binding wired at the composition root). null/empty/demo key (assertNoDemoKey) => refused before any request. */
  readonly getApiKey: () => string | null;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

export interface UsdaFood {
  readonly fdcId: number;
  /** Valid ISO publishedDate, else null (an invalid or absent value is "undated", never replaced by modifiedDate here). */
  readonly published: string | null;
  /** Valid ISO modifiedDate, else null. Only compared between records that both lack a valid publishedDate. */
  readonly modified: string | null;
  readonly facts: Omit<NutritionFacts, "fetchedAt" | "expiresAt">;
  readonly brand: string | null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isoDate = (v: unknown): string | null => (typeof v === "string" && ISO_DATE.test(v.trim()) ? v.trim() : null);

const CAL_IDS = [1008, 2047, 2048] as const;
const NUTRIENT_IDS = { proteinG: [1003], fatG: [1004], carbsG: [1005], fiberG: [1079], sugarG: [2000, 1063], sodiumMg: [1093] } as const;

/** Convert a USDA mass amount to grams or milligrams. Units are converted only within the mass kind; anything else is missing. */
function massTo(value: number, unitName: unknown, target: "g" | "mg"): number | null {
  if (value === 0) return massTo(1, unitName, target) === null ? null : 0; // Quantity needs > 0: validate the unit, keep verified zero
  if (typeof unitName !== "string") return null;
  const u = unitName.trim().toLowerCase();
  let grams: number;
  if (u === "ug" || u === "mcg" || u === "µg" || u === "μg") grams = value / 1e6;
  else {
    const unit = parseUnit(u);
    if (unit === null || (unit !== "g" && unit !== "mg" && unit !== "kg")) return null;
    const c = convertQuantity({ value, unit }, "g");
    if (!c.ok) return null;
    grams = c.quantity.value;
  }
  const out = target === "g" ? grams : grams * 1000;
  return Number.isFinite(out) ? out : null;
}

function amountsFrom(nutrients: unknown): NutrientAmounts {
  if (!Array.isArray(nutrients)) return NO_AMOUNTS;
  const entries = nutrients.slice(0, MAX_NUTRIENT_ENTRIES).filter(isRecord);
  const find = (ids: readonly number[]): Record<string, unknown> | null =>
    entries.find((e) => typeof e["nutrientId"] === "number" && ids.includes(e["nutrientId"])) ?? null; // first in array order wins
  const raw = (e: Record<string, unknown> | null): number | null => {
    if (e === null) return null;
    const v = typeof e["value"] === "number" ? e["value"] : e["amount"];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const mass = (ids: readonly number[], target: "g" | "mg"): number | null => {
    const e = find(ids);
    const v = raw(e);
    return e === null || v === null ? null : massTo(v, e["unitName"], target);
  };
  const calE = find(CAL_IDS);
  const calV = raw(calE);
  const kcal = calE !== null && calV !== null && typeof calE["unitName"] === "string" && calE["unitName"].trim().toLowerCase() === "kcal" ? calV : null;
  return {
    proteinG: mass(NUTRIENT_IDS.proteinG, "g"),
    caloriesKcal: kcal,
    fatG: mass(NUTRIENT_IDS.fatG, "g"),
    carbsG: mass(NUTRIENT_IDS.carbsG, "g"),
    fiberG: mass(NUTRIENT_IDS.fiberG, "g"),
    sugarG: mass(NUTRIENT_IDS.sugarG, "g"),
    sodiumMg: mass(NUTRIENT_IDS.sodiumMg, "mg"),
  };
}

/** Strictly validate one food entry. Unknown shapes, absurd magnitudes or no usable nutrient => null (never a guess). */
export function parseUsdaFood(food: unknown): UsdaFood | null {
  return parseUsdaEntry(food, false);
}

/**
 * M16: USDA reference data (dataType 'Foundation' | 'SR Legacy') is documented per 100 g and carries no servingSize; the
 * basis is per_100g ONLY when dataType says so explicitly (a missing/other dataType is rejected). Not used by the Branded-only
 * search provider; for demos and fixtures. Everything else is the same strict parser.
 */
export function parseUsdaReferenceFood(food: unknown): UsdaFood | null {
  return parseUsdaEntry(food, true);
}

function parseUsdaEntry(food: unknown, reference: boolean): UsdaFood | null {
  if (!isRecord(food)) return null;
  const id = food["fdcId"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (reference) {
    if (food["dataType"] !== "Foundation" && food["dataType"] !== "SR Legacy") return null;
  } else if (food["dataType"] !== undefined && food["dataType"] !== "Branded") return null;
  const unit = typeof food["servingSizeUnit"] === "string" ? food["servingSizeUnit"].trim().toLowerCase() : null;
  const kind = reference ? "per_100g" : unit === "g" || unit === "grm" ? "per_100g" : unit === "ml" || unit === "mlt" ? "per_100ml" : null;
  const amounts = sanitiseAmounts(amountsFrom(food["foodNutrients"]), true);
  if (amounts === null || !hasAnyAmount(amounts)) return null;
  const g = normalizeGtin(typeof food["gtinUpc"] === "string" || typeof food["gtinUpc"] === "number" ? food["gtinUpc"] : null);
  const brand = cleanText(food["brandName"]) ?? cleanText(food["brandOwner"]);
  return {
    fdcId: id,
    published: isoDate(food["publishedDate"]),
    modified: isoDate(food["modifiedDate"]),
    brand,
    facts: {
      nutritionId: `usda_fdc:${id}` as NutritionId,
      source: "usda_fdc",
      sourceRef: String(id),
      basis: kind === null ? null : { kind },
      basisIssue: kind === null ? "unknown" : null,
      amounts,
      servingsPerPackage: null, // never inferred from USDA search records
      name: cleanText(food["description"]),
      brand,
      gtin: g.ok ? g.gtin : null,
      // M15: every mapped nutrient on the SAME basis as `amounts` (USDA branded values are per 100 g / 100 ml, the
      // servingSizeUnit rule above). Unknown basis => no observations at all (the key is omitted, never a guessed basis).
      ...(kind === null ? {} : { nutrients: toObservations(mapUsdaNutrients(food["foodNutrients"], { nutritionId: `usda_fdc:${id}` })) }),
    },
  };
}

/** NutrientRow -> NutrientObservation (drops the record id; the observation lives inside its NutritionFacts). */
export function toObservations(rows: readonly NutrientRow[]): NutrientObservation[] {
  return rows.map((r) => ({
    nutrientKey: r.nutrientKey, state: r.state, amount: r.amount, unit: r.unit, sourceNutrientId: r.sourceNutrientId,
    originalName: r.originalName, originalValue: r.originalValue, originalUnit: r.originalUnit, qualifier: r.qualifier, note: r.note,
  }));
}

export function parseUsdaFoods(body: string): readonly UsdaFood[] | null {
  const j = parseJson(body);
  if (!j.ok || !isRecord(j.value) || !Array.isArray(j.value["foods"])) return null;
  const out: UsdaFood[] = [];
  for (const f of j.value["foods"].slice(0, MAX_ITEMS_PER_RESPONSE)) {
    const p = parseUsdaFood(f);
    if (p !== null) out.push(p);
  }
  return out;
}

/**
 * True when `a` should replace `b`, comparing like with like: publishedDate vs publishedDate when both are validly dated;
 * a validly published record beats one without; when neither has a valid publishedDate, modifiedDate the same way;
 * remaining ties go to the highest fdcId.
 */
function newer(a: UsdaFood, b: UsdaFood): boolean {
  if (a.published !== null && b.published !== null && a.published !== b.published) return a.published > b.published;
  if ((a.published === null) !== (b.published === null)) return a.published !== null;
  if (a.published === null) {
    if (a.modified !== null && b.modified !== null && a.modified !== b.modified) return a.modified > b.modified;
    if ((a.modified === null) !== (b.modified === null)) return a.modified !== null;
  }
  return a.fdcId > b.fdcId;
}

/** One record per fdcId and per valid GTIN (newest publishedDate, fallback modifiedDate, then highest fdcId). Order is stable. */
export function dedupeUsdaFoods(foods: readonly UsdaFood[]): readonly UsdaFood[] {
  const byKey = new Map<string, UsdaFood>();
  const order: string[] = [];
  for (const f of foods) {
    const key = f.facts.gtin !== null ? `g:${f.facts.gtin}` : `i:${f.fdcId}`;
    const cur = byKey.get(key);
    if (cur === undefined) {
      byKey.set(key, f);
      order.push(key);
    } else if (newer(f, cur)) byKey.set(key, f);
  }
  return order.map((k) => byKey.get(k) as UsdaFood);
}

function toCandidate(f: UsdaFood, wanted: readonly Gtin14[], fetchedAt: number, ttlMs: number): NutritionCandidate {
  const facts: NutritionFacts = { ...f.facts, fetchedAt: toEpoch(fetchedAt), expiresAt: toEpoch(fetchedAt + ttlMs) };
  return { facts, candidateName: facts.name, candidateBrand: facts.brand, gtinMatch: facts.gtin !== null && wanted.includes(facts.gtin) };
}

const basisKindOf = (unit: unknown): "per_100g" | "per_100ml" | null => {
  const u = typeof unit === "string" ? unit.trim().toLowerCase() : "";
  return u === "g" || u === "grm" ? "per_100g" : u === "ml" || u === "mlt" ? "per_100ml" : null;
};

const LEGACY_FIELD_KEYS: readonly (readonly [keyof NutrientAmounts, string])[] = [
  ["proteinG", "protein"], ["caloriesKcal", "energy"], ["fatG", "fat"], ["carbsG", "carbohydrate"],
  ["fiberG", "fiber"], ["sugarG", "sugar"], ["sodiumMg", "sodium"],
];

/** Per-100 plausibility with the sanitiseAmounts limits (g 1000, kcal 5000, mg 1e7); ug 1e10; always < 1e300 (present rows also need > 0, checked by the caller). */
function plausiblePer100(amount: number, unit: string | null): boolean {
  const max = unit === "g" ? 1000 : unit === "kcal" ? 5000 : unit === "mg" ? 10_000_000 : unit === "ug" ? 1e10 : 0;
  return amount >= 0 && amount <= max && amount < 1e300;
}

/** M17: true when the record has no usable basis or no protein, so the (single) detail request is worth its call. */
export function needsUsdaDetail(f: UsdaFood): boolean {
  if (f.facts.basis === null) return true;
  const hasProtein = (f.facts.nutrients ?? []).some((n) => n.nutrientKey === "protein"); // any state: the key is taken either way
  return !hasProtein && f.facts.amounts.proteinG === null;
}

/**
 * M17 pure gap-fill (docs/m17-plan.md). `detailBody` is the raw /v1/food/{fdcId} response for `food`. Returns the enriched
 * food, or null when the detail is not acceptable or adds nothing (the caller then keeps `food` unchanged). Accepts the detail
 * only when fdcId, dataType 'Branded' and the normalised gtinUpc match. Label values (per serving) are converted to the record
 * basis as label * 100 / servingSize at FULL precision (no rounding), only when servingSize is finite > 0 and its unit kind
 * equals the record basis kind. Label rows only ADD nutrient keys absent from the search rows; legacy amounts are untouched.
 */
export function gapFillUsdaFood(food: UsdaFood, detailBody: string): UsdaFood | null {
  const j = parseJson(detailBody);
  if (!j.ok || !isRecord(j.value)) return null;
  const d = j.value;
  if (d["fdcId"] !== food.fdcId || d["dataType"] !== "Branded") return null;
  const g = normalizeGtin(typeof d["gtinUpc"] === "string" || typeof d["gtinUpc"] === "number" ? d["gtinUpc"] : null);
  if (!g.ok || food.facts.gtin === null || g.gtin !== food.facts.gtin) return null;
  const detailKind = basisKindOf(d["servingSizeUnit"]);
  if (detailKind === null) return null; // unit missing/unknown: no basis and no label value
  if (food.facts.basis !== null && food.facts.basis.kind !== detailKind) return null;
  const basisSet = food.facts.basis === null;

  const size = d["servingSize"];
  const existing = food.facts.nutrients ?? [];
  const taken = new Set<string>(existing.map((n) => n.nutrientKey));
  // A basis-unknown record has no search rows, but its legacy amounts are real search data: those keys are taken too
  // (mirrors LEGACY_KEYS in domain/metric-ranking.ts, which the metric reader merges the same way).
  if (basisSet) for (const [field, key] of LEGACY_FIELD_KEYS) if (food.facts.amounts[field] !== null) taken.add(key);
  const added: NutrientObservation[] = [];
  if (typeof size === "number" && Number.isFinite(size) && size > 0) {
    const rows = mapUsdaLabelNutrients(d["labelNutrients"], { nutritionId: food.facts.nutritionId, basis: "per_serving", servingSize: size });
    for (const r of rows) {
      if (r.state === "unmapped" || taken.has(r.nutrientKey)) continue;
      if (r.state === "present" || r.state === "zero") {
        const amount = r.state === "zero" ? 0 : ((r.amount as number) * 100) / size;
        if (!Number.isFinite(amount)) continue;
        // a 'present' label value must stay > 0 after conversion (IEEE underflow to 0 would fail persistence for the whole record)
        if (!plausiblePer100(amount, r.unit) || (r.state === "present" && !(amount > 0))) {
          added.push(...toObservations([{ ...r, state: "invalid", amount: null, unit: null, qualifier: null, note: "label_converted_implausible" }]));
        } else added.push(...toObservations([{ ...r, amount, qualifier: "approximate", note: "label_per_serving_converted" }]));
      } else added.push(...toObservations([r]));
      taken.add(r.nutrientKey);
    }
  }
  if (!basisSet && added.length === 0) return null;
  return {
    ...food,
    facts: {
      ...food.facts,
      ...(basisSet ? { basis: { kind: detailKind }, basisIssue: null } : {}),
      ...(basisSet || added.length > 0 ? { nutrients: [...existing, ...added] } : {}),
    },
  };
}

export function createUsdaProvider(o: UsdaProviderOptions): NutritionProvider {
  const now = o.now ?? (() => Date.now());
  const ttl = o.ttlMs ?? DEFAULT_TTL_MS;

  const searchOnce = async (text: string, key: string, signal: ProviderSignal): Promise<ProviderResult<readonly UsdaFood[]>> => {
    const res = await o.http.request(
      {
        method: "POST",
        url: USDA_SEARCH_URL,
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify({ query: text, dataType: ["Branded"], pageSize: 20 }),
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      },
      signal,
    );
    if (!res.ok) return res;
    const bad = classifyStatus(res.value);
    if (bad !== null) return { ok: false, error: bad };
    const foods = parseUsdaFoods(res.value.body);
    if (foods === null) return fail("invalid_payload", "usda_payload_invalid");
    return { ok: true, value: foods };
  };

  /** Detail body, or null on ANY failure (never retried, never an error for the lookup). The key goes only in the header. */
  const reserveSafe = async (budget: CallBudget): Promise<boolean> => {
    try {
      return await budget.reserve(1);
    } catch {
      return false; // a throwing counter is a denial: the lookup keeps its search candidates
    }
  };

  const detailOnce = async (fdcId: number, key: string, signal: ProviderSignal): Promise<string | null> => {
    try {
      const res = await o.http.request(
        {
          method: "GET",
          url: `${USDA_DETAIL_URL}/${fdcId}?format=full`,
          headers: { "x-api-key": key },
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxResponseBytes: MAX_RESPONSE_BYTES,
        },
        signal,
      );
      if (!res.ok || classifyStatus(res.value) !== null) return null;
      return res.value.body;
    } catch {
      return null;
    }
  };

  return {
    source: "usda_fdc",
    async lookup(query: NutritionQuery, budget: CallBudget, signal: ProviderSignal): Promise<ProviderResult<readonly NutritionCandidate[]>> {
      const key = o.getApiKey();
      if (typeof key !== "string" || key.trim() === "") return fail("permanent", "usda_key_unavailable");
      try {
        assertNoDemoKey(key); // the demo-key literal lives only in providers/config.ts
      } catch {
        return fail("permanent", "usda_key_unavailable");
      }
      if (aborted(signal)) return fail("transient", "aborted");

      const gtinQueries = query.gtins.slice(0, 2).map((g) => trimGtin(g, 12));
      const title = cleanText([query.brand, query.title].filter((x): x is string => typeof x === "string").join(" "));
      const collected: UsdaFood[] = [];
      let denied = false;
      let calls = 0;
      const run = async (text: string): Promise<ProviderResult<readonly UsdaFood[]> | null> => {
        if (aborted(signal)) return fail("transient", "aborted");
        if (!(await budget.reserve(1))) {
          denied = true;
          return null;
        }
        calls++;
        return searchOnce(text, key, signal);
      };
      const matched = (): boolean => dedupeUsdaFoods(collected).some((f) => f.facts.gtin !== null && query.gtins.includes(f.facts.gtin));

      const texts = [...gtinQueries];
      for (let i = 0; i < texts.length + 1; i++) {
        let text: string | null;
        if (i < texts.length) text = texts[i] ?? null;
        else text = !matched() && title !== null ? title : null; // title search only when no exact GTIN record was found
        if (text === null) continue;
        const r = await run(text);
        if (r === null) break;
        if (!r.ok) {
          // Conservative: an upstream error is reported as the error even when an earlier query returned a valid empty
          // result (an unanswered fallback is not a proven "no match"); the caller retries.
          if (collected.length === 0) return r;
          break; // keep the valid candidates already collected
        }
        collected.push(...r.value);
        if (i < texts.length && matched()) {
          // an exact-GTIN record is in hand: skip remaining GTIN queries and the title search
          break;
        }
      }
      if (calls === 0 && denied) return fail("rate_limited", "call_budget_exhausted");
      let foods = dedupeUsdaFoods(collected);
      // M17 bounded gap-fill: one detail request, only for the first exact-GTIN match that lacks a basis or protein.
      const target = foods.find((f) => f.facts.gtin !== null && query.gtins.includes(f.facts.gtin));
      if (target !== undefined && needsUsdaDetail(target) && !aborted(signal) && (await reserveSafe(budget))) {
        const detail = await detailOnce(target.fdcId, key, signal);
        const filled = detail === null ? null : gapFillUsdaFood(target, detail);
        if (filled !== null) foods = foods.map((f) => (f === target ? filled : f));
      }
      const at = now();
      return { ok: true, value: foods.map((f) => toCandidate(f, query.gtins, at, ttl)) };
    },
  };
}
