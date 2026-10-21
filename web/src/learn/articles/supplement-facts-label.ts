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
        { kind: "p", text: "Start with the serving size line, because it tells you what one serving is. FDA's guide explains that when a label has no recommended amount, the serving is one unit, such as one tablet, capsule, packet or teaspoonful." },
        { kind: "p", text: "If the serving line names more than one unit, for example \"2 capsules\", do not assume the amounts on the panel describe a single capsule. Read the serving line every time you compare two products." },
      ],
    },
    {
      id: "amounts",
      title: "Amount per serving and % Daily Value",
      blocks: [
        { kind: "p", text: "Each dietary ingredient is listed with its amount per serving. Vitamins and minerals use the units set out for nutrition labels; FDA's guide gives vitamin C in milligrams as an example. The article on vitamin and mineral units explains the less familiar ones such as mcg RAE and mcg DFE." },
        { kind: "p", text: "Where a Daily Value exists, the panel also shows a percentage. For nutrients that have a Daily Reference Value, such as total carbohydrate or dietary fiber, an amount so small that its percentage rounds to zero is shown as \"Less than 1%\" or \"< 1%\". A vitamin or mineral present at under 2 percent of its reference intake is generally not listed at all." },
        { kind: "h3", id: "no-dv", text: "Ingredients with no Daily Value" },
        { kind: "p", text: "Some dietary ingredients have no Daily Value at all. These are marked with a symbol that refers to a footnote reading \"Daily Value Not Established\". For those lines, the amount is the only number you can compare; there is no percentage to read." },
      ],
    },
    {
      id: "blends",
      title: "Blends",
      blocks: [
        { kind: "p", text: "Some products group several ingredients into a blend. A blend must be identified by the term \"Proprietary Blend\" or another appropriately descriptive term or fanciful name. The panel shows one total weight for the blend's other dietary ingredients, and lists those ingredients in descending order of predominance by weight, so their individual amounts are often not shown. Ingredients that have a Daily Value are listed separately with their own weights. Check whether the panel gives an amount for each ingredient inside the blend; if it does not, those ingredients cannot be compared one by one." },
      ],
    },
    {
      id: "other-ingredients",
      title: "Binders, fillers and the ingredient statement",
      blocks: [
        { kind: "p", text: "Binders, excipients and fillers are not dietary ingredients. FDA's guide says they must be included in the ingredient statement, which is separate from the amounts listed in the panel." },
      ],
    },
    {
      id: "left-off",
      title: "What may be left off",
      blocks: [
        { kind: "p", text: "A nutrient you expected may simply not appear. Labels do not always list every nutrient: for food labels, for example, FDA's labeling guide allows some nutrients to be left off with a statement such as \"Not a significant source of…\". An absent line therefore does not prove the amount is zero; it means the panel does not tell you." },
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
  sources: [SRC.sup, SRC.dv, SRC.cfr10136],
  related: [
    { href: "/learn/vitamin-and-mineral-units", text: "Vitamin and mineral units" },
    { href: "/learn/powders-capsules-tablets-and-softgels", text: "Powders, capsules, tablets and softgels" },
    { href: "/learn/how-to-read-a-nutrition-facts-label", text: "How to read a Nutrition Facts label" },
  ],
};
