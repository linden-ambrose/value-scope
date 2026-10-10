# Nutrition normalization and protein-per-dollar rules

Status: DESIGN ONLY. Type names (`NutrientBasisKind`, `Field`, `FieldState`, `RankStatus`, `UnrankableReason`, `UnverifiedReason`, `MatchConfidence`, ...) are defined in [data-contracts.md](data-contracts.md). Tables and columns: [database-design.md](database-design.md). Platform unknowns use `UNVERIFIED (Un)` and are listed in [architecture.md section 14](architecture.md#14-unverified-registry-and-recommended-checks).

## 1. Purpose and invariants

The only quantity users care about is **total protein in the thing they buy, divided by what they pay**. The prototype ranked `nutrition.protein_g / price` where `protein_g` was whatever basis the source used (its own printed NOTE admits it may be per serving). That is the central defect to eliminate.

Hard invariants (each has a golden test in milestone M2):

1. **I1.** A per-serving or per-100g amount is never treated as a package total. Only formulas F1 to F4 (section 6) produce `totalProteinG`.
2. **I2.** One `NutritionFacts` has exactly one basis. Mixed bases are detected and rejected (`basisIssue: 'mixed'`), never merged.
3. **I3.** Missing is not zero. `null` nutrient = missing; `0` is a real measurement.
4. **I4.** Only `verified` or `high` match confidence plus fully `verified` quantity inputs can produce `ranked`. Everything else is `ranked_unverified` (shown separately, never labelled verified) or `unrankable` with machine-readable reasons.
5. **I5.** Mass and volume are never converted into each other (no density guessing).
6. **I6.** Money stays integer minor units; no float arithmetic on prices.

## 2. Canonical model

Symbols used in formulas:

| Symbol | Meaning | Source type |
|---|---|---|
| `P` | grams of protein per basis (`NutrientAmounts.proteinG`) | `NutritionFacts` |
| `basis` | `per_100g`, `per_100ml`, `per_serving`, `per_package` | `NutrientBasisKind` |
| `s` | serving size quantity (g or ml) when `basis = per_serving` | `ServingSize.quantity` |
| `p` | pieces per serving (`ServingSize.piecesPerServing`) | `ServingSize` |
| `S` | servings in ONE retail unit | `PackagingFacts.servingsPerPackage` or derived |
| `m` | individually wrapped pieces in ONE retail unit | `PackagingFacts.pieceCount` |
| `C` | retail units in the offer (pack count), integer >= 1 | `PackagingFacts.packCount` |
| `N_u` | net content of ONE retail unit | `PackagingFacts.unitNetQuantity` |
| `N_t` | net content of the WHOLE offer = stated total, else `N_u * C` | derived |
| `price` | total price of the whole offer in minor units | `ObservedOffer.price` |

The four bases:

| Basis | Meaning | Typical source | Needs for package total |
|---|---|---|---|
| `per_100g` | protein per 100 g of product | USDA branded `foodNutrients` (UNVERIFIED U11), OFF `*_100g` | `N_t` in mass |
| `per_100ml` | protein per 100 ml of product | USDA branded liquids (UNVERIFIED U11), OFF `*_100g` of liquids (OFF reports per 100 g or ml; the adapter records which from the product quantity unit, otherwise `basis_unknown`) | `N_t` in volume |
| `per_serving` | protein per labelled serving | listing nutrition panel, OFF `*_serving`, USDA `labelNutrients` | `S` and `C` |
| `per_package` | protein per ONE retail unit (not the multipack) | single-serve containers whose panel says "per container" | `C` |

Quantities that must be recorded when available (all via `Field<>`, see data-contracts.md section 4): serving size (value + unit + household text + pieces), servings per package, net package weight/volume, pack count (multipack), unit net weight, approximation flag, range flag, provenance (`DataSource` + `ExtractionMethod`), and match confidence.

## 3. Unit conversion table (exact factors)

All conversions go through base units: **grams** for mass, **millilitres** for volume. Factors are exact definitions (avoirdupois pound = 0.45359237 kg by international agreement; US gallon = 231 cubic inches = 3.785411784 L).

| Unit code | Kind | Factor to base | Notes |
|---|---|---|---|
| `mg` | mass | 0.001 g | |
| `g` | mass | 1 g | |
| `kg` | mass | 1000 g | |
| `oz` | mass | 28.349523125 g | avoirdupois ounce (= 453.59237 / 16). A bare "oz" next to a liquid cue (see below) is `fl_oz` |
| `lb` | mass | 453.59237 g | `lbs`, `pound(s)` |
| `ml` | volume | 1 ml | |
| `l` | volume | 1000 ml | |
| `fl_oz` | volume | 29.5735295625 ml | US fluid ounce (= 3785.411784 / 128) |
| `cup` | volume | 236.5882365 ml | US cup (= 3785.411784 / 16) |
| `tbsp` | volume | 14.78676478125 ml | US tablespoon (fl oz / 2) |
| `tsp` | volume | 4.92892159375 ml | US teaspoon (tbsp / 3) |
| `pt` | volume | 473.176473 ml | US pint |
| `qt` | volume | 946.352946 ml | US quart |
| `gal` | volume | 3785.411784 ml | US gallon |
| `piece` | count | n/a | never converted to mass or volume |

Rules:

- Imperial volume (UK) units are not supported in v1 (`unit_unsupported`); marketplace is US only.
- "oz" disambiguation: `fl oz`, `fl. oz.`, `fluid ounce(s)` -> `fl_oz`. Plain `oz`/`ounce(s)` -> mass `oz`, unless the same record's basis is `per_100ml` or the quantity cue is attached to a liquid unit context from the structured field (`size` in `fl oz`). If a plain `oz` appears on a product whose nutrition basis is `per_100ml`, the quantity is `ambiguous` (`conflicting_sources`) and the item is `unrankable: volume_density_required`.
- Conversion is a pure function `toBase(q: Quantity): { kind: 'mass'; g: number } | { kind: 'volume'; ml: number } | { kind: 'count'; n: number }`.
- Never convert across kinds (I5). A per-100g basis with only a volume net content is `unrankable: volume_density_required`; so is a per-100ml basis with only a mass net content. Exception: none in v1 (no density table).

## 4. Parsing rules (locale-safe)

### 4.1 Decimal strings

The prototype's `parse_number` removes every comma (`"12,50"` becomes `1250.0`; open defect, test `test_parse_number_european_decimal_comma` is `xfail strict`) and `_float` uses `\d+(?:\.\d+)?` with no sign (`"-5"` becomes `5.0`; open defect, test `test_float_negative` is `xfail strict`). Do not fix Python. The TypeScript contract:

```ts
export type ParseOk = { readonly ok: true; readonly value: number; readonly decimals: number };
export type ParseErr = { readonly ok: false; readonly reason: 'empty' | 'no_number' | 'range' | 'negative' | 'ambiguous_separator' | 'not_finite' | 'price_invalid' };
// 'negative' and 'price_invalid' are produced ONLY by parseAmount / parsePriceMinor; the generic parseDecimalString keeps the sign.
export type SeparatorHint = { decimal: '.' | ','; group: ',' | '.' };

/** Pure. Signed (returns -5 for "-5"). No Number() on raw text, no float multiplication on money. Marketplace 'US' => hint { decimal: '.', group: ',' }. */
export function parseDecimalString(input: string, hint: SeparatorHint): ParseOk | ParseErr;
/** Amounts (nutrients, quantities): rejects negatives and ranges. */
export function parseAmount(input: unknown, hint: SeparatorHint): ParseOk | ParseErr;
/** Prices: returns integer minor units via decimal-string arithmetic; > exponent decimals (except trailing zeros) => 'price_invalid'. */
export function parsePriceMinor(input: unknown, currency: CurrencyCode, hint: SeparatorHint): { ok: true; amountMinor: number } | ParseErr;
```

Algorithm for `parseDecimalString` (deterministic):

1. Trim; replace NBSP/thin spaces with a plain space; strip currency symbols (`$ US$ € £ ¥`), ISO codes (`USD EUR ...`) and unit words adjacent to the number.
2. If the text matches `\d\s*[-–]\s*\d` -> `range` (a hyphen BETWEEN digits is a range separator). Otherwise a `-` or `−` immediately before the first numeric token is a sign: the generic `parseDecimalString` returns it as a negative value (`"-5"` -> `{ok:true, value:-5}`); the wrappers `parseAmount` and `parsePriceMinor` turn any negative value into `{ok:false, reason:'negative'}`. Explicit `+` is ignored.
3. Take the first numeric token `[0-9][0-9., ]*[0-9]|[0-9]`. Spaces inside the token are a third kind of grouping separator.
4. **Both `.` and `,` occur.** The LAST of the two is the decimal separator and must occur exactly once; the other kind is grouping. The integer part (everything before the decimal separator) must satisfy the **grouping-structure rule** (below) or the result is `ambiguous_separator`. Digits after the decimal separator must be plain digits.
5. **One separator kind occurs more than once.** It is grouping and the whole token must satisfy the grouping-structure rule, otherwise `ambiguous_separator` (`1,299,999` -> 1299999; `1.2.3` -> `ambiguous_separator`).
6. **One separator kind occurs exactly once** (and no spaces): it is *grouping* only if ALL of: exactly 3 digits follow it, it equals `hint.group`, and the head before it has 1 to 3 digits without a leading zero (`1,299` under US -> 1299; `1.299` under a `group='.'` locale -> 1299). Otherwise it is the *decimal* separator (`12,50` -> 12.50; `1.299` under US -> 1.299; `0,500` -> 0.5, a leading zero before the separator means decimal, never grouping).
7. **Spaces present:** the spaces are grouping and must satisfy the grouping-structure rule over the integer part; a single `.` or `,` in the token is then the decimal separator (rule 6's inference does not apply).
8. Any other shape -> `ambiguous_separator`.

Grouping-structure rule: when a grouping separator splits the integer part, the head has 1 to 3 digits and EVERY following group has exactly 3 digits. (`1,29` fails: head `1`, group `29`.)

`parsePriceMinor` additionally returns `price_invalid` when the parsed value has more decimals than the currency exponent (ignoring trailing zeros) or is not finite; `parseAmount`/`parsePriceMinor` return `negative` for a negative value. (`price_invalid` is in the `ParseErr` union above.)

Vectors, each checked by hand against the final rules (hint US = decimal `.`, group `,` unless stated; "wrapper" = `parseAmount`/`parsePriceMinor`):

| Input | Hint | Rule path | Result |
|---|---|---|---|
| `"$1,299.99"` | US | strip `$` -> `1,299.99`; rule 4: last kind `.` once = decimal; integer `1,299` = head `1` + group `299` OK | 1299.99 (prototype: same) |
| `"1.299,99"` | any | rule 4: last kind `,` once = decimal; integer `1.299` OK | 1299.99 |
| `"1.234,56"` | any | rule 4 as above | 1234.56 |
| `"1.234.567,89"` | any | rule 4: decimal `,`; integer `1.234.567` = head `1` + `234` + `567` OK | 1234567.89 |
| `"1,29.9"` | US | rule 4: decimal `.` once; integer `1,29` = head `1` + group `29` (not 3 digits) FAILS | `ambiguous_separator` |
| `"1.2.3"` | any | rule 5: `.` repeated; head `1` + group `2` FAILS | `ambiguous_separator` |
| `"12,345,678"` | any | rule 5: `,` repeated; head `12` + `345` + `678` OK | 12345678 |
| `"1 299,99"` | any | rule 7: space grouping, head `1` + `299` OK; single `,` = decimal | 1299.99 |
| `"12,50"` | US | rule 6: 2 digits follow, not 3 -> decimal | 12.5 (prototype: 1250.0, defect) |
| `"1,234"` | US | rule 6: 3 digits follow, equals group `,`, head `1` no leading zero -> grouping | 1234 |
| `"1,500"` | US | rule 6 as above | 1500 |
| `"0,500"` | US | rule 6: head `0` has a leading zero -> decimal | 0.5 (`parsePriceMinor` -> 50 minor, trailing zeros allowed) |
| `"0.500"` | US | rule 6: `.` is the decimal kind of the hint, not group -> decimal | 0.5 |
| `"1,5"` | US | rule 6: 1 digit follows -> decimal | 1.5 |
| `"1.299"` | `group='.'` locale | rule 6: 3 digits, equals group, head `1` OK -> grouping | 1299 |
| `"+5"` | any | rule 3 ignores `+`; no separators | 5 |
| `"-5"` | any | sign detected (rule 2), no separators | generic `parseDecimalString`: -5; wrapper: `negative` (prototype `_float`: 5.0, defect) |
| `"−5"` (U+2212) | any | as `"-5"` | generic: -5; wrapper: `negative` |
| `"USD 12"` | US | strip code; no separators | 12 |
| `"10-12 g"` | any | rule 2: hyphen between digits | `range` |
| `"free"`, `""` | any | no numeric token / empty | `no_number` / `empty` |
| `"12.999"` | US, price | rule 6: `.` once, 3 digits follow but `.` is not `hint.group` -> decimal 12.999; `parsePriceMinor`: 3 decimals, last digit not zero | `price_invalid` |
| `"12.990"` | US, price | as above; trailing zero ignored | 1299 minor |

Known limitation (M2 QA, deliberately NOT changed in the M0 parser): the generic parser returns the FIRST numeric token after stripping words, so free text with several numbers parses to the first one (`"per 100g: 21.5g"` -> 100, `"1 lb 4 oz"` -> 1, `"5 to 10"` -> 5, `"Was $10.00 now $8.00"` -> 10), like the prototype. Free-text sources (`listing_embedded`, titles) can never be `verified` (section 9), so this cannot create a verified ranking; the M4 listing-nutrition adapter MUST reject text containing a second numeric token or use unit-anchored extraction before calling the parser.

The adapter prefers a structured numeric price field over parsing text. Currency symbols/codes in text only set `currency` when unambiguous (`$` -> `USD` only for marketplace `US`).

### 4.2 Quantity and packaging cues (title and structured text)

Patterns are applied to the title (and bullet text when the adapter provides it). Every match becomes a `QuantityCue` (data-contracts.md section 5) with `approximate` and `isRange` flags; the normaliser then resolves cues into `PackagingFacts`. Patterns (case-insensitive; `fl oz` before `oz`, `mg` before `g`, `ml` before `l`):

| Cue kind | Patterns | Notes |
|---|---|---|
| `unit_net` | `<n> <mass/volume unit>` | e.g. `16 oz`, `2 lb`, `12 fl oz`, `1.5kg` |
| `pack_count` | `pack of <n>`, `<n>[- ]pack`, `<n> pk`, `case of <n>`, `<n> x <qty>`, `<n>-count (pack)` | `<n> x <qty>` yields `pack_count = n` and `unit_net = qty` |
| `piece_count` | `<n> count`, `<n> ct`, `<n> bars/packets/pieces/servings` | "count" alone is ambiguous between pieces in one box and number of boxes |
| `servings` | `<n> servings`, `about <n> servings per container` | |
| `total_net` | `<qty> total`, `(<qty> total)`, `total <qty>` | |
| approximation | prefix `approx.`, `approximately`, `ca.`, `about`, `~` before a quantity | sets `approximate = true` |
| range | `<a>-<b> <unit>`, `<a> to <b> <unit>` | sets `isRange = true` |

Interpretation rules for multiplicity (the multipack decision table, evaluated in order):

| # | Evidence | Result for `packCount C` |
|---|---|---|
| M1 | Structured pack-count field (provider "unit count"/"number of items" style field) | `verified`, value as given |
| M2 | Exactly one distinct `pack_count` cue value, no conflicting `piece_count` interpretation | `unverified` (`text_parse`), reason `pack_count_inferred` |
| M3 | `pack_count` cue and a `piece_count` cue with different values (e.g. "12 Count (Pack of 2)") and no structured field | `ambiguous` (`multiple_cues`) -> `unrankable: multipack_ambiguous` |
| M4 | `N x qty` form (e.g. `6 x 12 oz`) | `C = N`, `N_u = qty`, `unverified` unless a structured quantity agrees within 2 percent |
| M5 | No multiplicity cue at all | `C = 1`, `unverified` with `ExtractionMethod: 'default'` and the **single-unit default exemption**: this state does not downgrade `ranked` to `ranked_unverified` |
| M6 | Cue words present (`pack`, `bundle`, `case`, `set`, `variety`, `x <n>`) but no number extractable | `ambiguous` -> `multipack_ambiguous` |

Net quantity resolution:

| # | Evidence | Result |
|---|---|---|
| Q1 | Structured net-content field with explicit unit ("net weight", "size", "unit size") | `unitNetQuantity` or `totalNetQuantity` `verified` |
| Q2 | Structured generic "item weight" field | `unverified` (`unconfirmed_unit_scope`), public reason `unit_scope_unconfirmed`: may include packaging (shipping weight). Never `verified` |
| Q3 | Exactly one `unit_net` cue in the title | `unverified` (`text_parse`) unless a structured quantity agrees within 2 percent after conversion (accounting for `C`), then `verified` |
| Q4 | Two or more different `unit_net` cues not explained by `C` (e.g. 16 oz and 20 oz) | `ambiguous` -> `net_quantity_ambiguous` |
| Q5 | A structured quantity and a title cue that differ by exactly the factor `C` (title 16 oz, structured 64 oz, `C = 4`) | consistent: structured is the total, title is per unit; both recorded, state `verified` |
| Q6 | `isRange` cue (`400-500 g`) | `ambiguous` (`range`) -> `net_quantity_ambiguous` |
| Q7 | `approximate` cue (`approx. 500 g`) | `unverified` (`approximate`), reason `quantity_approximate` |
| Q8 | Only a `piece` quantity, or an unrecognised unit | `unit_unsupported` for mass/volume formulas |
| Q9 | Nothing | `missing` -> `net_quantity_missing` |

`N_t`: if `totalNetQuantity` is present use it; else `N_u * C`. If both exist and differ by more than 2 percent -> `ambiguous`.

## 5. Basis determination per source

### 5.1 USDA FoodData Central (branded)

Search is `POST /foods/search` with `dataType: ["Branded"]`, `pageSize: 20` (prototype, preserved). The prototype stored `foodNutrients` amounts next to `servingSize` without a basis column. For branded records the nutrient `amount` is expressed per 100 g (solids) or per 100 ml (liquids), while `labelNutrients` is per serving (UNVERIFIED U11: confirm against the FDC API guide and a recorded fixture; the prototype test fixture, protein `80.0` with `servingSize 30 g`, is consistent with per 100 g). Adapter rule:

| `servingSizeUnit` (normalised, case-insensitive) | Basis for `foodNutrients` amounts | `serving` kept as information |
|---|---|---|
| `g`, `grm` | `per_100g` | `servingSize` + unit, `householdServingFullText` |
| `ml`, `mlt` | `per_100ml` | same |
| absent or other | `basisIssue: 'unknown'` -> record stored, ranking reason `basis_unknown` | |

(The exact codes are UNVERIFIED U11; unknown codes fall into the last row, never guessed.) If `labelNutrients` protein is present with a numeric `servingSize`, the adapter MAY cross-check `P_per_100g * s / 100` against the label value (tolerance 15 percent, due to label rounding); disagreement downgrades the record's nutrients to `unverified` (`why: 'unconfirmed_unit_scope'`).

Nutrient ids (preserved from `USDA_NUTRIENT_IDS`): calories {1008, 2047, 2048} (first Energy entry in array order wins, per the prototype), protein {1003}, fat {1004}, carbs {1005}, fiber {1079}, sugar {2000, 1063}, sodium {1093 (mg)}.

Duplicate branded records for one GTIN: the prototype enricher chose the highest `fdcId`; `macro_search_test.dedupe_products` chose the newest `publishedDate`/`publicationDate`. TypeScript: newest `publishedDate` (fallback `modifiedDate`, then highest `fdcId`), one rule shared by both call sites.

### 5.2 Open Food Facts

Prototype `_off_nutrition` used, per nutrient, the first of `*_serving`, `*_100g`, bare key, so one result could contain protein per serving next to carbs per 100 g (characterised by `test_off_nutrition_prefers_serving_over_100g`). **Fix:** choose ONE basis per product:

1. If `proteins_100g` is present -> basis `per_100g` (or `per_100ml` when OFF's `product_quantity_unit` or `quantity` indicates a liquid; otherwise `basis_issue unknown` for that record) and read ALL nutrients from the `*_100g` keys only.
2. Else if `proteins_serving` is present AND `serving_quantity` is a positive number -> basis `per_serving` with `serving = { quantity: serving_quantity (g unless serving_size text says ml), householdText: serving_size }`, and read ALL nutrients from the `*_serving` keys only.
3. Else the bare `proteins` key has no stated basis -> `basisIssue: 'unknown'`.

A nutrient absent at the chosen basis is **missing**, not borrowed. (Converting between bases via serving mass is allowed only inside the adapter as an explicit `calculated` step and is not done in v1.) Sodium: OFF reports grams; multiply by 1000 for `sodiumMg` (prototype, preserved). Fields are `value` keys; `_value`/`_unit` suffix semantics UNVERIFIED (U12), covered by fixtures. A text match with zero nutrient values is not a match (prototype, preserved).

### 5.3 Listing-embedded nutrition

Prototype `_extract_brightdata_nutrition` scanned `nutrition`, `nutrition_facts`, `nutritionFacts`, `nutrients`, `nutritional_information`, `nutritionalInformation` containers recursively (depth <= 5, lists <= 100), required >= 2 of {calories, protein, carbs, fat}, and used `_float`, which ignores units and signs. TypeScript (inside the search adapter, then persisted as `nutrition_records` with `source = 'listing_embedded'`):

- Preserve the container key list, the depth/size bounds, and the >= 2 useful macros threshold.
- Parse each value with unit awareness: `"20 g"` -> 20 g; `"20000 mg"` -> 20 g; `"200 kcal"`; sodium to mg. A bare number takes the nutrient's canonical unit. Negative or unparseable -> missing.
- Detect the basis from the container text/keys: `per serving`, `amount per serving`, `% daily value` panels -> `per_serving` (serving from `Serving Size`); `per 100 g`, `per 100g` -> `per_100g`; `per 100 ml` -> `per_100ml`; `per container`/`per package` -> `per_package`. Different phrases for different nutrients -> `basisIssue: 'mixed'` (record stored, ranking reason `basis_mixed`). No phrase -> `basisIssue: 'unknown'` (`basis_unknown`). The prototype assumed nothing and recorded nothing.
- `Servings Per Container` (or equivalent) populates `servingsPerPackage` (`verified`, structured).
- Match confidence for this source is **at most `high`** (`MatchMethod: 'listing_embedded'`, score 100 as in the prototype `match_score=100.0`, but never `verified`): the panel is the seller's own label and may belong to another variant of a multi-variant listing. It is `high` when the basis is identified and the record lists no variations, `medium` when the record lists variations (observed field `variations`). If the basis is not identified the lookup continues to USDA/OFF. Only a GTIN equality (`barcode_exact`) is `verified`.

### 5.4 Label extraction (future source; contracts only)

A future `NutritionLabelProvider` (provider-budget.md section 15) may read the nutrition panel from listing/product-page text, label images (OCR or a vision model) or manual curation. It supplements USDA/OFF and feeds the same canonical model: one basis per record (mixed panels are `basisIssue: 'mixed'`), the same serving and servings-per-package rules, the same formulas F1 to F4. Provenance is stored on the `nutrition_records` row (image URL, extraction method, model, version, extraction confidence, confirmation). Rules specific to this source:

- Match confidence is at most `high`, never `verified` (tiers in data-contracts.md section 8).
- Extracted nutrient fields are `unverified` (`why: 'extracted_from_image'`) unless the label is `human`-confirmed or `barcode_bound` (the same image yields a GTIN equal to the product's GTIN-14), in which case the confirmed fields are `verified`. An unconfirmed extraction therefore yields at most `ranked_unverified` with reason `label_extracted`; a confirmed one can reach `ranked` when the basis is identified and every other gating input is verified.
- Unit confusion (g vs mg, per serving vs per container) is the dominant OCR risk: the plausibility checks of section 6 apply unchanged and a violation makes the item `unrankable: implausible_value`.
- Precedence and conflicts: listing-embedded, exact-GTIN USDA/OFF, `label_extraction`, fuzzy USDA, fuzzy OFF. The orchestrator stops at the first usable candidate, so the conflict rules below apply only when more than one candidate was actually evaluated (cross-check mode `LABEL_CROSSCHECK_ENABLED`, default false, or a stored extraction meeting an exact-GTIN candidate). If protein from two sources differs by more than 15 percent after conversion to a common basis, an exact-GTIN USDA/OFF value wins over an extraction; a human-confirmed or barcode-bound extraction wins over a fuzzy match; otherwise the field is `ambiguous` (`conflicting_sources`) and the item is `unrankable`.

## 6. Total package protein: formulas, inputs, computability

Let `g(q)` be `toBase(q)` in grams and `ml(q)` in millilitres. All formulas return grams of protein for the WHOLE offer.

| Id | Basis | Formula | Required inputs | Computable when |
|---|---|---|---|---|
| F1 | `per_100g` | `total = P * g(N_t) / 100` | `P`, `N_t` as mass | `N_t` resolvable to grams |
| F2 | `per_100ml` | `total = P * ml(N_t) / 100` | `P`, `N_t` as volume | `N_t` resolvable to millilitres |
| F3 | `per_serving` | `total = P * S * C` | `P`, `S` (per unit), `C` | `S` resolvable by the order below |
| F4 | `per_package` | `total = P * C` | `P`, `C` | `C` known (default 1 allowed by M5) |

Servings `S` per unit for F3, first success wins:

| Step | Rule | State of `S` |
|---|---|---|
| S1 | Explicit servings per container, structured (listing panel, label) | `verified` |
| S2 | Derived `S = g(N_u) / g(s)` (both mass) or `ml(N_u) / ml(s)` (both volume), never mixed | `calculated`; state = weakest of `N_u`, `s` |
| S3 | Piece path: serving is `p` pieces and `m` pieces per unit are known: `S = m / p` | weakest of inputs; `m` from a title cue is `unverified` (reason `servings_inferred`) |
| S4 | None of the above | `missing` -> `servings_per_package_missing` (plus `serving_size_missing` when `s` is absent and S2 was the only hope) |

Cross-check (S1 vs S2 when both are available): `|S_explicit - S_derived| <= max(1, 0.05 * S_derived)` passes and `S_explicit` is used (labels round "about N servings"); otherwise `ambiguous` (`conflicting_sources`) -> `unrankable: servings_count_conflict`. A passed cross-check is recorded in `computation.notes`.

Never allowed:

- Using `P` of a `per_serving` basis as the package total (I1). If `S` is unavailable the item is unrankable, never "assume 1 serving".
- Using shipping/gross weight as `N_u` (Q2 keeps it `unverified`).
- Dividing price by `C` to compensate for a missing `C`.

Plausibility checks (all lead to `unrankable: implausible_value`):

- `P > 100` for `per_100g`/`per_100ml`.
- `per_serving` with mass serving: `P > 1.05 * g(s)`.
- `total > 1.05 * g(N_t)` when `N_t` is mass (protein cannot outweigh the product).
- `proteinPerDollar > 100` (heuristic ceiling; UNVERIFIED tuning, M2 fixtures).

## 7. Price normalisation

| Rule | Detail |
|---|---|
| Source | The offer's displayed buy price for the whole offer (all `C` units) in minor units + ISO currency. List price (strike-through), unit price text and "typical price" are informational and never used for ranking |
| Excluded | Shipping, tax, coupons ("clip coupon"), Subscribe & Save, bundle-and-save, trade-in, cart-only discounts. Used only if the listing labels the displayed price as such AND the adapter flags `priceState: 'unverified'`; v1 ignores them |
| Currency | Must equal the marketplace currency (`US` -> `USD`) -> else `unrankable: currency_mismatch`. A price with no currency is assumed to be the marketplace currency, `unverified` (`currency_assumed`), `ranked_unverified` at best |
| Validity | `null` -> `price_missing`; `<= 0`, non-integer minor units, unparseable, or more decimals than the currency exponent -> `price_invalid`; age beyond `offerPrice.staleMs` -> `price_expired`; `availability = 'out_of_stock'` -> `unavailable` |
| Per-pack price | `pricePerPackMinor = round_half_up(priceMinor / C)`; display only. The ranking metric always uses the whole-offer price against the whole-offer protein |
| Arithmetic | Parse to integer minor units from decimal strings; compute ratios in doubles only at the final step |

The prototype's `extract_price` returned a bare float: it ignored currency, took the first positive of `final_price, current_price, price, buybox_price, buy_box_price, discounted_price, sale_price` (then nested `pricing`, `price_data`, `buybox`, `buy_box`, `offer`, `offers`), and let `parse_number` swallow `"12,50"`. Its key-priority idea is preserved inside the Bright Data adapter (fixture-tested), but currency, state and minor units are now explicit, and unstructured text prices are `unverified`.

## 8. Metrics, precision and rounding

```
priceMajor              = priceMinor / 10^exp            (exp from MINOR_EXPONENT; USD = 2)
proteinPerDollar        = totalProteinG * 10^exp / priceMinor            [g protein per currency unit]
costPerGramProteinMinor = priceMinor / totalProteinG                     [minor units per g protein; a rate]
productGramsPerDollar   = g(N_t) * 10^exp / priceMinor                   [only when N_t is mass; else null]
```

- Internal values stay as doubles; round only when building the public view: `totalProteinG` to 1 decimal, `proteinPerDollar` to 3 decimals (half up), `costPerGramProteinMinor` to 2 decimals, `productGramsPerDollar` to 1 decimal. Sorting uses unrounded values; ties break by `price.amountMinor` asc, `totalProteinG` desc, `productId` asc (deterministic).
- Conversion factors are used at full precision and rounded once at the end (no intermediate rounding).
- Worked-example values below are rounded to 3 decimals; golden tests assert `toBeCloseTo(x, 3)` on the unrounded value plus the exact rounded display value.

## 9. Gating: `ranked` vs `ranked_unverified` vs `unrankable`

Evaluate in this order (steps 0 to 5 collect ALL reasons in this priority order; the first is the primary reason):

| Step | Check | Failing reason(s) |
|---|---|---|
| 0 | Identity | `identity_unreliable` if `identity_kind = 'unidentified'` |
| 1 | Price | `price_missing`, `price_invalid`, `price_expired`, `currency_mismatch`, `unavailable` |
| 2 | Nutrition lookup/match | `nutrition_pending` (no lookup row yet, or `in_progress`/`retry_wait`), `nutrition_not_found` (`no_match`), `nutrition_lookup_failed` (`failed`), `low_confidence_match` (confidence `low`) |
| 3 | Basis | `basis_unknown`, `basis_mixed` |
| 4 | Protein | `protein_missing`, `protein_zero`, `implausible_value` |
| 5 | Quantity for the basis formula (section 6) | `net_quantity_missing`, `net_quantity_ambiguous`, `unit_unsupported`, `volume_density_required`, `multipack_ambiguous`, `serving_size_missing`, `servings_per_package_missing`, `servings_count_conflict`, `implausible_value` |
| 6 | Gate (only if steps 0 to 5 pass) | see below |

Gate:

- `ranked`: match confidence in {`verified`, `high`} (a listing-embedded panel is `high` at best) AND every *gating field* is `verified` AND identity kind is `asin` AND price `state = 'verified'`. Gating fields: protein amount, basis, and each quantity input of the chosen formula (`N_t` or `S`, `C`). `C = 1` by M5 is exempt.
- `ranked_unverified`: all inputs present and consistent (computable) but at least one gating field is `unverified`, OR match confidence is `medium`, OR identity is `url`/`raw`, OR price is `unverified`. The item lists its `unverifiedReasons`: `match_confidence_medium`, `quantity_inferred` (title-parsed `N`), `quantity_approximate`, `pack_count_inferred`, `servings_inferred`, `currency_assumed`, `price_unverified`, `identity_not_asin`, `unit_scope_unconfirmed` (item-weight quantities, label cross-check disagreement), `label_extracted` (future `label_extraction` values without human or barcode confirmation). Every `UnverifiedWhy` of a gating field maps to exactly one of these (mapping table in data-contracts.md section 11), so `unverifiedReasons` is never empty for a `ranked_unverified` item.
- `ambiguous` or `missing` anywhere -> `unrankable`, where "anywhere" means among the gating fields above (protein amount, basis, and each quantity input of the CHOSEN formula). An ambiguous or missing net quantity does not block F3/F4 when the servings `S` (and pack count `C`) are resolved, because net quantity is not an input there; it does block F1/F2, where it is `N_t` (Overseer decision, M0). Confidence `low` -> `unrankable: low_confidence_match` (a `low` guess is never shown as a ranked number).

Non-gating warnings (`RankWarning`) attached to any ranked or unverified item: `price_stale` (price older than `offerPrice.freshMs` but not expired), `nutrition_stale` (match older than `nutritionMatched.freshMs`), `page_attribution_unknown` (the item's `page` is null).

Prototype exclusion behaviours preserved (as `unrankable` instead of silent skip): no price or price <= 0, status not matched, protein `None`, protein <= 0, no nutrition row.

Human text for reasons (public `message`; English, no provider terms):

| Code | Message |
|---|---|
| `price_missing` | No price was found for this listing. |
| `price_invalid` | The listing price could not be read reliably. |
| `price_expired` | The price is too old to compare. |
| `currency_mismatch` | The price is not in the marketplace currency. |
| `unavailable` | This product is out of stock. |
| `identity_unreliable` | This listing has no reliable product identifier. |
| `nutrition_pending` | Nutrition data is still being looked up. |
| `nutrition_not_found` | No nutrition data was found for this product. |
| `nutrition_lookup_failed` | Nutrition lookup failed; it will be retried. |
| `low_confidence_match` | The nutrition data match is too uncertain to use. |
| `protein_missing` | The matched nutrition data has no protein value. |
| `protein_zero` | The matched nutrition data lists 0 g protein. |
| `basis_unknown` | The nutrition data does not say what amount it refers to. |
| `basis_mixed` | The nutrition data mixes different amounts (e.g. per serving and per 100 g). |
| `serving_size_missing` | The serving size is unknown. |
| `servings_per_package_missing` | The number of servings per package is unknown. |
| `servings_count_conflict` | The stated number of servings conflicts with the package size. |
| `net_quantity_missing` | The package weight or volume is unknown. |
| `net_quantity_ambiguous` | The package weight or volume is stated inconsistently or as a range. |
| `unit_unsupported` | The package size uses a unit we cannot convert. |
| `volume_density_required` | Weight and volume cannot be converted without the product density. |
| `multipack_ambiguous` | The number of units in the pack is unclear. |
| `implausible_value` | The numbers do not add up (for example more protein than product). |

### 9.1 Verification labels (frontend)

The item's `verification` object (data-contracts.md section 11, `ItemVerification`) is computed by the serialiser. The client only maps flags to labels:

| Flag | True when | Label that may be shown |
|---|---|---|
| `verification.allVerified` | all of nutrition, quantities, price, ranking and an ASIN identity | generic badge "Verified" |
| `verification.nutrition` | match confidence `verified` | "Nutrition verified" (nutrition only) |
| `verification.quantities` | serving size, servings per package and net quantity all `verified` | "Quantities verified" |
| `verification.price` | price state `verified` | "Price verified" |
| `verification.ranking` | `rankStatus = 'ranked'` | no badge; wording "Ranked" |

Rules:

- (a) The generic badge "Verified" is shown ONLY when `verification.allVerified === true`.
- (b) "Nutrition verified", "Quantities verified" and "Price verified" may be shown when the matching flag is true, always worded as a statement about that input only, never as a ranking claim.
- (c) `ranked` with `allVerified === false` shows "Ranked" plus a "high-confidence nutrition match" note, never "Verified".
- (d) `ranked_unverified` shows "Ranked with unverified inputs" followed by the human text of every `unverifiedReasons` entry, even when `verification.nutrition === true`.
- (e) `unrankable` shows no verified badge for the ranking; a nutrition-only chip ("Nutrition verified") is allowed when `verification.nutrition === true`.
- (f) A stale or expired price (`price_stale` / `price_expired`) never loses its age label because a verified badge is shown. `price_stale` and `nutrition_stale` warnings may coexist with `allVerified === true` (a stale observation keeps state `verified`) and must still be rendered next to the badge.
- (g) A `ranked` item whose match is `high` (not `verified`) or whose single-unit pack count was defaulted has `ranking === true` but `nutrition` or `quantities` false, so `allVerified === false`: rule (c) applies, and a per-input chip ("Nutrition verified" / "Quantities verified") appears only for the inputs whose own flag is true.

## 10. Match confidence (reference)

Tiers and thresholds: [data-contracts.md section 8](data-contracts.md#8-nutrition-facts-and-matches-shared-shapes-internal-persistence). Scoring is a port of the prototype:

- `normalizeText`: lower-case, `&` -> ` and `, non-alphanumerics -> space, drop `STOP_WORDS` {amazon, new, pack, count, ct, oz, ounce(s), lb(s), pound(s), fl, fluid, size, variety, bundle}.
- `similarity = 100 * max(ratio(a, b), ratio(sortedUniqueTokens(a), sortedUniqueTokens(b)))` where `ratio` is the Ratcliff/Obershelp ratio as in Python `difflib.SequenceMatcher(None, a, b).ratio()`. The port must reproduce `SequenceMatcher` semantics including the `autojunk` heuristic (active for sequences >= 200 characters). Goldens are generated by running the Python implementation offline on the fixture strings (no network).
- `candidateScore = 0.82 * title + 0.18 * brand` when both brands exist, else `title`.
- Search text: brand tokens first then the first 14 title tokens, de-duplicated in order.
- Candidate order: GTIN exact match first (score 100, `barcode_exact`); then, when enabled, a `label_extraction` candidate; else best fuzzy score >= 72. Full precedence and conflict rules: section 5.4.
- **Change:** the prototype's stop words delete size words, so "Whey 2 lb" and "Whey 5 lb" match at 100. The TS matcher additionally extracts the pack/size cues of the Amazon title and of the candidate name; a conflict caps confidence at `medium` and is recorded.

## 11. Worked examples

All use marketplace `US`, expected currency `USD`, price shown as minor units. `ppd` = `proteinPerDollar`.

**E1. The trap: protein per serving on a 12-count box.**
Listing panel (`listing_embedded`, basis `per_serving`, serving "1 bar (60 g)"), protein 20 g, servings per container 12 (structured), `C = 1` (M5), price 2400, match `high` (listing-embedded, identified basis, no variations).
F3: `total = 20 * 12 * 1 = 240 g`. `ppd = 240 * 100 / 2400 = 10.000`. Status `ranked`.
Prototype: `20 / 24.00 = 0.833` (12x too low, and ordering vs other products arbitrary).

**E1b. Same box, servings per container missing, title says "12 Count", serving "1 bar".**
S3: `m = 12` (title cue, `unverified`), `p = 1`, `S = 12`. Total 240 g, `ppd = 10.000`. Status `ranked_unverified` with `servings_inferred`. If the title had no count: `unrankable: servings_per_package_missing`.

**E2. Per-100g with net weight (prototype's biggest error).**
USDA branded, `barcode_exact`, basis `per_100g`, protein 80 g (fixture of `test_nutrition.py`), serving 30 g (info). Structured net content 2 lb, `C = 1`, price 2999.
F1: `N_t = 2 * 453.59237 = 907.18474 g`; `total = 80 * 907.18474 / 100 = 725.747792 g`; `ppd = 72574.7792 / 2999 = 24.200` (24.19966...). `ranked`.
Prototype: `80 / 29.99 = 2.66756`, i.e. 2.668 at three decimals (the earlier 2.667 was truncated).

**E3. 4-pack of 16 oz.**
`per_100g` protein 33, structured `C = 4`, `N_u = 16 oz` (verified), price 3996, match `verified`.
`N_t = 4 * 453.59237 = 1814.36948 g`; `total = 33 * 18.1436948 = 598.7419284 g`; `ppd = 59874.19284 / 3996 = 14.984`. `ranked`.

**E4. Price missing.** Any nutrition; `price = null` -> `unrankable: [price_missing]`. No metrics computed.

**E5. Currency mismatch.** Price `2499 EUR` on `US` -> `unrankable: [currency_mismatch]` (no conversion).

**E6. Per-100g, net weight missing.** Protein 21 per 100 g, no structured size, no title cue -> `unrankable: [net_quantity_missing]`.

**E7. Ambiguous multipack in title.** Title "Bolt Protein Bar 12 Count (Pack of 2)", basis `per_serving` (1 bar), protein 20, no structured counts. Cues: `piece_count = 12`, `pack_count = 2`, different values -> M3 -> `packCount` ambiguous; candidate totals 12 or 24 servings -> `unrankable: [multipack_ambiguous]` (also `servings_per_package_missing` is NOT added: the root cause is the primary reason). With structured `C = 2` and `m = 12` it resolves: `S = 12`, `total = 20 * 12 * 2 = 480 g`; price 4800 -> `ppd = 48000 / 4800 = 10.000`, `ranked`.

**E8. Volume with a per-100g basis.** Shake "330 ml", USDA/OFF basis `per_100g` protein 9, price 250 -> `unrankable: [volume_density_required]`. If the basis is `per_100ml` it is E9.

**E9. Per-100ml with multipack of fl oz.** Basis `per_100ml`, protein 8, `N_u = 11 fl oz` (structured), `C = 12` (structured), price 2799.
`ml(N_u) = 11 * 29.5735295625 = 325.3088251875`; `N_t = 3903.70590225 ml`; `total = 8 * 3903.70590225 / 100 = 312.29647218 g`; `ppd = 31229.647218 / 2799 = 11.157`. `ranked`.

**E10. Derived servings cross-check passes.**
Basis `per_serving`, `s = 31 g`, protein 25 g, explicit `S = 29` (structured), `N_u = 2 lb` (structured), price 3499.
`S_derived = 907.18474 / 31 = 29.264`; tolerance `max(1, 0.05 * 29.264) = 1.463`; `|29 - 29.264| = 0.264` passes -> use `S = 29`. `total = 25 * 29 * 1 = 725 g`; `ppd = 72500 / 3499 = 20.720`. `ranked`; note "servings cross-checked (29 vs 29.26)".

**E11. Cross-check fails.** Same as E10 but explicit `S = 60`: `|60 - 29.264| = 30.7 > 1.463` -> `ambiguous` -> `unrankable: [servings_count_conflict]`.

**E12. Package-level basis, multipack.** Single-serve bottle panel "per container", protein 30 g, `C = 6` (structured), price 1794. F4: `total = 30 * 6 = 180 g`; `ppd = 18000 / 1794 = 10.033`. `ranked`.

**E13. Approximate quantity.** `per_100g` protein 21, title "approx. 500 g", match `verified`, price 950. Q7: `N_t = 500 g` `unverified` (`approximate`). `total = 105 g`; `ppd = 10500 / 950 = 11.053`. `ranked_unverified` with `quantity_approximate`.

**E14. Range.** Title "400-500 g" only -> Q6 -> `unrankable: [net_quantity_ambiguous]`. (Do not average.)

**E15. Match tiers.** `per_100g` protein 20, structured `N_u = 1 kg`, price 1000 (so `total = 200 g`, `ppd = 20.000`). Candidate `fuzzy_title_brand` score 92 with brand similarity >= 85 and no pack conflict -> `high` -> `ranked`. Score 92.8 reached with brand similarity 60 (title 100, brand 60) -> `medium`. Score 85 -> `medium` -> `ranked_unverified` (`match_confidence_medium`). Score 76 -> `low` -> `unrankable: [low_confidence_match]`. Score 70 -> no match stored (`no_match`).

**E16. OFF mixed bases (prototype defect).** OFF `nutriments`: `proteins_serving 20`, `proteins_100g 50`, `carbohydrates_100g 10`, `serving_quantity 40`.
Prototype: protein 20 (serving) with carbs 10 (100 g) in one record. TS: rule 5.2.1 selects `per_100g`: protein 50, carbs 10, `serving = 40 g` as information; `proteinG` basis is unambiguous. Listing panel that states "Protein 20 g per serving" but "Carbs 10 g per 100 g" -> `basisIssue: 'mixed'` -> `unrankable: [basis_mixed]`.

**E17. Zero protein.** `per_100g` protein `0` -> `unrankable: [protein_zero]` (prototype also excluded `protein <= 0`; now with a reason). Protein `null` -> `protein_missing`.

**E18. Implausible.** `per_100g` protein 120 -> `unrankable: [implausible_value]`.

**E19. Decimal comma and negative inputs.** `"12,50"` listing text price -> 1250 minor (12.50). `"-5"` as a nutrient amount -> missing (`negative_or_invalid`) -> `protein_missing`. Price `-4` (number or string) -> `price_invalid`. Prototype: `extract_price({"price": -4})` (an int) returns `None` because the numeric branch keeps the sign and the `> 0` check fails (covered by `test_extract_price_priority_and_nesting`), but the string `"-4"` goes through the regex branch of `parse_number`, which drops the sign and returns `4.0`, i.e. a negative price string becomes a valid positive price. This is the same open sign defect and is called out here because the existing tests only cover the int case.

**E20. Match not yet found.** No lookup row yet (or `in_progress`) -> `unrankable: [nutrition_pending]`; the frontend shows the listing and "nutrition loading".

**E21. Future label extraction (illustrative).** A vision model reads a label image of the same listing: per serving, serving 40 g, protein 25 g, servings per container 14, extraction confidence 0.93, basis stated on the label, `confirmation: none`, price 1999, `C = 1`. Match `label_extraction`, tier `high` (never `verified`); the fields are `unverified` (`extracted_from_image`). F3: `total = 25 * 14 * 1 = 350 g`; `ppd = 35000 / 1999 = 17.509`. Status `ranked_unverified` with reason `label_extracted`. After a human confirms the values (`confirmation: human`) the fields become `verified` and, with everything else verified, the item is `ranked`. A protein value mis-read as 250 g per 40 g serving fails `P > 1.05 * g(s)` (section 6) -> `unrankable: implausible_value`.

## 12. Prototype behaviours: preserved vs changed

| Prototype | Behaviour | TypeScript |
|---|---|---|
| `parse_number` | removes all commas; ignores sign; accepts dict with keys `value, amount, price, current_price, final_price`; rejects bool, NaN, inf | Locale-safe `parseDecimalString` (section 4.1). Dict-key extraction moves to the adapter. Bool/NaN/inf rejection preserved |
| `_float` (enricher) | first `\d+(\.\d+)?` in text, no sign, no unit | `parseAmount`: unit-aware, rejects negatives and ranges |
| `extract_price` | key priority + nested containers; positive only; no currency | adapter-level priority preserved; currency and state explicit; `> 0` preserved |
| `rank_items` | `protein_g / price`; NOTE admits wrong basis | F1 to F4; total package protein; I1 |
| `_off_nutrition` | per-field `serving -> 100g -> bare` fallback, mixing bases | one basis per record (section 5.2) |
| `_extract_brightdata_nutrition` | units ignored, no basis, source name `brightdata` | unit-aware, basis detected, source `listing_embedded` |
| `_usda_nutrient_values` | no basis column | basis from `servingSizeUnit` (U11) |
| `already_processed` | `matched` permanent; `no_match`/`error` skipped unless flag | TTLs, backoff, `failed` retried (data-contracts.md section 12) |
| `process_item` | USDA exception -> whole item `error` (OFF skipped), stored as non-retried | provider error is not `no_match`; USDA 429 -> defer, not silent OFF fallback (queue-lifecycle.md section 10) |
| `_normalize_barcode` | digits 8 to 14, no check digit, no padding | GTIN-14 with check digit |
| `_candidate_score`, `_similarity`, `_search_text` | as described in section 10 | ported; size/pack conflict cap added |
