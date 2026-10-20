// The ONLY external URLs articles may cite (docs/m34-sources.md, accessed 2026-10-20). Tests check every article source is here.
import type { Source } from "./types.ts";

export const SRC = {
  flg: { title: "A Food Labeling Guide (guidance)", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/files/food/published/Food-Labeling-Guide-(PDF).pdf" },
  how: { title: "How to Understand and Use the Nutrition Facts Label", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/how-understand-and-use-nutrition-facts-label" },
  cal: { title: "Calories on the Nutrition Facts Label", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/calories-nutrition-facts-label" },
  serv: { title: "Serving Size on the Nutrition Facts Label", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/serving-size-nutrition-facts-label" },
  dv: { title: "Daily Value on the Nutrition and Supplement Facts Labels", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/daily-value-nutrition-and-supplement-facts-labels" },
  sup: { title: "Dietary Supplement Labeling Guide: Chapter IV. Nutrition Labeling", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/dietary-supplements-guidance-documents-regulatory-information/dietary-supplement-labeling-guide-chapter-iv-nutrition-labeling" },
} as const satisfies Record<string, Source>;

export const ALLOWED_SOURCE_URLS: ReadonlySet<string> = new Set(Object.values(SRC).map((s) => s.url));
