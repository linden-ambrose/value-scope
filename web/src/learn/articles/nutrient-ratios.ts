import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const nutrientRatios: Article = {
  slug: "nutrient-to-nutrient-ratios",
  title: "Nutrient-to-nutrient ratios, including EPA and DHA",
  description: "How ratios such as magnesium per sodium or EPA per DHA are calculated from one label, how to read their units, and where they mislead.",
  topic: "ratios",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "A nutrient-to-nutrient ratio divides one nutrient on a label by another nutrient on the same label. It answers a narrow question: how much of the first does this label list for each unit of the second?",
  sections: [
    {
      id: "how-it-works",
      title: "How a ratio is calculated",
      blocks: [
        { kind: "p", text: "Take two lines from the same panel, such as magnesium and sodium, and divide the first by the second. Both amounts describe the same serving, so the serving size cancels out. The result does not depend on how big the serving is or how many servings you count." },
        { kind: "example", title: "Magnesium per sodium", steps: [
          "Hypothetical label A: magnesium 200 mg and sodium 5 mg per serving.",
          "200 mg ÷ 5 mg = 40 mg of magnesium per mg of sodium.",
          "Hypothetical label B: magnesium 60 mg and sodium 500 mg per serving.",
          "60 mg ÷ 500 mg = 0.12 mg of magnesium per mg of sodium.",
        ], result: "Label A lists far more magnesium for each milligram of sodium. That is a fact about the two labels, not a judgement about either product." },
        { kind: "p", text: "The protein figure on a label is in grams per serving, which makes it a common top number for ratios such as protein per calorie. A ratio is something ValueScope derives from label values; it is not itself printed on the label." },
      ],
    },
    {
      id: "units",
      title: "Reading the units of a ratio",
      blocks: [
        { kind: "p", text: "The unit of a ratio is the unit of the top number \"per\" the unit of the bottom number. Magnesium per sodium in milligrams is \"mg per mg\". Vitamin D per calcium is usually \"mcg per mg\", because labels list vitamin D in micrograms and calcium in milligrams." },
        { kind: "example", title: "Mixed units", steps: [
          "A hypothetical label lists vitamin D 20 mcg and calcium 600 mg per serving.",
          "20 mcg ÷ 600 mg = about 0.033 mcg per mg.",
          "Converting calcium to micrograms first (600 mg = 600,000 mcg) gives about 0.000033 mcg per mcg.",
        ], result: "Both are the same ratio. Rankings only make sense when every product's ratio is in the same unit, which ValueScope ensures by using one standard unit per nutrient." },
      ],
    },
    {
      id: "direction",
      title: "Higher first or lower first",
      blocks: [
        { kind: "p", text: "A ranking can be sorted with the highest ratio first or the lowest first. Neither direction is \"better\" on its own. Someone looking for more magnesium relative to sodium would read the list from the top; someone looking for the opposite would reverse it. ValueScope lets you choose the order and swap the top and bottom nutrients." },
      ],
    },
    {
      id: "pitfalls",
      title: "Where ratios mislead",
      blocks: [
        { kind: "h3", id: "small-bottom", text: "A tiny bottom number" },
        { kind: "p", text: "Label values are rounded. When the bottom number is very small, a rounding step of a few milligrams can change the ratio a lot. In the example above, if label A's sodium were 4 mg instead of 5 mg, the ratio would jump from 40 to 50 mg per mg." },
        { kind: "h3", id: "zero-bottom", text: "A zero bottom number" },
        { kind: "p", text: "Dividing by zero has no answer. A product whose bottom nutrient is printed as zero cannot be ranked for that ratio, and ValueScope lists it separately with that reason." },
        { kind: "h3", id: "amounts", text: "A ratio hides the amounts" },
        { kind: "p", text: "A ratio of 40 could come from 200 mg over 5 mg or from 4 mg over 0.1 mg. Always look at the two amounts as well. ValueScope shows both operands next to every ratio for that reason." },
      ],
    },
    {
      id: "dv",
      title: "Ratios and % Daily Value",
      blocks: [
        { kind: "p", text: "Daily Values give reference points for many nutrients. FDA lists, for example, protein 50 g, vitamin D 20 mcg, calcium 1,300 mg, iron 18 mg and potassium 4,700 mg. Some supplement ingredients have no Daily Value at all and are marked \"Daily Value Not Established\", so they have no percentage. A nutrient-to-nutrient ratio works from the amounts, not from percentages, so it can be calculated even where no Daily Value exists." },
      ],
    },
    {
      id: "epa-dha",
      title: "EPA and DHA on fish and algae oil labels",
      blocks: [
        { kind: "p", text: "Some fish oil and algae oil supplement labels list EPA and DHA as separate lines, usually in milligrams per serving. Dividing one by the other gives an EPA-per-DHA ratio in mg per mg. Dividing either by the total fat line gives a share of the fat listed, but only after converting both to the same unit, because total fat is usually listed in grams." },
        { kind: "example", title: "EPA per DHA", steps: [
          "Hypothetical label: EPA 650 mg and DHA 450 mg per serving of 2 softgels.",
          "650 mg ÷ 450 mg = about 1.44 mg of EPA per mg of DHA.",
          "Reversed, DHA per EPA is 450 mg ÷ 650 mg = about 0.69 mg per mg.",
          "If the same label lists total fat as 2 g, convert it first: 2 g = 2,000 mg. Then EPA per total fat is 650 mg ÷ 2,000 mg = 0.325, or about 33% of the fat listed.",
        ], result: "The ratio describes the label's proportions. It says nothing about how much of either anyone needs." },
        { kind: "review", text: "No verified source was available for omega-3 definitions, reference amounts or how EPA/DHA content varies between products (the ODS fact sheets returned HTTP 403; m34-sources UNVERIFIED item 2). This section deliberately makes no such claims; owner may add sourced context later." },
      ],
    },
    {
      id: "not-advice",
      title: "Ratios are maths, not recommendations",
      blocks: [
        { kind: "p", text: [
          "A ratio is division on two label figures. It does not say whether a product is healthy, whether you should buy it or how much to take. For questions like those, speak to a qualified professional. To explore ratios yourself, ",
          { href: "/search?num=epa&den=dha", text: "open the search page with EPA per DHA selected" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.dv, SRC.sup, SRC.how],
  related: [
    { href: "/learn/nutrients-per-calorie", text: "Nutrients per calorie" },
    { href: "/learn/vitamin-and-mineral-units", text: "Vitamin and mineral units" },
    { href: "/search", text: "Rank products by a ratio" },
  ],
};
