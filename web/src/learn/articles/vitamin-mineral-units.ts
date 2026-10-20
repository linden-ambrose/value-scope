import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const vitaminMineralUnits: Article = {
  slug: "vitamin-and-mineral-units",
  title: "Vitamin and mineral units: mg, mcg, RAE, DFE and IU",
  description: "What the units on vitamin and mineral lines mean, why some are equivalents rather than plain weights, and how to compare them safely.",
  topic: "units",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "Vitamin and mineral amounts are tiny, so labels use small units, and a few vitamins use special \"equivalent\" units. Mixing them up is one of the easiest ways to misread a label by a factor of a thousand.",
  sections: [
    {
      id: "key",
      title: "The units you will see",
      blocks: [
        { kind: "p", text: "FDA's Daily Value page includes a key to the units used on Nutrition Facts and Supplement Facts labels. The common ones are:" },
        { kind: "table", caption: "Units in FDA's Daily Value key", head: ["Unit", "Meaning"], rows: [
          ["g", "grams"],
          ["mg", "milligrams (one thousandth of a gram)"],
          ["mcg", "micrograms (one thousandth of a milligram)"],
          ["mcg RAE", "micrograms of retinol activity equivalents (vitamin A)"],
          ["mcg DFE", "micrograms of dietary folate equivalents (folate)"],
          ["mg NE", "milligrams of niacin equivalents (niacin)"],
          ["IU", "international units"],
        ] },
        { kind: "p", text: "The plain mass units are related by factors of 1,000: 1 g = 1,000 mg and 1 mg = 1,000 mcg. Supplement panels use the same units as nutrition labels; FDA's supplement guide says the units must match those set for nutrition labeling and gives vitamin C in milligrams as an example." },
      ],
    },
    {
      id: "equivalents",
      title: "Equivalent units are not plain weights",
      blocks: [
        { kind: "p", text: "Units such as mcg RAE, mcg DFE and mg NE express an amount as an equivalent of a reference form of the vitamin. They look like micrograms or milligrams, but they are not simply the weight of what is in the product. Two labels can only be compared directly on these lines when both use the same equivalent unit." },
        { kind: "p", text: "International units (IU) are a different kind of measure again, listed separately in FDA's key. Do not compare an IU figure with a figure in mcg or mg without a conversion you have checked." },
        { kind: "review", text: "How IU converts to mcg (including whether one factor applies to every vitamin), specific factors such as for vitamin D, and any statement about IU on older labels are UNVERIFIED (ODS blocked; m34-sources A7 and UNVERIFIED item 2). They are deliberately omitted." },
      ],
    },
    {
      id: "daily-values",
      title: "Daily Values come in these units too",
      blocks: [
        { kind: "p", text: "Each Daily Value is stated in the nutrient's own unit. Examples from FDA's Daily Value page:" },
        { kind: "table", caption: "Selected Daily Values", head: ["Nutrient", "Daily Value"], rows: [
          ["Vitamin D", "20 mcg"],
          ["Folate", "400 mcg DFE"],
          ["Vitamin A", "900 mcg RAE"],
          ["Calcium", "1,300 mg"],
          ["Iron", "18 mg"],
          ["Potassium", "4,700 mg"],
        ] },
        { kind: "p", text: "These are reference amounts used to calculate % Daily Value on labels. They are listed here to show the units, not as intake advice." },
      ],
    },
    {
      id: "worked",
      title: "Worked examples",
      blocks: [
        { kind: "example", title: "Same amount, different units", steps: [
          "Hypothetical label A lists zinc as 0.008 g; label B lists zinc as 8 mg.",
          "0.008 g × 1,000 = 8 mg.",
        ], result: "The two labels state the same amount. Comparing 0.008 with 8 without converting would be off by a factor of 1,000." },
        { kind: "example", title: "Percent Daily Value from an amount", steps: [
          "A hypothetical label lists vitamin D 10 mcg per serving.",
          "The Daily Value is 20 mcg.",
          "10 mcg ÷ 20 mcg = 0.5, which is 50% DV.",
        ], result: "The units must match before dividing; 10 mcg ÷ 20 mg would be wrong by a factor of 1,000." },
        { kind: "example", title: "A ratio across two units", steps: [
          "A hypothetical label lists vitamin D 20 mcg and calcium 600 mg per serving.",
          "Vitamin D per calcium: 20 mcg ÷ 600 mg = about 0.033 mcg per mg.",
        ], result: "The unit \"mcg per mg\" is part of the answer. A different product's ratio is only comparable if it is expressed in the same unit." },
      ],
    },
    {
      id: "valuescope",
      title: "How ValueScope handles units",
      blocks: [
        { kind: "ul", items: [
          "Each tracked nutrient has one standard unit, shown in the nutrient list (for example mg for magnesium).",
          "Plain mass units read from a label are converted to that standard unit, so 0.008 g and 8 mg become the same value.",
          "IU values are never converted. A vitamin line given only in IU is treated as unusable for ranking rather than guessed.",
          "Ratios are always shown with their unit, such as \"mg per mg\" or \"mcg per mg\".",
        ] },
        { kind: "p", text: [
          "Every value read from a label photo remains unverified. If a unit looks odd, check the physical label. More in ",
          { href: "/learn/how-valuescope-reads-labels", text: "how ValueScope reads labels" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.dv, SRC.sup],
  related: [
    { href: "/learn/how-to-read-a-supplement-facts-label", text: "How to read a Supplement Facts label" },
    { href: "/learn/nutrient-to-nutrient-ratios", text: "Nutrient-to-nutrient ratios" },
    { href: "/search?num=vitamin_d&den=calcium", text: "Try vitamin D per calcium" },
  ],
};
