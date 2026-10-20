# M37 Editorial Verification of the Learn Articles

**Date checked:** 2026-10-20. **Scope:** the 10 articles in `web/src/learn/articles/*.ts`, `docs/m34-sources.md`, and the
"Articles" residual items in `docs/m36-owner-actions.md`. **Method:** primary pages were downloaded with `curl` (free, no
login) and searched as text; quotes below are copied from that text (curly quotes normalised). No article or source file was
edited. Proposed texts below use ONLY the sources in section 2. Several proposed corrections cite the CFR (E1-E4) directly,
which is not in `web/src/learn/sources.ts` (that list allows only the six FDA URLs). The owner must either add eCFR URLs there
or keep the corrected wording attributed to FDA's guides only.

**Headline results**
- The eCFR **versioner full-text API works** (it needs `--compressed`); the HTML pages redirect to an unblock page for the
  WebFetch tool, but not for `curl`. govinfo annual CFR 2025 XML also works and agrees with eCFR on every passage used.
- **One article claim is contradicted by the current CFR** (NF11: simplified format "must say ... 2,000 calorie diet").
- **Nine more statements are over-general or imprecise** and need small corrections (list in section 4).
- `21 CFR 101.105` **does not exist** in the current CFR. Net quantity is `21 CFR 101.7`. The FDA Food Labeling Guide (2013,
  modified 2017) still cites 101.105. No article cites that number; `docs/m34-sources.md` A8.3/A9.x do.
- ODS (ods.od.nih.gov) is still 403. The omega-3 basics were verified from NCCIH instead. The vitamin D "1 mcg = 40 IU"
  conversion could not be verified; no article states it (good).

## 2. Source register

| ID | Source | URL (retrieved 2026-10-20) | Notes |
|---|---|---|---|
| E1 | 21 CFR 101.36 Nutrition labeling of dietary supplements (eCFR, content as of 2026-10-15; last amended 2022-03-25) | https://www.ecfr.gov/api/versioner/v1/full/2026-10-15/title-21.xml?part=101&section=101.36 (human page https://www.ecfr.gov/current/title-21/section-101.36) | Cross-checked with govinfo CFR-2025 vol 2 sec 101-36 |
| E2 | 21 CFR 101.9 Nutrition labeling of food (eCFR as of 2026-10-15; last amended 2023-05-24) | same API, `section=101.9` | Cross-checked with govinfo CFR-2025 sec 101-9 |
| E3 | 21 CFR 101.12 Reference amounts customarily consumed per eating occasion (last amended 2018-12-21) | same API, `section=101.12` | |
| E4 | 21 CFR 101.7 Declaration of net quantity of contents (last amended 2016-12-19) | same API, `section=101.7` | `section=101.105` returns "No matching content found"; the eCFR structure for part 101 has no 101.105 |
| E5 | FDA Dietary Supplement Labeling Guide, Ch. IV Nutrition Labeling (guidance) | https://www.fda.gov/food/dietary-supplements-guidance-documents-regulatory-information/dietary-supplement-labeling-guide-chapter-iv-nutrition-labeling | Plain `curl` returned the full page |
| E6 | FDA Food Labeling Guide PDF (guidance; PDF metadata: created 2013-01-31, modified 2017-11-01) | https://www.fda.gov/files/food/published/Food-Labeling-Guide-(PDF).pdf | Older than the current Nutrition Facts rule in places (see NF11) |
| E7 | FDA Daily Value on the Nutrition and Supplement Facts Labels | https://www.fda.gov/food/nutrition-facts-label/daily-value-nutrition-and-supplement-facts-labels | |
| E8 | FDA How to Understand and Use the Nutrition Facts Label | https://www.fda.gov/food/nutrition-facts-label/how-understand-and-use-nutrition-facts-label | |
| E9 | FDA Calories on the Nutrition Facts Label | https://www.fda.gov/food/nutrition-facts-label/calories-nutrition-facts-label | |
| E10 | FDA Serving Size on the Nutrition Facts Label | https://www.fda.gov/food/nutrition-facts-label/serving-size-nutrition-facts-label | |
| E11 | NCCIH, Omega-3 Supplements: What You Need To Know | https://nccih.nih.gov/health/omega3-supplements-what-you-need-to-know | Used instead of blocked ODS; NIH institute page |

### Verbatim primary quotes by requested topic (each <= 40 words)

**(a) Per-serving amounts and supplement serving size**
- E1 101.36(b)(2)(ii)(B): "the amount of the vitamin or mineral included in one serving of the product, using the units of measurement and the levels of significance given in § 101.9(c)(8)(iv)".
- E1 101.36(e)(9)(i): "may be presented on a “per unit” basis in addition to the “per serving” basis required by paragraphs (b)(2)(ii) and (b)(2)(iii)".
- E1 101.36(b)(2)(i)(A): "A heading consistent with the declaration of the serving size, such as “Each Tablet Contains,” or “Amount Per 2 Tablets” may be used in place of the heading “Amount Per Serving.”"
- E1 101.36(b)(1)(i): "Serving size for dietary supplements shall be expressed using a term that is appropriate for the form of the supplement, such as “tablets,” “capsules,” “packets,” or “teaspoonfuls.”"
- E5 (serving size answer): "One serving of a dietary supplement equals the maximum amount recommended, as appropriate, on the label for consumption per eating occasion, or in the absence of recommendations, 1 unit (e.g., tablet, capsule, packet, teaspoonful, etc)."

**(b) Units**
- E2 101.9(c)(8)(iv) table: Vitamin D "Micrograms (mcg)"; Calcium, Iron, Potassium "Milligrams (mg)"; Vitamin A "Micrograms RAE (mcg)"; Folate "Micrograms DFE (mcg)"; Niacin "Milligrams NE (mg)"; Iodine, Selenium, Chromium, Molybdenum "Micrograms (mcg)".
- E2 101.9(c)(9) table: Fat, Total carbohydrate, Dietary Fiber, Protein, Added Sugars "Grams (g)"; Cholesterol, Sodium "Milligrams (mg)".
- E2 101.9(c)(8)(iv) note 2: "The amount of vitamin D may, but is not required to, be expressed in international units (IU), in addition to the mandatory declaration in mcg."
- E7 key: "g = grams", "mg = milligrams", "mcg = micrograms", "mg NE = milligrams of niacin equivalents", "mcg DFE = micrograms of dietary folate equivalents", "mcg RAE = micrograms of retinol activity equivalents", "IU = international units".
- **Finding for "usually in milligrams":** accurate for sodium, calcium, iron, potassium, phosphorus, magnesium, zinc, chloride. Not for iodine, selenium, chromium, molybdenum, vitamin D, K, B12, biotin (mcg).

**(c) Proprietary blend**
- E1 101.36(c): "A proprietary blend of dietary ingredients ... identified by the term “Proprietary Blend” or other appropriately descriptive term or fanciful name".
- E1 101.36(c)(3): "The quantitative amount by weight specified for the proprietary blend shall be the total weight of all other dietary ingredients contained in the proprietary blend".
- E1 101.36(c)(2): "shall be declared in descending order of predominance by weight, in a column or linear fashion, and indented under the term “Proprietary Blend”".
- E1 101.36(c)(1): ingredients that have an RDI or DRV "shall be declared in accordance with paragraph (b)(2)" (i.e. listed individually).

**(d) "Not a significant source of..."**
- E2 101.9(c)(6)(i): "if dietary fiber content is not required, and as a result not declared, the statement “Not a significant source of dietary fiber” shall be placed at the bottom of the table of nutrient values".
- E2 101.9(c)(8)(iii): "if vitamin D, calcium, iron, or potassium is present in amounts less than 2 percent of the RDI, label declaration of the nutrient(s) is not required if the statement “Not a significant source of—(listing the vitamins or minerals omitted)” is placed at the bottom of the table".
- E2 101.9(f)(4): simplified format uses "Not a significant source of ________". (The statement is required, not optional, once the line is omitted; `m34-sources.md` A6.7 says "optional".)
- Supplements, E1 101.36(b)(2)(i): "(b)(2)-dietary ingredients that are not present, or that are present in amounts that can be declared as zero ... shall not be declared (e.g., amounts corresponding to less than 2 percent of the RDI for vitamins and minerals)".

**(e) RACC**
- E2 101.9(b)(2): "serving size declared on a product label shall be determined from the “Reference Amounts Customarily Consumed Per Eating Occasion” (reference amounts) that appear in § 101.12(b)".
- E3 101.12(a)(1): "FDA calculated the reference amounts for persons 4 years of age or older to reflect the amount of food customarily consumed per eating occasion by persons in this population group."
- E2 101.9(b)(1): "The term serving or serving size means an amount of food customarily consumed per eating occasion by persons 4 years of age or older which is expressed in a common household measure that is appropriate to the food."
- The acronym "RACC" appears in E6 only; the CFR uses "reference amounts".

**(f) Net quantity (21 CFR 101.7, not 101.105)**
- E4 101.7(a): "The statement shall be in terms of fluid measure if the food is liquid, or in terms of weight if the food is solid, semisolid, or viscous, or a mixture of solid and liquid".
- E4 101.7(a): "This shall be expressed in the terms of weight, measure, numerical count, or a combination of numerical count and weight or measure."
- E4 101.7(f): "It shall be placed on the principal display panel within the bottom 30 percent of the area of the label panel". (Exempt for panels of 5 square inches or less.)
- E4 101.7(p): "an accurate statement of the net quantity of contents in terms of the metric system of weight or measure may also appear on the principal display panel". E4 does not itself say "must show both"; only E6 does.
- E6 (net quantity Q3): "Food labels printed must show the net contents in both metric (grams, kilograms, milliliters, liters) and U.S. Customary System (ounces, pounds, fluid ounces) terms."

**(g) Calorie rounding**
- E2 101.9(c)(1): "expressed to the nearest 5-calorie increment up to and including 50 calories, and 10-calorie increment above 50 calories, except that amounts less than 5 calories may be expressed as zero."
- E2 101.9(c)(1)(i): factors "shall be applied to the actual amount (i.e., before rounding) of food components"; methods are Atwater (A), general 4, 4, 9 (B), and a modified general method with "2 calories per gram for soluble non-digestible carbohydrates" (C).

**(h) %DV basis and the 2,000 calories statement**
- E2 101.9(d)(9): "The footnote shall state: “*The % Daily Value tells you how much a nutrient in a serving of food contributes to a daily diet. 2,000 calories a day is used for general nutrition advice.”"
- E2 101.9(f)(5): in the simplified format "the footnote required in paragraph (d)(9) of this section is not required".
- E1 101.36(b)(2)(iii)(D): supplements use "Percent Daily Values are based on a 2,000 calorie diet." (a symbol-linked footnote when %DV is declared for certain nutrients).
- E1 101.36(b)(2)(iii)(B): %DV is "dividing the quantitative amount by weight of each (b)(2)-dietary ingredient by the RDI ... or the DRV ... and multiplying by 100". The unrounded amount is used, "except that for total fat, saturated fat, cholesterol, sodium, potassium, total carbohydrate, and dietary fiber" the declared amount may be used.
- E2 101.9(c)(7)(iii): "a value of 50 grams of protein shall be the DRV for adults and children 4 or more years of age".
- E8: "5% DV or less of a nutrient per serving is considered low." / "20% DV or more of a nutrient per serving is considered high."

**(i) IU and vitamin D.** E2 note 2 and E1 101.36(b)(2)(ii)(B) (quoted above): mcg is mandatory, IU optional and only in parentheses after mcg. **No primary source for "1 mcg = 40 IU" was retrievable (ODS blocked; not in E1-E11). Do not add it.**

**(j) Omega-3 (from E11, not ODS)**
- "Most of the research on omega-3s has focused on EPA (eicosapentaenoic acid) and DHA (docosahexaenoic acid)."
- "Fish oil supplements contain EPA and DHA."
- "Algal oils are a vegetarian source of DHA; some also contain EPA."
- Not retrievable: ODS statements that no DRI exists for EPA/DHA. No article claims this.

## 3. Quote re-check of `docs/m34-sources.md`

Every Section A quote was matched by script against the downloaded page text (E5-E10 for FDA pages, E6 for the guide).
VERBATIM = exact wording found (case and curly quotes ignored). Sections B (Amazon) and C (Cloudflare) quotes marked "as
returned" or "fetch tool's wording" were NOT re-checked: out of scope, and no article uses them.

| m34 ID | Marked | Result | Real text / note |
|---|---|---|---|
| A2.3 | "as returned" | **PARAPHRASE** | E5: "You must identify proprietary blends by use of the term "Proprietary Blend" or an appropriately descriptive term or fanciful name." Also see E1 (c). The m34 sentence "must be identified as" is not on the page |
| A2.6 | not marked | **PARAPHRASE** | m34 quote "Units must match those in 21 CFR 101.9(c)(8)(iv)" is not on the page. E5: "You should use the units of measurement given in 21 CFR 101.9(c)(8)(iv) for the Daily Values of vitamins and minerals when listing these nutrients in "Supplement Facts" (e.g., the amount of vitamin C must be listed in terms of milligrams because its Daily Value is stated in milligrams)." Binding rule: E1 101.36(b)(2)(ii)(B) |
| A5.2 | "as returned" | VERBATIM | E7 table: protein 50g, vitamin D 20mcg, calcium 1300mg, iron 18mg, potassium 4700mg (page has no space or comma) |
| A6.8 | "as returned" | VERBATIM (in context) | E5: "...because they may not be listed when present at less than 2 percent of the RDI." It applies to dietary ingredients having RDIs. E1 101.36(b)(2)(i) states it as "shall not be declared" |
| A1.6 | not marked | VERBATIM in E6, **superseded** | Present in E6, but current E2 101.9(f)(5) says the (d)(9) footnote is not required in the simplified format. See NF11 |
| A9.3, A9.4 | not marked | VERBATIM (A9.4 across a page break) | E6 cites "21 CFR 101.105(e), (f)"; current rule is E4 101.7(f). 101.105 does not exist in eCFR |
| A8.3 | not marked | VERBATIM | E6 quote exact; its CFR cite (101.105) is stale, use E4 101.7(a) |
| A1.1-A1.5, A1.7 | not marked | VERBATIM | E8, E6 |
| A2.1, A2.2, A2.4, A2.5, A3.8 | not marked | VERBATIM | E5; A2.2 page wording is "Daily Value Not Established"; E1 (b)(3)(iv) says "Daily Value not established" |
| A3.1-A3.7 | not marked | VERBATIM | E10, E6 |
| A4.1-A4.6, A6.1, A6.3-A6.6 | not marked | VERBATIM | E9, E6; A4.4 matches E2 101.9(c)(1) |
| A7.1-A7.4 | not marked | VERBATIM | E7 |
| A9.1, A9.2, A9.5 | not marked | VERBATIM | E6 |
| A6.7 | n/a | **NEEDS NOTE** | m34 calls the "Not a significant source" statement "optional". Under E2 101.9(c)(6)(i) and (c)(8)(iii) it is required when the nutrient line is omitted |
| A8.2 (UNVERIFIED) | n/a | **NOW VERIFIED** | E1 101.36(b)(2)(ii)(B), (e)(9)(i), (b)(2)(i)(A): amounts are per serving, and a serving can be several units |
| UNVERIFIED 1, 5, 6 | n/a | NOW VERIFIED | CFR text retrieved (calorie methods, RACC wording, 2 percent rule) |
| UNVERIFIED 2 | n/a | OPEN | ODS omega-3, IU conversion: still blocked. EPA/DHA basics verified via E11 |
| NOT FOUND | | none | No quote was entirely absent |

## 4. Per-article findings

Status: **S** supported (source), **C** needs correction (proposed text), **U** unsupported (none found). Line numbers are
the `text:` lines in each file. Items marked "internal" are statements about ValueScope's own method, not regulation.

### nutrition-facts-label.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| NF1 | 17 | FDA suggests looking first at servings per container and serving size | S | E8 |
| NF2 | 17 | "Every other number on the label describes one serving" | S | E2 101.9(b) "all nutrient and food component quantities shall be declared in relation to a serving"; dual-column labels (NF13) are the exception and are covered later |
| NF3 | 18 | household measure then metric in brackets; "1/2 cup (112 g)" | S | E2 101.9(b)(7), E6. Single-serving containers are exempt from the metric parenthetical (b)(7); optional note |
| NF4 | 26 | calories are energy per serving; two servings give twice | S | E8, E9 |
| NF5 | 27 | 50 or less rounded to nearest 5; above 50 nearest 10 | S | E2 101.9(c)(1) |
| NF6 | 34 | fat, carbs, protein usually g; minerals such as sodium usually mg; some vitamins mcg | S (refine) | E2 (c)(8)(iv), (c)(9). Optional precision: "Fat, carbohydrate and protein are given in grams (g). Sodium, calcium, iron and potassium are given in milligrams (mg) and vitamin D in micrograms (mcg); other vitamins and minerals use mg or mcg." "Usually" is acceptable as written |
| NF7 | 35 | protein nearest whole gram or "less than 1 gram"; printed 0 g can mean below the threshold | S | E2 101.9(c)(7): nearest gram; "less than 1 gram"; under 0.5 g "may be expressed as zero" |
| NF8 | 42 | %DV definition; protein DV 50 g for adults and children 4+ | S | E8 (definition); E2 (c)(7)(iii), (c)(9); E7 |
| NF9 | 44 | 5/20 guide | S | E8, E7 |
| NF10 | 46 | "2,000 calories a day is used as a general guide ... %DV figures are based on it" | S | E8; E2 (c)(8)(iv) note 8, (d)(9) |
| **NF11** | 46 | "Even the simplified label format ... must say 'Percent Daily Values are based on a 2,000 calorie diet'" | **C** | Contradicted by E2 101.9(f)(5): the (d)(9) footnote "is not required" in the simplified format. That wording appears in E6 (older) and in E1 for supplements only. Replace with: `The standard footnote reads, in part, "2,000 calories a day is used for general nutrition advice." Some formats, such as the simplified format, do not require that footnote.` (E2 (d)(9), (f)(5)) |
| NF12 | 47-51 | 10 g / 50 g = 20% DV, "high" | S | Arithmetic correct. The text already says printed %DV is calculated by the manufacturer; E1/E2 use unrounded amounts, and protein %DV can use a corrected protein amount (E2 (c)(7)(ii)) |
| NF13 | 58 | dual-column labels show whole-package amounts | S | E10 |
| NF14 | 84 | ValueScope reads a photo and divides on the label's own basis | internal | none |

### supplement-facts-label.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| SF1 | 17 | format set by 21 CFR 101.36; boxed with hairlines | S | E1 101.36(e)(2) "The nutrition information shall be enclosed in a box by using hairlines." E5 |
| SF2 | 17 | box holds serving size, amount per serving, %DV where one exists | S | E1 (b)(1)-(3) |
| SF3 | 25 | no recommended amount means serving is one unit | S | E5. Optional completion: "otherwise the serving is the maximum amount recommended on the label for one eating occasion" (E5) |
| SF4 | 26 | serving of "2 capsules": amounts are not for a single capsule | S | E1 (b)(2)(ii)(B), (e)(9)(i), (b)(2)(i)(A) "Amount Per 2 Tablets". Resolves the M36 residual A8.2 |
| SF5 | 33 | vitamins and minerals use nutrition label units; guide gives vitamin C in mg | S | E1 (b)(2)(ii)(B); E5 |
| **SF6** | 34 | "When an amount rounds to 0% of the Daily Value, ... it is shown as 'Less than 1%'" | **C** | Overgeneral. E1 (b)(2)(iii)(C) limits it to ingredients with a DRV (e.g. carbohydrate, fiber); vitamins/minerals with an RDI present under 2 percent of the RDI "shall not be declared" (E1 (b)(2)(i)). Replace: `For nutrients that have a Daily Reference Value, such as total carbohydrate or dietary fiber, an amount so small that its percentage rounds to zero is shown as "Less than 1%" or "< 1%". A vitamin or mineral present at under 2 percent of its reference intake is generally not listed at all.` |
| SF7 | 36 | no-DV ingredients get a symbol and "Daily Value Not Established" | S | E5; E1 (b)(3)(iv) |
| **SF8** | 43 | "a blend must be identified as a blend on the panel" | **C** | A fanciful name need not contain "blend". Replace: `A blend must be identified by the term "Proprietary Blend" or another appropriately descriptive term or fanciful name. The panel shows one total weight for the blend's other dietary ingredients, and lists those ingredients in descending order of predominance by weight, so their individual amounts are often not shown. Ingredients that have a Daily Value are listed separately with their own weights.` (E1 (c), (c)(1)-(3); E5). The following sentence ("cannot be compared one by one") is then supported |
| SF9 | 50 | binders, excipients, fillers are in the ingredient statement | S | E5 |
| SF10 | 57 | food labels may omit some nutrients with "Not a significant source of..."; absence is not zero | S | E2 (c)(6)(i), (c)(8)(iii), (f)(4). Already limited to food labels |
| SF11 | 64-69 | 200 mg / 2 = 100 mg per capsule | S | arithmetic correct |

### serving-sizes.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| SS1 | 17 | serving sizes based on what people typically consume, not what to eat | S | E10; E2 101.9(b)(1) "customarily consumed per eating occasion" |
| SS2 | 18 | serving size via "the RACC for the product" (left unexpanded) | S | E6; E2 (b)(2). Optional expansion: `the reference amount customarily consumed per eating occasion (RACC)` (E2 (b)(2), E3) |
| SS3 | 25 | household measure then metric in brackets | S | E2 (b)(7); E10; E6 |
| SS4 | 26 | supplements: no recommended amount means one unit | S | E5 |
| SS5 | 35 | single-serving containers may omit servings per container | S | E2 101.9(d)(3)(i); E6 |
| **SS6** | 36 | "Some packages with variable contents may list servings per container as 'varied'" | **C** | E2 (b)(8)(iii) limits "varied" to random-weight products, e.g. cheeses sold at varying weights; E6 also mentions gift packages. Replace: `Random-weight products, such as some cheeses sold at varying weights, may list servings per container as "varied".` |
| **SS7** | 37 | servings per container and net quantity "are separate declarations. One does not replace the other." | **C** | E2 (d)(3)(i) and E1 (b)(1)(ii) allow servings per container to be omitted "when it is stated in the net quantity of contents declaration". Replace: `Servings per container counts servings; the net quantity states how much product is in the package (weight, volume or count). They are normally separate lines, although a label may state the number of servings within the net quantity declaration instead.` |
| SS8 | 45 | second column need not repeat serving size and servings per container | S (E6 only) | E6 verbatim; the CFR paragraph was not located. Owner may keep it attributed to "FDA's guide" (already is) |
| SS9 | 52-65 | per-100 g and ratio examples | S | arithmetic correct (see section 5) |

### package-quantity.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| PQ1 | 17 | net quantity = statement of the amount of food in the container | S | E6 |
| PQ2 | 17 | placed as a distinct item in the bottom 30 percent of the principal display panel | S | E6; E4 101.7(f) "The declaration shall appear as a distinct item on the principal display panel" and the bottom-30-percent rule (not applied to panels of 5 square inches or less) |
| PQ3 | 19 | solid by weight; liquid by fluid measure; count possible | S | E4 101.7(a); E6 |
| PQ4 | 21 | guide says net contents must be shown in metric and U.S. customary | S (E6 only) | E6 verbatim. E4 does not state "both"; the primary basis was not located. Attribution to "the guide" is accurate; keep it. Owner decision: keep or soften to "FDA's guide says labels show both" |
| **PQ5** | 28 | "Servings per container and net quantity are separate declarations" | **C** | Same as SS7. Replace first sentence: `Servings per container and net quantity are normally separate declarations (a label may state servings within the net quantity declaration instead).` |
| PQ6 | 28 | single-serving: voluntary metric serving must match net quantity | S | E6; E2 (b)(7)(i) |
| **PQ7** | 59 | "for packages with variable contents, may be listed as 'varied'" | **C** | Same as SS6: `for random-weight products, may be listed as "varied"` |
| PQ8 | 37-48 | price per 100 g, per serving, per gram of protein | S | arithmetic correct; no regulatory claim |

### how-valuescope-reads-labels.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| **HV1** | 26 | "small packages may use a simplified format, some packages have two columns, single-serving containers may omit servings per container, and some nutrients may be left off" | **C** | E2 (f): the simplified format is allowed for foods with "insignificant amounts of eight or more" listed nutrients, not by package size. Replace: `some foods use a simplified format, some packages have two columns, ...`. Other items: E10, E2 (d)(3)(i), (c)(6)(i) |
| HV2 | 57 | a printed zero is kept; labels round small amounts down | S | E2 (c)(2), (c)(6), (c)(7) |
| HV3 | 77 | a photo can show an older formula | internal | no external claim; all other sections are ValueScope method |

### missing-data.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| MD1 | 17 | fat below 0.5 g is expressed as 0 g | S | E2 (c)(2) "If the serving contains less than 0.5 gram, the content shall be expressed as zero."; E6 |
| MD2 | 17 | foods under 5 calories meet "calorie free"; may be expressed as zero | S | E6; E2 (c)(1) |
| MD3 | 18 | declared zero gives zero %DV; "0 g" means below threshold | S | E6 |
| MD4 | 27 | protein nearest gram or "less than 1 gram" | S | E2 (c)(7) |
| MD5 | 28 | fibre below 1 g: "Less than 1 gram"/"Contains less than 1 gram", or left off with "Not a significant source of dietary fiber" | S | E2 (c)(6)(i) |
| **MD6** | 29 | "On supplement panels, an amount that rounds to 0% of the Daily Value is shown as 'Less than 1%'" | **C** | Same limit as SF6. Replace: `On supplement panels, a nutrient that has a Daily Reference Value and whose percentage rounds to zero is shown as "Less than 1%" or "< 1%".` |
| MD7 | 38 | "Not a significant source of..." for some nutrients; absence is not zero | S | E2 (c)(6)(i), (c)(8)(iii) |
| MD8 | 51-54 | %DV can use the declared or the unrounded amount | S | E6 (N14); E1 (b)(2)(iii)(B) for supplements. Arithmetic: 0.8 g < 1 g, consistent |

### nutrient-ratios.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| NR1 | 31 | vitamin D in micrograms and calcium in milligrams | S | E2 (c)(8)(iv) (IU is optional and additional, note 2) |
| NR2 | 62 | FDA lists protein 50 g, vitamin D 20 mcg, calcium 1,300 mg, iron 18 mg, potassium 4,700 mg | S | E7; E2 (c)(8)(iv), (c)(9) |
| NR3 | 62 | no-DV supplement ingredients marked "Daily Value Not Established" | S | E5 |
| NR4 | 69-75 | fish oil / algae oil labels may list EPA and DHA as separate lines; ratios are arithmetic | S | E11 (fish oil contains EPA and DHA; algal oils are a source of DHA, some also EPA). The "total fat" share needs a unit conversion, stated. No claim about needs or benefit |

### nutrients-per-calorie.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| NPC1 | 17 | calories are total energy from all sources in one serving | S | E9 |
| NPC2 | 30 | two servings give twice the calories | S | E9 |
| NPC3 | 37 | nearest 5 for 50 or less; nearest 10 above | S | E2 (c)(1) |
| NPC4 | 50 | under 5 calories "calorie free"; may be zero | S | E6; E2 (c)(1) |
| NPC5 | 58 | optional 9/4/4 footnote; 7.07 per gram for alcohol; not label-declared values | S | E6 (L12, N9); E2 (d)(10) "may be presented"; E2 (c)(1)(i) lists methods (4/4/9, Atwater, 2 per gram for soluble non-digestible carbohydrates). The article's "does not describe how manufacturers calculate calories" remains accurate |

### supplement-forms.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| SFm1 | 17 | no recommended amount means one unit | S | E5 |
| SFm2 | 18 | "2 capsules" serving: amounts are not per single capsule | S | E1 (as SF4) |
| SFm3 | 25-26 | net contents in weight, measure or numeric count; binders in the ingredient statement | S | E4 101.7(a) ("weight, measure, numerical count"); E6; E5. "Powders ... by weight, liquids by fluid measure, capsules by count" is descriptive (E4 (a) allows each) |
| SFm4 | 62 | label may name the source ("as" a compound); amount line is what you compare | S | E1 101.36(d) "Calcium (as calcium carbonate)"; (b)(2)(ii) weight of the dietary ingredient, "rather than that of calcium carbonate" |
| SFm5 | 34-47 | capsule, powder and softgel examples | S | arithmetic correct |

### vitamin-mineral-units.ts
| # | Line | Current text (short) | Status | Proposed text / basis |
|---|---|---|---|---|
| VM1 | 17-26 | FDA key: g, mg, mcg, mcg RAE, mcg DFE, mg NE, IU | S | E7; RAE/NE/DFE definitions also E2 (c)(8)(iv) notes 3, 5, 7. The 1,000-fold relations are SI facts |
| **VM2** | 27 | "FDA's supplement guide says the units must match those set for nutrition labeling" | **C** | E5 says "You should use ..." in one answer and "must be listed in terms of milligrams" for vitamin C in the example. The binding rule is E1 101.36(b)(2)(ii)(B). Replace: `Supplement Facts amounts for vitamins and minerals use the units set for nutrition labeling in 21 CFR 101.9(c)(8)(iv); FDA's supplement guide gives vitamin C in milligrams as an example.` |
| VM3 | 34 | RAE/DFE/NE are equivalents, not plain weights | S | E2 (c)(8)(iv) notes 3, 5, 7 (e.g. "1 DFE = 1 mcg naturally occurring folate = 0.6 mcg folic acid") |
| VM4 | 35 | IU is a different measure; do not compare with mcg without a checked conversion | S | E7; E2 note 2. Optional addition: `On labels, vitamin D may also be shown in IU in parentheses after the mcg amount (21 CFR 101.36(b)(2)(ii)(B)).` Do NOT add a conversion factor (unverified) |
| VM5 | 43-50 | Daily Value table (vitamin D 20 mcg, folate 400 mcg DFE, vitamin A 900 mcg RAE, calcium 1,300 mg, iron 18 mg, potassium 4,700 mg) | S | E7; E2 (c)(8)(iv) |
| VM6 | 51 | DVs are reference amounts used to calculate %DV | S | E7; E1 (b)(2)(iii)(B) |

**Tally: 72 statements. Supported 62 (of which 2 rest on the FDA Food Labeling Guide only: SS8, PQ4). Correction needed 10:
NF11, SF6, SF8, SS6, SS7, PQ5, PQ7, HV1, MD6, VM2. Unsupported 0.** Internal-method statements (NF14, HV3) are included
in the supported count and need no external source.

Cross-article note: SF6 and MD6 are the same defect, SS6 and PQ7 the same, SS7 and PQ5 the same. Fix once, apply twice.

## 5. Arithmetic check (all re-computed; no errors found)

| Article / line | Calculation | Result |
|---|---|---|
| nutrition-facts 50 | 10 g / 50 g | 0.2 = 20% OK |
| nutrition-facts 62 | 2 x 150 kcal | 300 kcal OK |
| serving-sizes 57 | 20/30 x 100; 25/45 x 100 | 66.7 g; 55.6 g OK |
| serving-sizes 63-64 | 20/160; 40/320 | 0.125 both OK |
| package-quantity 38-39 | 27/900 x 100; 16/500 x 100 | 3.0; 3.2 OK |
| package-quantity 42-43 | 27/30; 16/20; servings imply 30 g and 25 g | 0.9; 0.8 OK; "25 g against 30 g" consistent (900/30, 500/20) |
| package-quantity 46-47 | 24 x 30 = 720; 27/720; 18 x 20 = 360; 16/360 | 0.0375; 0.0444 OK |
| missing-data 47 | 3 g / 150 kcal | 0.02 OK |
| nutrient-ratios 20, 22 | 200/5; 60/500 | 40; 0.12 OK |
| nutrient-ratios 34-35 | 20/600; 600 mg = 600,000 mcg | 0.0333 mcg/mg; 0.0000333 OK |
| nutrient-ratios 51 | 200/4 | 50 OK |
| nutrient-ratios 55 | 200/5 and 4/0.1 | both 40 OK |
| nutrient-ratios 72-74 | 650/450; 450/650; 650/2,000 | 1.44; 0.69; 0.325 = about 33% (32.5%) OK |
| nutrients-per-calorie 20-21 | 24/120; x100 | 0.2 g/kcal = 20 g per 100 kcal OK |
| nutrients-per-calorie 40-42 | rounding to 5: 10 covers 7.5 to 12.5; 1/7.5; 1/12.5 | 0.133; 0.08 OK; 1/10 = 0.1 OK |
| how-reads 46-48 | 2,000 mg = 2 g > 1.4 g | OK |
| supplement-facts 68 | 200 mg / 2 | 100 mg OK |
| supplement-forms 35-36 | 200/2; 120/2 | 100 mg; 60 servings OK |
| supplement-forms 40-41 | 24/30 x 100; 900/30 | 80 g; 30 servings OK |
| supplement-forms 45-46 | 650/2; 450/2; 650/450 | 325; 225; 1.44 OK |
| vitamin-mineral-units 59-60 | 0.008 g x 1,000 | 8 mg OK |
| vitamin-mineral-units 63-65 | 10/20 | 0.5 = 50% DV OK |
| vitamin-mineral-units 69 | 20/600 | 0.033 mcg/mg OK |

Units are consistent in every example (mg with mg, mcg with mcg, or an explicit conversion). Units in worked results are
labelled ("mcg per mg", "g per kcal").

## 6. Owner editorial approval checklist

The owner must read and approve each item (tick when done):
1. [ ] **Apply the 10 corrections** in section 4 (NF11, SF6, SF8, SS6, SS7, PQ5, PQ7, HV1, MD6, VM2), or reject each with a reason.
   NF11 is the only one that currently states something the CFR contradicts; fix it before publication.
2. [ ] **Decide the source policy.** Corrected wording cites 21 CFR 101.9, 101.36 and 101.7. Either add the eCFR section URLs
   (E1, E2, E4) to `web/src/learn/sources.ts` and the article source lists, or keep wording attributed to the six FDA pages.
3. [ ] **Read these full paragraphs** (they carry regulatory content): nutrition-facts-label.ts l.26-27, 34-35, 42-46;
   supplement-facts-label.ts l.17, 25-26, 33-36, 43, 50, 57; serving-sizes.ts l.17-18, 25-26, 35-37, 45; package-quantity.ts
   l.17-21, 28; missing-data.ts l.17-18, 27-29, 38, 51-53; nutrients-per-calorie.ts l.17, 30, 37, 50, 58-59;
   supplement-forms.ts l.17-18, 25-26, 62; vitamin-mineral-units.ts l.17-27, 34-35, 42-51; how-valuescope-reads-labels.ts l.26;
   nutrient-ratios.ts l.31, 62, 69.
4. [ ] **Two statements rest on the Food Labeling Guide only** (guidance, 2013/2017 edition): the second dual-column column
   need not repeat the serving size (SS8) and net contents shown in both metric and U.S. customary units (PQ4). Keep with
   "FDA's guide says" attribution, or soften.
5. [ ] **Confirm the RACC choice**: leave unexpanded (current) or expand per SS2.
6. [ ] **Confirm no vitamin D IU conversion is added** (not verifiable; VM4 optional sentence adds only the label format).
7. [ ] **Confirm omega-3 wording** (NR4) is acceptable with NCCIH (E11) as the only evidence; ODS was not retrievable. No
   ODS-dependent claim remains in the articles.
8. [ ] **Update `docs/m34-sources.md`** notes: A2.3 and A2.6 are paraphrases; A1.6 is superseded by 101.9(f)(5); A6.7 should say
   "required when the line is omitted"; A8.2 is now verified; replace "21 CFR 101.105" by 101.7 in A8.3/A9.x. (Not done here:
   only this file was written.)
9. [ ] **Keep the draft banner** until items 1-8 are done, then follow `docs/m36-owner-actions.md` to remove banners and
   redeploy.
10. [ ] **Re-read the dated copy**: article dates are 2026-10-20; the CFR snapshot is as of 2026-10-15. Re-check if rules change
   (a 2025 annual CFR edition on govinfo agreed with eCFR on every passage used).

M36 residual items now: "per serving" supplement statements = verified (SF4, SFm2); "usually in milligrams" = accurate,
optional refinement (NF6); "as returned" quotes = re-checked (section 3).

## 7. Blocked sources

| Source | Result |
|---|---|
| ods.od.nih.gov fact sheets (Omega3FattyAcids HealthProfessional and Consumer, VitaminD HealthProfessional) | HTTP 403 with `curl` and a browser User-Agent; also 403 in M34 |
| ecfr.gov HTML pages via the WebFetch tool | 302 redirect to unblock.federalregister.gov (works with `curl`; the API works) |
| ecfr.gov `section=101.105` | "No matching content found" (404): the section does not exist; net quantity is 101.7 |
| ncbi.nlm.nih.gov/books/NBK56070 (NIH bookshelf) | reCAPTCHA interstitial, no content |
| medlineplus.gov/ency/article/002304.htm (guessed URL) | 404 |
| www.nccih.nih.gov/health/omega-3-supplements-what-you-need-to-know (guessed URL) | 404; the non-www NCCIH URL in E11 works |
| govinfo `CFR-2025-title21-vol2-sec101-105.xml` | returns an HTML error page, not a section (consistent with 101.105 not existing) |
| ODS-only claims: omega-3 DRI/AI statements, 1 mcg = 40 IU | NOT retrieved; not used in any article |
