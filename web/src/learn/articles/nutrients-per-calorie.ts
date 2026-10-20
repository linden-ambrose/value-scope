import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const nutrientsPerCalorie: Article = {
  slug: "nutrients-per-calorie",
  title: "Nutrients per calorie: what the ratio means",
  description: "How a nutrient-per-calorie ratio is calculated from a label, why it ignores serving size, and how calorie rounding and zero calories affect it.",
  topic: "ratios",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "A \"per calorie\" figure divides a nutrient by the calories in the same serving. It is a way to compare how much of one nutrient a label lists for each unit of energy, and it has a few quirks worth understanding.",
  sections: [
    {
      id: "what-it-is",
      title: "What \"per calorie\" means",
      blocks: [
        { kind: "p", text: "On a Nutrition Facts label, calories are the total energy you get from all sources in one serving, as FDA puts it. A nutrient-per-calorie ratio takes a nutrient amount from the same label and divides it by that calorie figure." },
        { kind: "example", title: "Protein per calorie", steps: [
          "A hypothetical label lists protein 24 g and 120 kcal per serving.",
          "24 g ÷ 120 kcal = 0.2 g of protein per kcal.",
          "Multiplying by 100 gives the same figure per 100 kcal: 20 g per 100 kcal.",
        ], result: "0.2 g per kcal and 20 g per 100 kcal are the same ratio written two ways." },
        { kind: "p", text: "Writing the ratio per 100 kcal is often easier to read than a small decimal, but it does not change the ranking order." },
      ],
    },
    {
      id: "servings",
      title: "Why the number of servings does not matter",
      blocks: [
        { kind: "p", text: "FDA reminds readers that if you eat two servings, you get two times the calories shown on the label. The nutrient amounts double as well. Because both parts of the ratio scale together, the ratio stays the same however many servings you count. That is why a per-calorie comparison does not depend on how a manufacturer chose its serving size." },
      ],
    },
    {
      id: "rounding",
      title: "Rounding and small numbers",
      blocks: [
        { kind: "p", text: "Calorie figures on labels are rounded. FDA's labeling guide describes rounding to the nearest 5 calories for values of 50 calories or less, and to the nearest 10 above 50. Nutrient amounts are rounded too. This matters most when the calorie figure is small." },
        { kind: "example", title: "How rounding moves a ratio", steps: [
          "A hypothetical label shows 10 kcal and 1 g of protein per serving.",
          "With rounding to the nearest 5 calories, a printed 10 kcal could describe a true value between about 7.5 kcal and 12.5 kcal.",
          "1 g ÷ 7.5 kcal is about 0.13 g per kcal; 1 g ÷ 12.5 kcal is 0.08 g per kcal.",
        ], result: "The printed ratio is 0.1 g per kcal, but the label alone cannot tell you where in that range the product really sits. Small denominators make ratios sensitive to rounding." },
        { kind: "p", text: "The protein figure is rounded as well, so the true range can be wider than this example shows. Treat close rankings between low-calorie products with extra caution." },
      ],
    },
    {
      id: "zero",
      title: "Zero-calorie products",
      blocks: [
        { kind: "p", text: "FDA's guide explains that foods with less than 5 calories meet the definition of \"calorie free\", and their calories may be expressed as zero. A ratio with zero on the bottom cannot be calculated: dividing by zero has no answer." },
        { kind: "p", text: "ValueScope does not turn that into a huge number or a top rank. A product whose bottom value is zero is listed as \"could not be ranked\" with the reason that the bottom figure is zero." },
      ],
    },
    {
      id: "where-calories-come-from",
      title: "Where calories come from",
      blocks: [
        { kind: "p", text: "FDA's labeling guide mentions an optional label footnote stating that fat, carbohydrate and protein furnish 9, 4 and 4 calories per gram respectively, and it cites a specific factor of 7.07 calories per gram for alcohol. These are general conversion factors. They are not values declared for a particular product, and the calorie figure on a label is not necessarily the sum of those factors times the grams shown." },
        { kind: "review", text: "The exact current calorie calculation methods in 21 CFR 101.9 were not read from a verified source (m34-sources UNVERIFIED item 1). Owner to confirm before adding any detail about how manufacturers calculate calories." },
        { kind: "p", text: "Because both the calories and the gram amounts are rounded, you cannot reliably work backwards from a label's calories to exact grams of fat, carbohydrate or protein." },
      ],
    },
    {
      id: "reading",
      title: "Reading a per-calorie ranking",
      blocks: [
        { kind: "ul", items: [
          "A higher nutrient-per-calorie value means the label lists more of that nutrient for each calorie. Whether you want higher or lower depends on your own goal, which is why ValueScope lets you reverse the order.",
          "A per-calorie ratio says nothing about the total amount you eat, the price or the other nutrients in the product.",
          "Ratios are arithmetic on label figures. They are not recommendations and not medical or dietary advice.",
        ] },
        { kind: "p", text: [
          "You can try it on the ",
          { href: "/search?num=protein&den=energy", text: "search page with protein per calorie selected" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.cal, SRC.flg, SRC.how],
  related: [
    { href: "/learn/nutrient-to-nutrient-ratios", text: "Nutrient-to-nutrient ratios" },
    { href: "/learn/missing-data-is-not-zero", text: "Missing data is not zero" },
    { href: "/methodology", text: "ValueScope methodology" },
  ],
};
