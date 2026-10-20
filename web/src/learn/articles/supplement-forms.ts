import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const supplementForms: Article = {
  slug: "powders-capsules-tablets-and-softgels",
  title: "Powders, capsules, tablets and softgels: comparing forms",
  description: "How serving units, net contents and per-unit arithmetic work for powders, capsules, tablets and softgels, with worked examples.",
  topic: "units",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "A scoop of powder and a capsule look nothing alike, but their labels can be compared once you know what one serving is and how much the package holds.",
  sections: [
    {
      id: "serving-unit",
      title: "What one serving is",
      blocks: [
        { kind: "p", text: "On a supplement panel, the serving size is the unit every amount refers to. FDA's supplement labeling guide says that when there is no recommended amount, the serving is one unit, such as a tablet, capsule, packet or teaspoonful." },
        { kind: "p", text: "In practice, many labels state servings such as \"2 capsules\" or \"1 scoop (30 g)\". Read the serving line before comparing anything: the amounts on the panel describe that whole serving." },
        { kind: "review", text: "\"A serving may be more than one unit and amounts are per serving\" is not a verified regulatory quote (m34-sources A8.2); it is presented as a reading tip. Owner to confirm." },
      ],
    },
    {
      id: "net-contents",
      title: "How much is in the package",
      blocks: [
        { kind: "p", text: "The package's net contents are a separate declaration from the serving size. FDA's labeling guide says net contents must be expressed in weight, measure or numeric count. Powders are typically given by weight, liquids by fluid measure, and capsules, tablets and softgels by count." },
        { kind: "p", text: "Binders, excipients and fillers are not dietary ingredients and are listed in the ingredient statement rather than in the panel, according to FDA's supplement guide. A capsule's total weight therefore is not the same as the amount of any one ingredient in it." },
      ],
    },
    {
      id: "examples",
      title: "Per-unit arithmetic",
      blocks: [
        { kind: "example", title: "Capsules", steps: [
          "Hypothetical bottle: 120 capsules; serving size 2 capsules; magnesium 200 mg per serving.",
          "Per capsule: 200 mg ÷ 2 = 100 mg of magnesium.",
          "Servings in the bottle: 120 capsules ÷ 2 capsules = 60 servings.",
        ], result: "If the label states its own servings per container, use that figure; this is arithmetic for checking, not a replacement for the label." },
        { kind: "example", title: "Powder", steps: [
          "Hypothetical tub: net weight 900 g; serving size 1 scoop (30 g); protein 24 g per serving.",
          "Protein per 100 g of powder: 24 g ÷ 30 g × 100 = 80 g.",
          "Servings by weight: 900 g ÷ 30 g = 30 servings.",
        ], result: "Scoops vary in how they are filled, so the weight in brackets is the number to rely on, not the scoop." },
        { kind: "example", title: "Softgels with two lines", steps: [
          "Hypothetical bottle: serving size 2 softgels; EPA 650 mg and DHA 450 mg per serving.",
          "EPA per softgel: 650 mg ÷ 2 = 325 mg; DHA per softgel: 450 mg ÷ 2 = 225 mg.",
          "EPA per DHA: 650 mg ÷ 450 mg = about 1.44 mg per mg, the same per serving or per softgel.",
        ], result: "A ratio between two lines on the same panel does not change with the form or with the number of units per serving." },
      ],
    },
    {
      id: "comparing-forms",
      title: "Comparing across forms",
      blocks: [
        { kind: "p", text: "Comparing a powder with a capsule per serving can mislead, because the servings are chosen differently. Three fairer ways to compare are:" },
        { kind: "ol", items: [
          "Per unit of the nutrient: how much of the nutrient is in one serving, written in the same unit for both products.",
          "Per 100 g, when both labels give a serving weight in grams.",
          "Nutrient-to-nutrient, such as magnesium per sodium, which uses two lines from the same label and ignores serving size altogether.",
        ] },
        { kind: "p", text: "Each answers a different question. None of them says which form suits you; that depends on things a label cannot tell you." },
        { kind: "h3", id: "same-nutrient-different-form", text: "The same nutrient in different forms" },
        { kind: "p", text: "Labels on different forms often name the source of a nutrient as well as the amount, for example a mineral \"as\" a particular compound. The amount line on the panel is what you compare; the source name tells you which compound was used. A comparison of amounts does not say whether one form is better than another, and this guide makes no such claim." },
      ],
    },
    {
      id: "valuescope",
      title: "What ValueScope does with forms",
      blocks: [
        { kind: "p", text: [
          "ValueScope ranks by nutrient-to-nutrient ratios from each product's own label, so form and serving size do not need converting. A per-serving label is used only when its serving is given as a weight, a volume or a count of units. ValueScope does not yet filter by product form, and it does not calculate package totals or per-unit prices from label photos. See ",
          { href: "/about#not-yet", text: "what ValueScope does not do yet" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.sup, SRC.flg, SRC.serv],
  related: [
    { href: "/learn/how-to-read-a-supplement-facts-label", text: "How to read a Supplement Facts label" },
    { href: "/learn/package-quantity-and-price-comparison", text: "Package quantity and price comparison" },
    { href: "/learn/serving-sizes-and-servings-per-container", text: "Serving sizes and servings per container" },
  ],
};
