import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const servingSizes: Article = {
  slug: "serving-sizes-and-servings-per-container",
  title: "Serving sizes and servings per container",
  description: "Why serving sizes differ between products, what servings per container means, and how to compare labels with different servings.",
  topic: "labels",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "Two labels can describe very different amounts of food under the same word: \"serving\". Understanding where the serving size comes from is the first step to a fair comparison.",
  sections: [
    {
      id: "what-it-means",
      title: "What a serving size is (and is not)",
      blocks: [
        { kind: "p", text: "FDA explains that serving sizes must be based on the amount of food people typically consume, not on how much anyone should eat. A serving size on a label is a reference point for the numbers on that label. It is not a portion recommendation." },
        { kind: "p", text: "For packaged foods, FDA's labeling guide tells manufacturers to determine the serving size for a multi-serving product using a reference amount for the product category, abbreviated RACC. Products in the same category therefore tend to have similar serving sizes, but different categories can differ a lot, and two products can still list different serving sizes." },
        { kind: "review", text: "The RACC definition text itself was not read from a verified source (m34-sources UNVERIFIED item 5). The article avoids expanding the acronym; owner to confirm." },
      ],
    },
    {
      id: "how-written",
      title: "How the serving size is written",
      blocks: [
        { kind: "p", text: "The serving size appears as a common household measure appropriate to the food, followed by the equivalent metric quantity in brackets. FDA's guide uses \"1/2 cup (112 g)\" as an example. The household measure helps you picture the amount; the metric figure is the one to use when you compare products." },
        { kind: "p", text: "Supplements work slightly differently. When there is no recommended amount, FDA's supplement labeling guide says the serving is one unit, such as a tablet, capsule, packet or teaspoonful." },
      ],
    },
    {
      id: "servings-per-container",
      title: "Servings per container",
      blocks: [
        { kind: "p", text: "Servings per container tells you how many of those servings the package holds. A few cases are worth knowing:" },
        { kind: "ul", items: [
          "Single-serving containers may leave out the servings per container line entirely, according to FDA's guide.",
          "Some packages with variable contents may list servings per container as \"varied\".",
          "Servings per container and the net quantity of the package (its weight, volume or count) are separate declarations. One does not replace the other.",
        ] },
      ],
    },
    {
      id: "dual-column",
      title: "Dual-column labels",
      blocks: [
        { kind: "p", text: "Some packages show two columns: one per serving and one for the whole package. FDA explains that these dual-column labels let you know how many calories and nutrients you would get if you ate or drank the whole package at once. FDA's guide also notes that the second column does not have to repeat the serving size and servings per container." },
      ],
    },
    {
      id: "comparing",
      title: "Comparing products with different serving sizes",
      blocks: [
        { kind: "p", text: "When serving sizes differ, per-serving amounts can point in the opposite direction from per-gram amounts. Converting to a common basis, such as per 100 g, removes the serving size from the comparison." },
        { kind: "example", title: "Per serving versus per 100 g", steps: [
          "Hypothetical product A: serving 30 g; protein 20 g per serving.",
          "Hypothetical product B: serving 45 g; protein 25 g per serving.",
          "Per serving, B lists more protein: 25 g against 20 g.",
          "Per 100 g, A is 20 g ÷ 30 g × 100 = about 66.7 g, and B is 25 g ÷ 45 g × 100 = about 55.6 g.",
        ], result: "A has more protein per gram of product; B has more per serving because its serving is larger. Both statements are true." },
        { kind: "h3", id: "ratio-cancels", text: "Why a nutrient-to-nutrient ratio avoids the problem" },
        { kind: "p", text: "If you divide one nutrient by another from the same label, the serving size cancels out. Protein per calorie is the same whether you use one serving, two servings or 100 g, because both numbers scale together." },
        { kind: "example", title: "The serving cancels", steps: [
          "A hypothetical label lists 20 g protein and 160 kcal per serving.",
          "Protein per calorie: 20 g ÷ 160 kcal = 0.125 g per kcal.",
          "Two servings: 40 g ÷ 320 kcal = 0.125 g per kcal.",
        ], result: "The ratio does not change with the number of servings." },
      ],
    },
    {
      id: "valuescope",
      title: "What ValueScope does with servings",
      blocks: [
        { kind: "p", text: [
          "ValueScope ranks by ratios of two nutrients from the same label, on that label's own basis, so serving sizes never need converting between products. It does not calculate whole-package totals from label photos, because package quantities read that way are not verified. A per-serving label is used only when its serving is stated as a weight, a volume or a count of units. More detail is in ",
          { href: "/methodology", text: "the methodology" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.serv, SRC.flg, SRC.sup],
  related: [
    { href: "/learn/nutrients-per-calorie", text: "Nutrients per calorie" },
    { href: "/learn/package-quantity-and-price-comparison", text: "Package quantity and price comparison" },
    { href: "/search", text: "Rank products by a ratio" },
  ],
};
