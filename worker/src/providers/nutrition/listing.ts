// listing_embedded NutritionProvider. docs/nutrition-normalization.md section 5.3 and data-contracts.md section 8.
// Reads the ALREADY-INGESTED nutrition_records row through an injected reader: no network, no call budget.
// The seller's panel is never verified and never a barcode match: gtinMatch is always false and facts.gtin is always null.
// Free text is parsed with unit-anchored extraction only: a macro segment holding a SECOND numeric token is ambiguous and the
// whole panel is refused (no facts); the first number of a sentence is never taken.
import type { NutrientAmounts, NutrientBasis, NutritionFacts, NutritionId, ProductId, ServingSize } from "@valuescope/contracts";
import type { CallBudget, NutritionCandidate, NutritionProvider, NutritionQuery, ProviderResult, ProviderSignal } from "../../internal/providers";
import { parseAmount, US_HINT } from "../../domain/number";
import { isMassUnit, isVolumeUnit, parseUnit } from "../../domain/units";
import { aborted, cleanText, DEFAULT_TTL_MS, fail, hasAnyAmount, NO_AMOUNTS, sanitiseAmounts, toEpoch } from "./common";

export interface ListingNutritionRow {
  /** Structured panel already stored for the product (nutrition_records, source listing_embedded). */
  readonly facts: NutritionFacts | null;
  /** Raw free-text panel from the listing, when no structured facts exist. */
  readonly panelText: string | null;
}
export interface ListingNutritionReader {
  read(productId: ProductId, signal: ProviderSignal): Promise<ListingNutritionRow | null>;
}

export interface ListingProviderOptions {
  readonly reader: ListingNutritionReader;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

// ---------------------------------------------------------------- unit-anchored text extraction

const NUM = "(\\d[\\d.,]*|\\.\\d+)";
const NOT_PREFIX = "(?<!(?:saturated|trans|polyunsaturated|monounsaturated|added|net|sat\\.?)\\s)";

interface FieldSpec {
  readonly key: keyof NutrientAmounts;
  readonly label: RegExp; // label present anywhere in the segment (global: false)
  readonly value: RegExp; // label immediately followed by NUM and a unit word
  readonly target: "g" | "mg" | "kcal";
}
const mk = (key: keyof NutrientAmounts, words: string, target: FieldSpec["target"]): FieldSpec => {
  const w = `${NOT_PREFIX}\\b(?:total\\s+|dietary\\s+)?(?:${words})\\b`;
  return { key, label: new RegExp(w, "i"), value: new RegExp(`${w}\\s*:?\\s*${NUM}\\s*([a-z\\u00b5\\u03bc]*)`, "i"), target };
};
const FIELD_SPECS: readonly FieldSpec[] = [
  mk("caloriesKcal", "calories|energy|cal", "kcal"),
  mk("proteinG", "protein", "g"),
  mk("fatG", "fat", "g"),
  mk("carbsG", "carbohydrates?|carbs", "g"),
  mk("fiberG", "fib(?:er|re)", "g"),
  mk("sugarG", "sugars?", "g"),
  mk("sodiumMg", "sodium", "mg"),
];

const SPLIT = /[\n\r;|•]+|(?<!\d),|,(?!\d)/;
const PERCENT = /\d[\d.,]*\s*%/g;
const TOKEN = /\d[\d.,]*|\.\d+/g;

const tokensOf = (segment: string): string[] => segment.replace(PERCENT, " ").match(TOKEN) ?? [];

function mass(value: number, unit: string, target: "g" | "mg"): number | null {
  const u = unit.toLowerCase();
  let g: number;
  if (u === "g" || u === "gm" || u === "gram" || u === "grams") g = value;
  else if (u === "mg") g = value / 1000;
  else if (u === "mcg" || u === "µg" || u === "μg") g = value / 1e6;
  else return null; // no unit, oz, kj, ... : not anchored to a mass unit
  return target === "g" ? g : g * 1000;
}

export interface ExtractedPanel {
  readonly basis: NutrientBasis | null;
  readonly basisIssue: "mixed" | "unknown" | null;
  readonly amounts: NutrientAmounts;
  readonly servingsPerPackage: number | null;
}

/** Returns null when the text is ambiguous, conflicting, absurd or carries fewer than 2 of {calories, protein, carbs, fat}. */
export function extractListingPanel(text: string): ExtractedPanel | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 4000) return null;
  const segments = text.split(SPLIT).map((s) => s.trim()).filter((s) => s !== "");
  if (segments.length === 0 || segments.length > 100) return null;

  const found: { -readonly [K in keyof NutrientAmounts]: number | null } = { ...NO_AMOUNTS };
  for (const seg of segments) {
    const labelled = FIELD_SPECS.filter((f) => f.label.test(seg));
    if (labelled.length === 0) continue;
    if (tokensOf(seg).length > 1) return null; // a second numeric token: ambiguous, never take the first
    if (/<|\bless\s+than\b/i.test(seg)) continue; // an upper bound is not a value
    for (const f of labelled) {
      const m = f.value.exec(seg);
      if (m === null) continue;
      const n = parseAmount(m[1], US_HINT);
      if (!n.ok) continue;
      const unit = m[2] ?? "";
      let v: number | null;
      if (f.target === "kcal") {
        const u = unit.toLowerCase();
        // Unit-less energy is trusted only when the label itself is "calories"/"cal" directly before the number.
        const labelled = u === "" && /\b(?:calories|cal)\s*:?\s*\d/i.test(seg);
        v = u === "kcal" || u === "cal" || u === "calories" || labelled ? n.value : null;
      }
      else v = mass(n.value, unit, f.target);
      if (v === null) continue;
      const prev = found[f.key];
      if (prev !== null && prev !== v) return null; // conflicting statements of one nutrient
      found[f.key] = v;
    }
  }
  let amounts = sanitiseAmounts(found, false);
  if (amounts === null) return null;
  const useful = [amounts.caloriesKcal, amounts.proteinG, amounts.carbsG, amounts.fatG].filter((v) => v !== null).length;
  if (useful < 2) return null;

  // Servings per container (structured count) and its segment are excluded from basis detection.
  let servingsPerPackage: number | null = null;
  const rest: string[] = [];
  for (const seg of segments) {
    if (/\bservings?\s+per\s+(?:container|package)\b/i.test(seg)) {
      const t = tokensOf(seg);
      if (t.length === 1) {
        const n = parseAmount(t[0], US_HINT);
        if (n.ok && n.value > 0 && n.value <= 1000) servingsPerPackage = n.value;
      }
    } else rest.push(seg);
  }

  const phrases = new Set<"per_serving" | "per_100g" | "per_100ml" | "per_package">();
  for (const seg of rest) {
    if (/\bper\s+serving\b|%\s*daily\s+value|\bdaily\s+value\b/i.test(seg)) phrases.add("per_serving");
    if (/\bper\s*100\s*g(?:rams?)?\b/i.test(seg)) phrases.add("per_100g");
    if (/\bper\s*100\s*ml\b/i.test(seg)) phrases.add("per_100ml");
    if (/\bper\s+(?:container|package)\b/i.test(seg)) phrases.add("per_package");
  }
  if (/%/.test(text) && /daily\s+value|%\s*dv\b/i.test(text)) phrases.add("per_serving");
  if (phrases.size === 1 && (phrases.has("per_100g") || phrases.has("per_100ml"))) {
    amounts = sanitiseAmounts(amounts, true); // per 100 g/ml values above 1000 g are absurd
    if (amounts === null) return null;
  }
  if (phrases.size > 1) return { basis: null, basisIssue: "mixed", amounts, servingsPerPackage };
  const only = [...phrases][0];
  if (only === undefined) return { basis: null, basisIssue: "unknown", amounts, servingsPerPackage };
  if (only !== "per_serving") return { basis: { kind: only }, basisIssue: null, amounts, servingsPerPackage };

  let serving: ServingSize = { quantity: null, householdText: null, piecesPerServing: null };
  for (const seg of rest) {
    const m = /^\s*serving\s+size\s*:?\s*(.*)$/i.exec(seg);
    if (m === null) continue;
    const body = m[1] ?? "";
    const household = cleanText(body, 80);
    let quantity: ServingSize["quantity"] = null;
    const q = /^[^\d]*(\d[\d.,]*)\s*([a-z]+(?:\s+oz)?)\.?\s*$/i.exec(body.replace(PERCENT, " "));
    if (q !== null && tokensOf(body).length === 1) {
      const n = parseAmount(q[1], US_HINT);
      const unit = parseUnit(q[2] ?? "");
      if (n.ok && n.value > 0 && unit !== null && (isMassUnit(unit) || isVolumeUnit(unit))) quantity = { value: n.value, unit };
    }
    serving = { quantity, householdText: household, piecesPerServing: null };
    break;
  }
  return { basis: { kind: "per_serving", serving }, basisIssue: null, amounts, servingsPerPackage };
}

// ---------------------------------------------------------------- provider

/** Re-validate a stored row: forces the source, drops the GTIN, makes missing explicit, keeps basis XOR basisIssue. */
function revalidateStored(f: NutritionFacts, productId: ProductId): NutritionFacts | null {
  if (f.source !== "listing_embedded") return null;
  const amounts = sanitiseAmounts(f.amounts, f.basis?.kind === "per_100g" || f.basis?.kind === "per_100ml");
  if (amounts === null || !hasAnyAmount(amounts)) return null;
  const basis = f.basisIssue === null ? f.basis : null;
  const basisIssue = basis === null ? (f.basisIssue ?? "unknown") : null;
  const spp = typeof f.servingsPerPackage === "number" && Number.isFinite(f.servingsPerPackage) && f.servingsPerPackage > 0 ? f.servingsPerPackage : null;
  return {
    ...f,
    nutritionId: `listing_embedded:${productId}` as NutritionId,
    sourceRef: productId,
    basis,
    basisIssue,
    amounts,
    servingsPerPackage: spp,
    gtin: null,
  };
}

export function createListingProvider(o: ListingProviderOptions): NutritionProvider {
  const now = o.now ?? (() => Date.now());
  const ttl = o.ttlMs ?? DEFAULT_TTL_MS;
  return {
    source: "listing_embedded",
    async lookup(query: NutritionQuery, _budget: CallBudget, signal: ProviderSignal): Promise<ProviderResult<readonly NutritionCandidate[]>> {
      if (aborted(signal)) return fail("transient", "aborted");
      let row: ListingNutritionRow | null;
      try {
        row = await o.reader.read(query.productId, signal);
      } catch {
        return fail("transient", "reader_failed");
      }
      if (row === null) return { ok: true, value: [] };
      let facts: NutritionFacts | null = null;
      if (row.facts !== null) facts = revalidateStored(row.facts, query.productId);
      else if (row.panelText !== null) {
        const p = extractListingPanel(row.panelText);
        if (p !== null) {
          const at = now();
          facts = {
            nutritionId: `listing_embedded:${query.productId}` as NutritionId,
            source: "listing_embedded",
            sourceRef: query.productId,
            basis: p.basis,
            basisIssue: p.basisIssue,
            amounts: p.amounts,
            servingsPerPackage: p.servingsPerPackage,
            name: null,
            brand: null,
            gtin: null,
            fetchedAt: toEpoch(at),
            expiresAt: toEpoch(at + ttl),
          };
        }
      }
      if (facts === null) return { ok: true, value: [] };
      return { ok: true, value: [{ facts, candidateName: facts.name, candidateBrand: facts.brand, gtinMatch: false }] };
    },
  };
}
