// Open Food Facts NutritionProvider. docs/nutrition-normalization.md section 5.2.
// ONE basis per product, chosen by the domain selector (selectOffNutrition: *_100g preferred, else *_serving, else unknown); never mixed.
import type { Gtin14, NutritionFacts, NutritionId } from "@valuescope/contracts";
import type { CallBudget, NutritionCandidate, NutritionProvider, NutritionQuery, ProviderResult, ProviderSignal } from "../../internal/providers";
import { normalizeGtin } from "../../domain/gtin";
import { selectOffNutrition } from "../../domain/nutrition";
import type { HttpClient } from "../http-types";
import { mapOffNutriments } from "./nutrient-map";
import type { OffBasisSuffix } from "./nutrient-map";
import { toObservations } from "./usda";
import {
  aborted, classifyStatus, cleanText, DEFAULT_TTL_MS, fail, hasAnyAmount, isRecord, MAX_ITEMS_PER_RESPONSE, MAX_RESPONSE_BYTES,
  parseJson, REQUEST_TIMEOUT_MS, sanitiseAmounts, toEpoch, trimGtin,
} from "./common";

export const OFF_BASE_URL = "https://world.openfoodfacts.org";
const FIELDS = "code,product_name,brands,nutriments,serving_quantity,serving_size,quantity,product_quantity_unit";

export interface OffProviderOptions {
  readonly http: HttpClient;
  /** Identifying User-Agent required by OFF; composition root supplies the contact. Not a secret. */
  readonly userAgent: string;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

const SOLID = new Set(["g", "kg", "mg", "oz", "lb", "lbs"]);
const LIQUID = new Set(["ml", "cl", "dl", "l", "fl oz", "floz"]);

/** solid/liquid from product_quantity_unit, else from the unit words of `quantity`; conflicting or absent => unknown. */
export function offProductState(unit: unknown, quantity: unknown): "solid" | "liquid" | "unknown" {
  const classify = (u: string): "solid" | "liquid" | null => {
    const w = u.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
    return SOLID.has(w) ? "solid" : LIQUID.has(w) ? "liquid" : null;
  };
  if (typeof unit === "string") {
    const c = classify(unit);
    if (c !== null) return c;
  }
  if (typeof quantity !== "string") return "unknown";
  const kinds = new Set<string>();
  for (const m of quantity.matchAll(/\d\s*(fl\.?\s*oz|ml|cl|dl|kg|mg|lbs?|oz|g|l)\b/gi)) {
    const c = classify(m[1] ?? "");
    if (c !== null) kinds.add(c);
  }
  if (kinds.size !== 1) return "unknown";
  return kinds.has("liquid") ? "liquid" : "solid";
}

export interface OffRecord {
  readonly code: string;
  readonly facts: Omit<NutritionFacts, "fetchedAt" | "expiresAt">;
  readonly brand: string | null;
}

/** Strictly validate one OFF product object. Unusable shapes, absurd values or no nutrient values => null. */
export function parseOffProduct(p: unknown): OffRecord | null {
  if (!isRecord(p)) return null;
  const code = typeof p["code"] === "string" ? p["code"].trim() : null;
  if (code === null || !/^[0-9]{8,14}$/.test(code)) return null;
  if (!isRecord(p["nutriments"])) return null;
  const sel = selectOffNutrition(p["nutriments"], {
    productState: offProductState(p["product_quantity_unit"], p["quantity"]),
    servingQuantity: p["serving_quantity"],
    servingSizeText: cleanText(p["serving_size"], 100),
  });
  const amounts = sanitiseAmounts(sel.amounts, sel.basis?.kind === "per_100g" || sel.basis?.kind === "per_100ml");
  if (amounts === null || !hasAnyAmount(amounts)) return null;
  const g = normalizeGtin(code);
  const brand = cleanText(p["brands"]);
  const suffix = offNutrientSuffix(sel.basis);
  return {
    code,
    brand,
    facts: {
      nutritionId: `open_food_facts:${code}` as NutritionId,
      source: "open_food_facts",
      sourceRef: code,
      basis: sel.basis,
      basisIssue: sel.basisIssue,
      amounts,
      servingsPerPackage: null,
      name: cleanText(p["product_name"]),
      brand,
      gtin: g.ok ? g.gtin : null,
      ...(suffix === null ? {} : { nutrients: toObservations(mapOffNutriments(p["nutriments"], { nutritionId: `open_food_facts:${code}` }, suffix)) }),
    },
  };
}

/**
 * M15: the OFF key suffix of the LEGACY-selected basis (never chooseOffBasisSuffix, which may pick another basis):
 * per_100g / per_100ml => '_100g', per_serving => '_serving', no basis => null (no observations). Deliberate: when the legacy
 * selector yields basis unknown (e.g. no usable protein/serving path and no legacy *_100g key, or the solid/liquid state is
 * unknown), NO observations are attached: facts.basis stays null and facts.amounts stay the bare-key values, so attaching
 * per-100 rows would put two bases in one record. (Mineral water with legacy-mapped *_100g keys and a known state gets a 100 g/ml basis.)
 */
export function offNutrientSuffix(basis: NutritionFacts["basis"]): Exclude<OffBasisSuffix, ""> | null {
  if (basis === null) return null;
  if (basis.kind === "per_100g" || basis.kind === "per_100ml") return "_100g";
  if (basis.kind === "per_serving") return "_serving";
  return null;
}

export function parseOffProductResponse(body: string): readonly OffRecord[] | null {
  const j = parseJson(body);
  if (!j.ok || !isRecord(j.value)) return null;
  if (j.value["status"] === 0) return [];
  if (j.value["status"] !== 1 || !("product" in j.value)) return null;
  const r = parseOffProduct(j.value["product"]);
  return r === null ? [] : [r];
}

export function parseOffSearchResponse(body: string): readonly OffRecord[] | null {
  const j = parseJson(body);
  if (!j.ok || !isRecord(j.value) || !Array.isArray(j.value["products"])) return null;
  const out: OffRecord[] = [];
  for (const p of j.value["products"].slice(0, MAX_ITEMS_PER_RESPONSE)) {
    const r = parseOffProduct(p);
    if (r !== null) out.push(r);
  }
  return out;
}

function toCandidate(r: OffRecord, wanted: readonly Gtin14[], at: number, ttl: number): NutritionCandidate {
  const facts: NutritionFacts = { ...r.facts, fetchedAt: toEpoch(at), expiresAt: toEpoch(at + ttl) };
  return { facts, candidateName: facts.name, candidateBrand: facts.brand, gtinMatch: facts.gtin !== null && wanted.includes(facts.gtin) };
}

export function createOffProvider(o: OffProviderOptions): NutritionProvider {
  const now = o.now ?? (() => Date.now());
  const ttl = o.ttlMs ?? DEFAULT_TTL_MS;

  const get = async (
    path: string,
    parse: (body: string) => readonly OffRecord[] | null,
    notFoundIsEmpty: boolean,
    signal: ProviderSignal,
  ): Promise<ProviderResult<readonly OffRecord[]>> => {
    const res = await o.http.request(
      { method: "GET", url: `${OFF_BASE_URL}${path}`, headers: { "user-agent": o.userAgent, accept: "application/json" }, timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: MAX_RESPONSE_BYTES },
      signal,
    );
    if (!res.ok) return res;
    if (notFoundIsEmpty && res.value.status === 404) return { ok: true, value: [] };
    const bad = classifyStatus(res.value);
    if (bad !== null) return { ok: false, error: bad };
    const recs = parse(res.value.body);
    if (recs === null) return fail("invalid_payload", "off_payload_invalid");
    return { ok: true, value: recs };
  };

  return {
    source: "open_food_facts",
    async lookup(query: NutritionQuery, budget: CallBudget, signal: ProviderSignal): Promise<ProviderResult<readonly NutritionCandidate[]>> {
      if (aborted(signal)) return fail("transient", "aborted");
      const collected: OffRecord[] = [];
      let denied = false;
      let calls = 0;
      const matched = (): boolean => collected.some((r) => r.facts.gtin !== null && query.gtins.includes(r.facts.gtin));
      const title = cleanText([query.brand, query.title].filter((x): x is string => typeof x === "string").join(" "));

      const steps: { path: string; parse: (b: string) => readonly OffRecord[] | null; nf: boolean; isTitle: boolean }[] = query.gtins.slice(0, 2).map((g) => ({
        path: `/api/v2/product/${trimGtin(g, 13)}.json?fields=${FIELDS}`,
        parse: parseOffProductResponse,
        nf: true,
        isTitle: false,
      }));
      if (title !== null) {
        steps.push({
          path: `/cgi/search.pl?search_terms=${encodeURIComponent(title)}&search_simple=1&action=process&json=1&page_size=20&fields=${FIELDS}`,
          parse: parseOffSearchResponse,
          nf: false,
          isTitle: true,
        });
      }
      for (const s of steps) {
        if (s.isTitle && matched()) break;
        if (aborted(signal)) return fail("transient", "aborted");
        if (!(await budget.reserve(1))) {
          denied = true;
          break;
        }
        calls++;
        const r = await get(s.path, s.parse, s.nf, signal);
        if (!r.ok) {
          if (collected.length === 0) return r;
          break;
        }
        collected.push(...r.value);
        if (!s.isTitle && matched()) break;
      }
      if (calls === 0 && denied) return fail("rate_limited", "call_budget_exhausted");
      const seen = new Set<string>();
      const at = now();
      const out: NutritionCandidate[] = [];
      for (const r of collected) {
        if (seen.has(r.code)) continue;
        seen.add(r.code);
        out.push(toCandidate(r, query.gtins, at, ttl));
      }
      return { ok: true, value: out };
    },
  };
}
