import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const missingData: Article = {
  slug: "missing-data-is-not-zero",
  title: "Missing data is not zero",
  description: "Why a nutrient that is absent or unreadable on a label is not the same as zero, how label rounding creates zeros, and how ValueScope handles both.",
  topic: "units",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "When a number is not there, it is tempting to read it as zero. On food and supplement labels that is often wrong, and treating missing values as zero can turn a comparison upside down.",
  sections: [
    {
      id: "printed-zero",
      title: "A printed zero is a rounded number",
      blocks: [
        { kind: "p", text: "Labels round small amounts down to zero. FDA's labeling guide gives the example of fat: because it is present at a level below 0.5 g, the level of fat is expressed as 0 g. Calories work similarly: under the guide, foods with less than 5 calories meet the definition of \"calorie free\" and their calories may be expressed as zero." },
        { kind: "p", text: "The guide also notes that whenever a declared amount is zero, the declared percent Daily Value will also be zero. So \"0 g\" and \"0%\" on a label mean \"below the threshold for declaring an amount\", not necessarily \"none at all\"." },
      ],
    },
    {
      id: "less-than",
      title: "\"Less than\" statements",
      blocks: [
        { kind: "p", text: "Some nutrients have their own wording for small amounts. According to FDA's guide:" },
        { kind: "ul", items: [
          "Protein can be expressed to the nearest whole gram, or the label can state \"less than 1 gram\".",
          "Fibre below 1 gram can be expressed as \"Less than 1 gram\" or \"Contains less than 1 gram\", or left off with the statement \"Not a significant source of dietary fiber\".",
          "On supplement panels, an amount that rounds to 0% of the Daily Value is shown as \"Less than 1%\" or \"< 1%\".",
        ] },
        { kind: "p", text: "None of these is a precise number. ValueScope does not turn such wording into an exact figure: depending on how the line was read, it is shown as a trace, as an approximate amount, or not used." },
      ],
    },
    {
      id: "absent",
      title: "When a line is simply absent",
      blocks: [
        { kind: "p", text: "Some nutrients may be left off a label in certain cases. FDA's guide allows statements such as \"Not a significant source of…\" for some nutrients, and its supplement guide indicates that dietary ingredients present at less than 2 percent of the reference intake may not be listed. An absent line therefore does not by itself prove the amount is zero. It means the label does not tell you." },
        { kind: "review", text: "The supplement 2 percent omission wording (m34-sources A6.8) should be re-checked against the current rule." },
        { kind: "p", text: "There is a third case as well: the line is on the package, but it could not be read from the photo. A blurred digit is not a zero either." },
      ],
    },
    {
      id: "why-it-matters",
      title: "Why the difference matters for a ranking",
      blocks: [
        { kind: "example", title: "Fibre per calorie with a missing line", steps: [
          "Hypothetical product A: fibre 3 g and 150 kcal per serving, so 0.02 g of fibre per kcal.",
          "Hypothetical product B: 140 kcal per serving, but no fibre line could be read.",
          "If B's fibre were treated as 0 g, B would score 0 g per kcal and sit at the bottom of the list.",
        ], result: "That bottom place would be invented. B's label may list fibre that was simply not read, or may not declare it at all. The honest answer is \"cannot be ranked\", not \"last\"." },
        { kind: "example", title: "Percentages from unrounded amounts", steps: [
          "FDA's guide allows % Daily Value to be calculated from either the declared (rounded) amount or the actual amount before rounding.",
          "So a hypothetical label could show protein as \"less than 1 gram\" (under 1 g) while its percentage was calculated from an unrounded amount such as 0.8 g.",
        ], result: "If the grams and the percentage on a label do not seem to match exactly, rounding is a likely reason." },
      ],
    },
    {
      id: "valuescope",
      title: "How ValueScope keeps missing and zero apart",
      blocks: [
        { kind: "p", text: "Each nutrient read from a label keeps its own state. On a product page you may see:" },
        { kind: "ul", items: [
          "an amount, when the label states one;",
          "zero, only when the label itself prints zero;",
          "trace, when the label says the amount is less than a measurable amount;",
          "not on the label, when the line is absent;",
          "unreadable (not used), when the line could not be read safely or failed a plausibility check.",
        ] },
        { kind: "p", text: [
          "In a ranking, a trace reading counts as not available, because it is not an exact amount. A product missing either nutrient of the ratio is listed under \"could not be ranked\" with the reason (top or bottom figure not available). A product whose bottom nutrient is a printed zero is listed with the reason that the bottom figure is zero. Neither is given a rank. ",
          { href: "/methodology#missing-data", text: "The methodology explains every reason" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.flg, SRC.sup],
  related: [
    { href: "/learn/how-to-read-a-nutrition-facts-label", text: "How to read a Nutrition Facts label" },
    { href: "/learn/how-valuescope-reads-labels", text: "How ValueScope reads labels" },
    { href: "/methodology", text: "ValueScope methodology" },
  ],
};
