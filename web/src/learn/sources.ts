// The ONLY external URLs articles may cite (docs/m34-sources.md, accessed 2026-10-20). Tests check every article source is here.
import type { Source } from "./types.ts";

export const SRC = {
  flg: { title: "A Food Labeling Guide (guidance)", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/files/food/published/Food-Labeling-Guide-(PDF).pdf" },
  how: { title: "How to Understand and Use the Nutrition Facts Label", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/how-understand-and-use-nutrition-facts-label" },
  cal: { title: "Calories on the Nutrition Facts Label", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/calories-nutrition-facts-label" },
  serv: { title: "Serving Size on the Nutrition Facts Label", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/serving-size-nutrition-facts-label" },
  dv: { title: "Daily Value on the Nutrition and Supplement Facts Labels", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/nutrition-facts-label/daily-value-nutrition-and-supplement-facts-labels" },
  sup: { title: "Dietary Supplement Labeling Guide: Chapter IV. Nutrition Labeling", publisher: "U.S. Food and Drug Administration", url: "https://www.fda.gov/food/dietary-supplements-guidance-documents-regulatory-information/dietary-supplement-labeling-guide-chapter-iv-nutrition-labeling" },
  cfr1017: { title: "21 CFR 101.7 Declaration of net quantity of contents", publisher: "U.S. Government Publishing Office / Office of the Federal Register (eCFR)", url: "https://www.ecfr.gov/current/title-21/chapter-I/subchapter-B/part-101/subpart-A/section-101.7" },
  cfr1019: { title: "21 CFR 101.9 Nutrition labeling of food", publisher: "U.S. Government Publishing Office / Office of the Federal Register (eCFR)", url: "https://www.ecfr.gov/current/title-21/chapter-I/subchapter-B/part-101/subpart-A/section-101.9" },
  cfr10136: { title: "21 CFR 101.36 Nutrition labeling of dietary supplements", publisher: "U.S. Government Publishing Office / Office of the Federal Register (eCFR)", url: "https://www.ecfr.gov/current/title-21/chapter-I/subchapter-B/part-101/subpart-C/section-101.36" },
} as const satisfies Record<string, Source>;

export const ALLOWED_SOURCE_URLS: ReadonlySet<string> = new Set(Object.values(SRC).map((s) => s.url));
