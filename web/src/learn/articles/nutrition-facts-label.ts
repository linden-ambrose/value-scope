import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const nutritionFactsLabel: Article = {
  slug: "how-to-read-a-nutrition-facts-label",
  title: "How to read a Nutrition Facts label",
  description: "A plain guide to the Nutrition Facts panel: serving information, calories, nutrient amounts, % Daily Value and the 5/20 guide.",
  topic: "labels",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "The Nutrition Facts panel packs a lot into a small box. Reading it in a fixed order makes it easier to compare two products without being misled by serving sizes or percentages.",
  sections: [
    {
      id: "start-with-servings",
      title: "Start with the serving information",
      blocks: [
        { kind: "p", text: "The U.S. Food and Drug Administration (FDA) suggests looking first at two numbers near the top of the panel: the number of servings in the package (servings per container) and the serving size. Every other number on the label describes one serving, so these two lines set the scale for everything below them." },
        { kind: "p", text: "The serving size is shown as a common household measure that suits the food, such as a cup, a piece or a scoop, followed by the same amount in metric units in brackets. FDA's labeling guide gives \"1/2 cup (112 g)\" as an example of that format." },
        { kind: "p", text: "If two products have different serving sizes, their per-serving numbers are not directly comparable. A cereal with a 30 g serving and one with a 55 g serving can look very different per serving even when the food inside is similar. The article on serving sizes walks through how to put them on the same footing." },
      ],
    },
    {
      id: "calories",
      title: "Calories",
      blocks: [
        { kind: "p", text: "FDA describes calories as a measure of how much energy you get from a serving of the food. The figure is per serving: if you eat two servings, you get twice the calories shown." },
        { kind: "p", text: "Calorie figures on labels are rounded. Under the rounding rules described in FDA's labeling guide, values of 50 calories or less are rounded to the nearest 5 calories, and values above 50 are rounded to the nearest 10. So a label that says 120 calories is a rounded figure, not a precise measurement." },
      ],
    },
    {
      id: "nutrient-lines",
      title: "Nutrient amounts and their units",
      blocks: [
        { kind: "p", text: "Below calories, each line names a nutrient and gives an amount per serving. Fat, carbohydrate and protein are given in grams (g). Sodium, calcium, iron and potassium are given in milligrams (mg) and vitamin D in micrograms (mcg); other vitamins and minerals use mg or mcg. Always read the unit next to the number: 5 mg and 5 g differ by a factor of 1,000." },
        { kind: "p", text: "These amounts are rounded too. For example, FDA's guide explains that protein can be expressed to the nearest whole gram, or the label can state \"less than 1 gram\". A small amount on a label is therefore an approximation, and a printed 0 g can mean \"a little, below the rounding threshold\"." },
      ],
    },
    {
      id: "daily-value",
      title: "Percent Daily Value (%DV)",
      blocks: [
        { kind: "p", text: "Many lines also show a percentage. FDA defines the % Daily Value as the percentage of the Daily Value for each nutrient in a serving of the food. The Daily Values are reference amounts. For example, the Daily Value for protein for adults and children 4 years and older is 50 grams." },
        { kind: "h3", id: "five-twenty", text: "The 5/20 guide" },
        { kind: "p", text: "FDA offers a quick way to read the percentages: 5% DV or less of a nutrient per serving is considered low, and 20% DV or more per serving is considered high. This is a reading aid for the label. It says whether a serving contains a little or a lot of a nutrient relative to the reference amount; it does not say whether that is right for you." },
        { kind: "h3", id: "two-thousand", text: "The 2,000-calorie reference" },
        { kind: "p", text: "FDA states that 2,000 calories a day is used as a general guide for nutrition advice, and the %DV figures are based on it. The standard footnote reads, in part, \"2,000 calories a day is used for general nutrition advice.\" Some formats, such as the simplified format, do not require that footnote." },
        { kind: "example", title: "Turning grams into %DV (simplified)", steps: [
          "Suppose a hypothetical label lists 10 g of protein per serving.",
          "The protein Daily Value is 50 g.",
          "10 g divided by 50 g is 0.2, which is 20% DV.",
        ], result: "By the 5/20 guide, 20% DV of protein per serving reads as \"high\" for that nutrient. This is a simplified calculation from the rounded label amount; it shows the idea, not how a manufacturer must calculate the printed percentage. It is a description of the label, not a recommendation." },
      ],
    },
    {
      id: "whole-package",
      title: "Dual columns and whole packages",
      blocks: [
        { kind: "p", text: "Some packages carry a dual-column label. FDA explains that these let you see how many calories and nutrients you would get if you ate or drank the whole package at once, next to the per-serving figures." },
        { kind: "example", title: "Per serving versus per package", steps: [
          "A hypothetical snack bag says: servings per container 2; calories per serving 150 kcal.",
          "Eating the whole bag means 2 servings.",
          "2 × 150 kcal = 300 kcal for the bag.",
        ], result: "The label number (150 kcal) is not wrong; it simply describes one serving, not the bag." },
      ],
    },
    {
      id: "order",
      title: "A reading order you can reuse",
      blocks: [
        { kind: "ol", items: [
          "Servings per container and serving size, including the metric amount.",
          "Calories per serving, remembering they are rounded.",
          "The nutrient lines you care about, with their units.",
          "% Daily Value, read with the 5/20 guide as \"low\" or \"high\" for that serving.",
          "Any second column for the whole package.",
        ] },
      ],
    },
    {
      id: "valuescope",
      title: "How ValueScope uses this panel",
      blocks: [
        { kind: "p", text: [
          "ValueScope reads the nutrient lines from a photo of this panel and divides one nutrient by another from the same label, on that label's own basis (per serving, per 100 g or per 100 ml). Because both numbers describe the same serving, the serving size cancels out of the ratio. A ratio is arithmetic, not advice. ",
          { href: "/methodology", text: "Read the methodology" },
          " for the full rules.",
        ] },
      ],
    },
  ],
  sources: [SRC.how, SRC.flg, SRC.dv, SRC.cal, SRC.serv, SRC.cfr1019],
  related: [
    { href: "/learn/serving-sizes-and-servings-per-container", text: "Serving sizes and servings per container" },
    { href: "/learn/missing-data-is-not-zero", text: "Missing data is not zero" },
    { href: "/methodology", text: "ValueScope methodology" },
  ],
};
