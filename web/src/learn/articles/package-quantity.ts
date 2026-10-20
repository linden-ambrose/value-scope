import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const packageQuantity: Article = {
  slug: "package-quantity-and-price-comparison",
  title: "Package quantity and price comparison",
  description: "What the net quantity statement on a package means, how it differs from servings, and how to do per-gram and per-serving price maths yourself.",
  topic: "ratios",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "Comparing value between packages starts with knowing how much is inside each one. The net quantity statement tells you that, and a little arithmetic does the rest.",
  sections: [
    {
      id: "net-quantity",
      title: "The net quantity statement",
      blocks: [
        { kind: "p", text: "FDA's labeling guide defines the net quantity of contents as the statement on the label which provides the amount of food in the container or package. It is usually on the front of the pack: the guide says it is placed as a distinct item in the bottom 30 percent of the principal display panel." },
        { kind: "h3", id: "weight-or-volume", text: "Weight, volume or count" },
        { kind: "p", text: "If the food is solid, semisolid or viscous, the guide says the amount should be expressed by weight; if it is a liquid, by fluid measure such as fluid ounces. Net contents can also be a numeric count, which is common for capsules and tablets." },
        { kind: "h3", id: "two-systems", text: "Metric and U.S. units" },
        { kind: "p", text: "The guide also says labels must show net contents in both metric units (grams, kilograms, milliliters, liters) and U.S. customary units (ounces, pounds, fluid ounces). When you compare packages, use the same system for both, and preferably the metric figure, because it converts cleanly." },
      ],
    },
    {
      id: "not-servings",
      title: "Net quantity is not the number of servings",
      blocks: [
        { kind: "p", text: "Servings per container and net quantity are separate declarations. One tells you how many servings the manufacturer counts in the pack; the other tells you how much product is in it. For single-serving containers, FDA's guide adds that a voluntarily stated metric serving must be consistent with the net quantity of contents." },
        { kind: "p", text: "Servings per container depend on the serving size the manufacturer used, so two packs with the same net weight can list different numbers of servings." },
      ],
    },
    {
      id: "doing-the-maths",
      title: "Doing the price maths yourself",
      blocks: [
        { kind: "p", text: "With the net quantity and the price in front of you, three simple calculations cover most comparisons. The numbers below are hypothetical and use a generic currency, so they work wherever you shop." },
        { kind: "example", title: "Price per 100 g", steps: [
          "Pack A: 900 g for a price of 27 currency units. 27 ÷ 900 g × 100 = 3 units per 100 g.",
          "Pack B: 500 g for a price of 16 currency units. 16 ÷ 500 g × 100 = 3.2 units per 100 g.",
        ], result: "Pack A costs less per 100 g, even though its shelf price is higher." },
        { kind: "example", title: "Price per serving", steps: [
          "Pack A states 30 servings: 27 ÷ 30 = 0.9 units per serving.",
          "Pack B states 20 servings: 16 ÷ 20 = 0.8 units per serving.",
        ], result: "Per serving, B looks cheaper, because its serving is smaller (25 g against 30 g). Per serving and per gram can disagree." },
        { kind: "example", title: "Price per gram of a nutrient", steps: [
          "Pack A: 24 g protein per 30 g serving, 30 servings, so 24 g × 30 = 720 g of protein. 27 ÷ 720 g = 0.0375 units per gram of protein.",
          "Pack B: 18 g protein per 25 g serving, 20 servings, so 18 g × 20 = 360 g of protein. 16 ÷ 360 g = about 0.044 units per gram of protein.",
        ], result: "This calculation multiplies a per-serving amount by the servings in the pack, so every rounding and every assumption about the pack adds up. Treat the result as an estimate." },
      ],
    },
    {
      id: "pitfalls",
      title: "Things that make price comparisons unreliable",
      blocks: [
        { kind: "ul", items: [
          "Different sizes or flavours of the same product can have different labels and different net quantities.",
          "Multipacks and bundles may state the quantity of one unit or of the whole bundle; check which.",
          "Prices change. A price is only meaningful together with the time it was observed.",
          "Servings per container follow the manufacturer's serving size and, for packages with variable contents, may be listed as \"varied\".",
        ] },
        { kind: "review", text: "No primary source was found for unit pricing in general terms (m34-sources UNVERIFIED item 4). This article explains the arithmetic only and makes no claim about shelf unit-price rules." },
      ],
    },
    {
      id: "valuescope",
      title: "Why ValueScope does not show price ratios yet",
      blocks: [
        { kind: "p", text: "ValueScope currently ranks by nutrient-to-nutrient ratios only. Price-based ratios such as protein per unit of currency are unavailable, for two reasons:" },
        { kind: "ol", items: [
          "There is no verified link yet between a label that was read and a specific purchasable offer with a current price.",
          "Package quantities read from label photos are not verified, so whole-package totals are not calculated. Where the label and the listing may disagree about net weight, ValueScope shows a warning on the product page.",
        ] },
        { kind: "p", text: [
          "Until both are solved, choosing a price operand returns \"could not be ranked\" with the reason. ",
          { href: "/about#not-yet", text: "See what ValueScope does not do yet" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.flg, SRC.serv],
  related: [
    { href: "/learn/serving-sizes-and-servings-per-container", text: "Serving sizes and servings per container" },
    { href: "/learn/powders-capsules-tablets-and-softgels", text: "Powders, capsules, tablets and softgels" },
    { href: "/methodology", text: "ValueScope methodology" },
  ],
};
