// PRIVATE PREVIEW ONLY (vite build --mode preview). Entirely SYNTHETIC products: invented names, invented label values, no
// prices, no images, no marketplace identifiers. Never imported by the public entry (see vite.config.ts and the bundle test).
// Each product is expressed as the worker's own engine inputs so the preview ranks through the real domain engine.
import type { NutrientAmounts, NutrientBasis } from "@valuescope/contracts";
import { NUTRIENT_REGISTRY } from "../../../worker/src/domain/measures";

export const PREVIEW_SEARCH_ID = "srch_PREVIEWsynthetic0001";
export const PREVIEW_BRAND = "Synthetic Preview Co.";

export type PreviewLabel =
  | { readonly kind: "usable"; readonly basis: NutrientBasis; readonly rows: Readonly<Record<string, number | "unavailable" | "invalid">>; readonly warnings?: readonly string[] }
  | { readonly kind: "unusable"; readonly reasons: readonly string[] }
  | { readonly kind: "database_only"; readonly amounts: Partial<NutrientAmounts> };

export interface PreviewProduct {
  readonly code: string; // 10 chars [A-Z0-9], used only inside a synthetic product id
  readonly title: string;
  readonly label: PreviewLabel;
}

const serving = (grams: number, householdText: string): NutrientBasis =>
  ({ kind: "per_serving", serving: { quantity: { value: grams, unit: "g" }, householdText, piecesPerServing: null } });

/** Synthetic catalogue. Names say "Synthetic sample" so nothing reads as a real listing. */
export const PREVIEW_PRODUCTS: readonly PreviewProduct[] = [
  { code: "SYNTH00001", title: "Synthetic sample: magnesium glycinate capsules", label: { kind: "usable", basis: serving(1.4, "2 capsules"), rows: { magnesium: 200, sodium: 5, calcium: 20 } } },
  { code: "SYNTH00002", title: "Synthetic sample: electrolyte drink mix", label: { kind: "usable", basis: serving(7, "1 stick"), rows: { sodium: 500, potassium: 200, magnesium: 60, energy: 10, carbohydrate: 2, sugar: 0 } } },
  { code: "SYNTH00003", title: "Synthetic sample: vitamin D3 + K2 softgels", label: { kind: "usable", basis: serving(0.5, "1 softgel"), rows: { vitamin_d: 50, vitamin_k: 90, calcium: 0 } } },
  { code: "SYNTH00004", title: "Synthetic sample: calcium with vitamin D tablets", label: { kind: "usable", basis: serving(2, "2 tablets"), rows: { calcium: 600, vitamin_d: 20, magnesium: 50, sodium: 10 } } },
  { code: "SYNTH00005", title: "Synthetic sample: fish oil softgels", label: { kind: "usable", basis: serving(2, "2 softgels"), rows: { epa: 650, dha: 450, fat: 2, energy: 20, cholesterol: 10 }, warnings: ["variant_discrepancy:flavor"] } },
  { code: "SYNTH00006", title: "Synthetic sample: algae omega-3 softgels", label: { kind: "usable", basis: serving(1.5, "2 softgels"), rows: { epa: 150, dha: 300, fat: 1.5, energy: 15, sodium: "unavailable" } } },
  { code: "SYNTH00007", title: "Synthetic sample: whey protein powder", label: { kind: "usable", basis: serving(30, "1 scoop"), rows: { protein: 24, energy: 120, fat: 1.5, carbohydrate: 3, sugar: 2, sodium: 130, calcium: 120, potassium: 160 } } },
  { code: "SYNTH00008", title: "Synthetic sample: pea protein powder", label: { kind: "usable", basis: serving(33, "1 scoop"), rows: { protein: 21, energy: 130, fat: 2.5, carbohydrate: 4, fiber: 1, sodium: 330, iron: 6, magnesium: "invalid" } } },
  { code: "SYNTH00009", title: "Synthetic sample: pumpkin seeds", label: { kind: "usable", basis: { kind: "per_100g" }, rows: { protein: 30, energy: 560, magnesium: 550, zinc: 7.6, fat: 49, fiber: 6, sodium: 18 } } },
  { code: "SYNTH00010", title: "Synthetic sample: greens powder (label unreadable)", label: { kind: "unusable", reasons: ["ocr_low_confidence"] } },
  { code: "SYNTH00011", title: "Synthetic sample: oat bar (database record only)", label: { kind: "database_only", amounts: { proteinG: 4, caloriesKcal: 190, sodiumMg: 95 } } },
];

export const previewProductId = (p: PreviewProduct): string => `asin:US:${p.code}`;

export function canonicalUnit(key: string): "g" | "mg" | "ug" | "kcal" | null {
  const info = (NUTRIENT_REGISTRY as Record<string, { canonicalUnit: string } | undefined>)[key];
  const u = info?.canonicalUnit;
  return u === "g" || u === "mg" || u === "ug" || u === "kcal" ? u : null;
}
