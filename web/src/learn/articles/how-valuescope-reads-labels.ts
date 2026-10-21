import type { Article } from "../types.ts";
import { SRC } from "../sources.ts";

export const howValueScopeReadsLabels: Article = {
  slug: "how-valuescope-reads-labels",
  title: "How ValueScope reads labels, and why every value is unverified",
  description: "ValueScope's label-first pipeline: reading label photos with OCR, the checks a label must pass, why missing is never zero and what is not used.",
  topic: "valuescope",
  published: "2026-10-20",
  updated: "2026-10-20",
  lead: "ValueScope ranks products only from what their own labels say. This article describes exactly how a label photo becomes a number on the site, where that process can go wrong, and what ValueScope refuses to do.",
  sections: [
    {
      id: "label-first",
      title: "Label first: only a product's own label counts",
      blocks: [
        { kind: "p", text: "A product can be ranked only when a photo of its own Nutrition Facts or Supplement Facts panel was read successfully and passed the checks described below. This is the label-first rule." },
        { kind: "p", text: "Nutrition records from general food databases, such as a government nutrient database or a community-run food database, are never used to rank a product. They also do not count towards the \"with label data\" hints next to each nutrient in the selector. A product with only a database record is listed as \"could not be ranked\" because no usable label was found for it." },
      ],
    },
    {
      id: "reading",
      title: "Reading the photo",
      blocks: [
        { kind: "p", text: "Label photos are read by optical character recognition (OCR), which turns the picture into text. ValueScope then looks for the panel heading, the serving information and each nutrient line with its amount and unit." },
        { kind: "p", text: "OCR is useful but imperfect. It can misread a digit (8 for 3), drop a decimal point or confuse units such as mg and mcg. Labels themselves also vary: some foods use a simplified format, some packages have two columns, single-serving containers may omit servings per container, and some nutrients may be left off. Every one of these variations is a chance for a reading to go wrong." },
        { kind: "note", text: "Because of this, every value ValueScope reads from a label is marked \"Unverified (read from label image)\". ValueScope never labels these values as verified." },
      ],
    },
    {
      id: "checks",
      title: "The checks a label must pass",
      blocks: [
        { kind: "p", text: "ValueScope fails closed: if a step cannot be done safely, the product is not ranked, rather than ranked on a guess. A label is not used when, for example:" },
        { kind: "ul", items: [
          "the text was read with low confidence;",
          "no nutrition panel was found in the images;",
          "the serving basis (per serving, per 100 g or per 100 ml) could not be determined;",
          "more than one panel was found and they could not be told apart;",
          "no nutrient on the label could be read safely.",
        ] },
        { kind: "p", text: "A per-serving label is used only when its serving is given as a weight, a volume or a count of units, so that its basis is clear. Products whose label could not be read are shown with that reason on their product page." },
        { kind: "h3", id: "plausibility", text: "Plausibility checks on single values" },
        { kind: "p", text: "Individual values that cannot be right are discarded instead of being corrected. For instance, a nutrient whose weight exceeds the whole serving it is said to be in, or more than 100 g of a nutrient per 100 g of product, is treated as unreadable and not used." },
        { kind: "example", title: "A misread caught by the plausibility check", steps: [
          "A hypothetical capsule label states a serving of 2 capsules (1.4 g).",
          "OCR reads magnesium as 2,000 mg per serving instead of 200 mg.",
          "2,000 mg is 2 g, more than the 1.4 g serving can hold.",
        ], result: "That value is marked unreadable and not used. ValueScope does not guess that the true value was 200 mg." },
      ],
    },
    {
      id: "missing",
      title: "Missing is never zero",
      blocks: [
        { kind: "p", text: [
          "If a nutrient is not on a label, or could not be read, it stays missing. It is never filled in as zero, because a missing line can mean many things. A printed zero is kept as zero, remembering that labels round small amounts down. ",
          { href: "/learn/missing-data-is-not-zero", text: "Missing data is not zero" },
          " explains why this matters.",
        ] },
      ],
    },
    {
      id: "ranking",
      title: "From values to a ranking",
      blocks: [
        { kind: "p", text: "When you choose two nutrients, ValueScope divides one by the other using values from the same label and the same basis, so the serving size cancels out. It never converts one product's basis into another's. All ratios and ranks are calculated on ValueScope's server; the pages show them as calculated, and filters only hide results outside the ranges you choose." },
        { kind: "p", text: "At most the first 100 products of a search are considered for a ranking. When a search has more, the page says that rankings and the nutrient hints cover only the first 100." },
        { kind: "p", text: "Products that cannot be ranked are listed with the reason, such as the top or bottom figure being unavailable, the bottom figure being zero, or no usable label." },
      ],
    },
    {
      id: "warnings",
      title: "Warnings that do not block a ranking",
      blocks: [
        { kind: "p", text: "Sometimes the label in a photo may not match the product exactly. If the label appears to show a different flavour or a different net weight from the product listing, ValueScope shows a warning on the product page. These warnings do not stop the product from being ranked, because the label values themselves may still be right, but they are a signal to check the product you actually buy." },
        { kind: "p", text: "A label photo can also show an older formula than the one currently on sale. ValueScope cannot detect that from the photo alone." },
      ],
    },
    {
      id: "not-used",
      title: "What ValueScope does not do",
      blocks: [
        { kind: "ul", items: [
          "It does not rank by price. Price-based ratios are unavailable because no label is yet linked to a specific purchasable offer with a current price.",
          "It does not calculate whole-package totals, because package quantities read from label photos are not verified.",
          "It does not convert international units (IU) into weights.",
          "It does not use database nutrition records in place of a label.",
          "It does not give medical, dietary or purchasing advice. A ratio is arithmetic, not a recommendation.",
        ] },
        { kind: "p", text: [
          "The full rules are on the ",
          { href: "/methodology", text: "methodology page" },
          ".",
        ] },
      ],
    },
  ],
  sources: [SRC.flg, SRC.serv, SRC.cfr1019],
  related: [
    { href: "/methodology", text: "ValueScope methodology" },
    { href: "/learn/missing-data-is-not-zero", text: "Missing data is not zero" },
    { href: "/search", text: "Search and rank products" },
  ],
};
