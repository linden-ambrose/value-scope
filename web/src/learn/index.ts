// Learn catalogue: the 10 editorial-draft articles, grouped by topic. Pure data (read by vite.config.ts for the sitemap).
import type { Article, TopicId } from "./types.ts";
import { nutritionFactsLabel } from "./articles/nutrition-facts-label.ts";
import { supplementFactsLabel } from "./articles/supplement-facts-label.ts";
import { servingSizes } from "./articles/serving-sizes.ts";
import { nutrientsPerCalorie } from "./articles/nutrients-per-calorie.ts";
import { nutrientRatios } from "./articles/nutrient-ratios.ts";
import { missingData } from "./articles/missing-data.ts";
import { vitaminMineralUnits } from "./articles/vitamin-mineral-units.ts";
import { supplementForms } from "./articles/supplement-forms.ts";
import { packageQuantity } from "./articles/package-quantity.ts";
import { howValueScopeReadsLabels } from "./articles/how-valuescope-reads-labels.ts";

export type { Article } from "./types.ts";

export const ARTICLES: readonly Article[] = [
  nutritionFactsLabel, supplementFactsLabel, servingSizes, nutrientsPerCalorie, nutrientRatios, packageQuantity,
  missingData, vitaminMineralUnits, supplementForms, howValueScopeReadsLabels,
];

export const TOPICS: readonly { readonly id: TopicId; readonly title: string; readonly blurb: string }[] = [
  { id: "labels", title: "Reading labels", blurb: "What the panels on foods and supplements show, line by line." },
  { id: "ratios", title: "Comparing with ratios", blurb: "The arithmetic behind per-calorie, nutrient-to-nutrient and price comparisons." },
  { id: "units", title: "Units and data quality", blurb: "Units, product forms and why a missing value is not a zero." },
  { id: "valuescope", title: "How ValueScope works", blurb: "How label photos become rankings, and the limits of that process." },
];

export const ARTICLE_SLUGS: ReadonlySet<string> = new Set(ARTICLES.map((a) => a.slug));
export const articlePath = (slug: string): string => `/learn/${slug}`;
export function getArticle(slug: string): Article | undefined {
  return ARTICLES.find((a) => a.slug === slug);
}
