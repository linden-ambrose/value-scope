import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const supplementFactsLabel: Article = {
  slug: "how-to-read-a-supplement-facts-label",
  title: "How to read a Supplement Facts label",
  description: "What the Supplement Facts panel on vitamins, minerals and other supplements shows: serving, amounts, %DV, blends and other ingredients.",
  topic: "labels",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "Dietary supplements use a Supplement Facts panel instead of a Nutrition Facts panel. It looks similar, but a few parts work differently, and knowing them makes two bottles easier to compare.",
  sections: [
    {
      id: "what-it-is",
      title: "What the panel is",
      blocks: [
        { kind: "p", text: "The Supplement Facts panel follows its own format rules, set out in the U.S. regulation 21 CFR 101.36. FDA's dietary supplement labeling guide notes, for example, that the panel must be enclosed in a box using hairlines. Inside the box you will find the serving size, the amount of each dietary ingredient per serving and, where one exists, a percent Daily Value." },
        { kind: "p", text: "The panel is there to describe what is in the product. It is not a statement about what the product does, and nothing on this page is advice about whether to take a supplement." },
      ],
    },
    {
      id: "serving",
      title: "Serving size: the unit everything refers to",
      blocks: [
        { kind: "p", text: "Start with the serving size line, because every amount below it refers to one serving. FDA's guide explains that when a label has no recommended amount, the serving is one unit, such as one tablet, capsule, packet or teaspoonful." },
        { kind: "p", text: "Many labels state a serving that is more than one unit, for example \"2 capsules\". In that case the amounts on the panel describe the whole serving, not each capsule. Read the serving line every time you compare two products." },
        { kind: "review", text: "The statement that a serving may contain several units and that amounts are per serving is not directly quoted from a verified source (m34-sources A8.2). Owner to confirm or soften." },
      ],
    },
    {
      id: "amounts",
      title: "Amount per serving and % Daily Value",
      blocks: [
        { kind: "p", text: "Each dietary ingredient is listed with its amount per serving. Vitamins and minerals use the units set out for nutrition labels; FDA's guide gives vitamin C in milligrams as an example. The article on vitamin and mineral units explains the less familiar ones such as mcg RAE and mcg DFE." },
        { kind: "p", text: "Where a Daily Value exists, the panel also shows a percentage. When an amount rounds to 0% of the Daily Value, FDA's guide says it is shown as \"Less than 1%\" (or \"< 1%\") rather than as zero." },
        { kind: "h3", id: "no-dv", text: "Ingredients with no Daily Value" },
        { kind: "p", text: "Some dietary ingredients have no Daily Value at all. These are marked with a symbol that refers to a footnote reading \"Daily Value Not Established\". For those lines, the amount is the only number you can compare; there is no percentage to read." },
      ],
    },
    {
      id: "blends",
      title: "Blends",
      blocks: [
        { kind: "p", text: "Some products group several ingredients into a blend. According to FDA's guide, a blend must be identified as a \"Proprietary Blend\" or by an appropriately descriptive term or fanciful name. A blend line may give a total weight for the blend as a whole, so you may not see how much of each ingredient inside it is present." },
        { kind: "review", text: "The blend wording (m34-sources A2.3) was returned by a summarising fetch tool and may be paraphrased; re-check against the FDA page before publishing. The sentence about blend totals is general and should be confirmed." },
      ],
    },
    {
      id: "other-ingredients",
      title: "Other ingredients",
      blocks: [
        { kind: "p", text: "Binders, excipients and fillers are not dietary ingredients. FDA's guide says they must be included in the ingredient statement, which is separate from the amounts listed in the panel." },
        { kind: "review", text: "Where the ingredient statement is placed and how it is headed (for example \"Other ingredients\") is not covered by a verified source; owner to confirm before adding such detail." },
      ],
    },
    {
      id: "left-off",
      title: "What may be left off",
      blocks: [
        { kind: "p", text: "A nutrient you expected may simply not appear. FDA's guide indicates that dietary ingredients with reference intakes may be omitted when present at less than 2 percent of the reference intake. An absent line therefore does not prove the amount is zero; it means the panel does not tell you." },
        { kind: "review", text: "The 2 percent omission wording (m34-sources A6.8) should be re-checked against the current rule before publishing." },
      ],
    },
    {
      id: "example",
      title: "A worked comparison",
      blocks: [
        { kind: "example", title: "Comparing two hypothetical magnesium labels", steps: [
          "Bottle A: serving size 2 capsules; magnesium 200 mg per serving.",
          "Bottle B: serving size 1 tablet; magnesium 150 mg per serving.",
          "Per serving, A lists more magnesium (200 mg against 150 mg).",
          "Per unit, A is 200 mg ÷ 2 capsules = 100 mg per capsule, and B is 150 mg per tablet.",
        ], result: "Which comparison matters depends on what you want to compare. Both are just arithmetic on the label; neither says which product suits you." },
      ],
    },
    {
      id: "valuescope",
      title: "How ValueScope reads it",
      blocks: [
        { kind: "p", text: [
          "ValueScope reads the amounts from a photo of the panel and treats each one as unverified, because text recognition can misread a digit or a unit. A ratio such as magnesium per sodium uses two lines from the same panel and the same serving. Lines that are missing are shown as missing, never as zero. See ",
          { href: "/learn/how-valuescope-reads-labels", text: "how ValueScope reads labels" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.sup, SRC.dv],
  related: [
    { href: "/learn/vitamin-and-mineral-units", text: "Vitamin and mineral units" },
    { href: "/learn/powders-capsules-tablets-and-softgels", text: "Powders, capsules, tablets and softgels" },
    { href: "/learn/how-to-read-a-nutrition-facts-label", text: "How to read a Nutrition Facts label" },
  ],
};
