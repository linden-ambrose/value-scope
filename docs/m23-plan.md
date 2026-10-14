# M23: complete Nutrition/Supplement Facts row extraction (local, offline, experimental)

Precondition: M22 committed (`0c820d7`), tree clean. No dependency change, network, LLM/VLM, Worker/contract change,
production ingestion or price ratios. Missing/invalid handling unchanged. Known open defects carried forward: M20
whole-image split-servings (H1) and directions-as-servings (M1); M22 residual: a stable whole-image vs crop disagreement
(e.g. 11 mg vs 0.11 mg) is not gated. OCR output stays `label_extraction`, unverified, `not_linked`.

## Data
18 local images (6 label panels, 12 non-labels), all development/diagnostic; NO blind holdout exists. New images will be
requested once the implementation works. Ground truth (every printed quantitative row with unit) and scorer live in
git-ignored `.cache/m23-eval/`; docs carry aggregate counts only.

## Baseline (M22 code, `--localize opencv`; 78 printed quantitative rows)
| Set | Printed rows | Trusted correct | Seen, untrusted | Missing | Wrong trusted | OCR calls | Time |
|---|---|---|---|---|---|---|---|
| Development 7 (3 panels) | 62 | 10 | 19 | 33 | 0 | 53 | 25.7 s |
| Diagnostic 11 (3 panels) | 16 | 8 | 5 | 3 | 0 | 68 | 29.8 s |

## Worklist (highest value first)
1. Loss audit: attribute every missing/untrusted printed row to a cause (not in OCR words, panel/segment split, row
   grouping, name normalisation/alias, number/unit parse, trust gate, duplicate suppression, serialization/bridge).
2. Fix the dominant causes in dense two-column supplement panels (row grouping across columns, small-font crops,
   name/amount association by coordinates, wrapped names, parenthetical sources such as "(as zinc oxide)").
3. Retain every legible row: unknown names as unmapped rows (original name, value/unit when unambiguous, box, flags);
   unreadable numbers as unparsed with raw text. Never substitute a different nutrient; never infer values.
4. Bounded OCR changes only where they measurably add correct rows; keep the call/time caps.
5. Synthetic regression set (names, units incl. mcg/µg, wraps, multi-column, sparse supplements, ambiguous typography,
   marketing negatives) that fails if the feature regresses; TS bridge test proves unmapped rows stay visible.

## Targets
Trusted correct rows: materially above 18/78 with 0 wrong trusted values and 0 false-positive panels; fewer missing rows.

## Loss audit (rows not trusted-correct; one primary cause each; aggregate counts only)
Attribution is heuristic (script in /tmp, per-row detail not kept in the repo): a printed row matched to an output row is
attributed by its blocking flag; an unmatched row is `name_normalisation` when an output row carries its amount text under an
unmatched name, `row_grouping` when its amount appears in the OCR lines without a row, else `not_in_ocr_words`.

| Cause | Dev before | Dev after | Diag before | Diag after |
|---|---|---|---|---|
| not_in_ocr_words | 15 | 10 | 0 | 0 |
| panel_or_segment_split | 8 | 1 | 1 | 1 |
| row_grouping | 7 | 6 | 0 | 0 |
| name_normalisation | 11 | 14 | 3 | 3 |
| number_unit_parse | 1 | 2 | 0 | 0 |
| trust_gate: low confidence | 10 | 2 | 2 | 1 |
| trust_gate: %DV mismatch (misread digits) | 0 | 5 | 0 | 0 |
| trust_gate: OCR variant / crop disputes | 0 | 3 | 2 | 2 |
| duplicate_suppression / serialization | 0 | 0 | 0 | 0 |
| Total lost | 52 | 43 | 8 | 7 |
`name_normalisation` after includes 4 trusted rows whose values and units equal the truth but whose OCR names carry an
unbalanced bracket ("(as ...}") that the scorer's name normaliser does not strip (scorer limitation, not edited).

## Implementation (M23)
- `layout.py` (new): two-column split = pixel gutter/rule run (middle 30-70 %, >= 45 % of the crop height, thin rules bridged)
  AND >= 3 lines of the crop's first read with a value left and a name right of it. Columns are OCRed separately (2 calls per
  column variant; the top band comes from the first read), stacked into one virtual column, parsed without side-by-side
  segmentation and every box is mapped back to crop pixels. Plan for split crops: base, columns psm 6, columns psm 4,
  columns 4x (within `--max-variants` 4 and the 12-call cap); a likely-label column read is preferred over whole-crop reads.
- `parse.py` (minimal): OCR mcg spellings (mog/meg/mcq/...) and mq->mg accepted only with `ocr_unit_fix` and only trusted
  when the row's %DV confirms; "042"/"018" (dropped decimal point) never a number; "1 8 mg" -> `split_number_ambiguous`;
  vitamin designators "86"/"812"/"03"/"©" -> B6/B12/D3/C ("€" -> E REMOVED in the correction cycle) (`ocr_name_fix`, exact tokens only); glued "Fiber7g" split;
  "(as ...)" source forms (also OCR "las"/"{as") name the nutrient for the hint (`name_source_form`); same-baseline name-word
  box overlap is not a merged line; `parse_panel(side_by_side=False)` for stacked columns.
- Trust: a low-confidence amount (or a unit fix) is trusted only when its own printed %DV matches amount / DV within the
  rounding of both printed numbers (+-1 point, vitamin letter read exactly; SUPERSEDED by the correction cycle: +-0.5 point, one DV regime per panel, confident %DV) -> `dv_corroborated`; all M22 gates unchanged.

Results (`--localize opencv`, all 18 images are development data, no holdout):
| Set | Printed rows | Trusted correct | Seen, untrusted | Missing | Wrong trusted | OCR calls | Time |
|---|---|---|---|---|---|---|---|
| Development 7 | 62 | 19 (+4 scorer name misses) | 13 | 30 | 0 | 59 | 24.2 s |
| Diagnostic 11 | 16 | 9 | 4 | 3 | 0 | 68 | 29.7 s |
`--localize none` (M20 path, now with the parse changes): development 16 correct, 0 wrong (was 10).

## QA (independent Opus, 2026-10-14): FAIL — M23 not closed
- H1 (high, regression vs M22): `_SOURCE_RE` strips ANY parenthetical, so kind qualifiers become the total nutrient
  ("Sugars (added) 5g" -> sugar, "Dietary Fiber (soluble)" -> fiber, "Carbohydrate (net)" -> carbohydrate); with a real
  "Total Sugars" row both go to duplicate_row_conflict and the true row is lost. Fix: strip only "(as ...)"/"(from ...)"
  and OCR variants; never kind qualifiers; negative tests.
- M1: "€" -> Vitamin E (and "©" -> C) trusted even without %DV; dv_mismatch (factor 3) cannot separate C 90 mg from E.
  Fix: drop "€" or require dv_consistent for any `ocr_name_fix` row.
- M2: a low-confidence %DV (itself rejected from output) is used to corroborate a low-confidence amount. Fix: require the
  %DV token's own confidence.
- M3: multiple accepted DVs per nutrient (old/new regimes) and wide half-unit windows let coincidental 100 % values
  corroborate (e.g. Biotin 30 vs 300 mcg, Copper 1 mg). Fix: one DV regime per panel, reject ambiguous 100 % matches,
  cap the window for one-digit integers.
- M4: column split false-triggers on a single-column panel with an aligned unit column ("mcg"), and a likely-label column
  read always wins over a better whole-crop read (retention loss). M5: two side-by-side panels of different products can
  be split and stacked into one panel (rows of both products in one panel). Fix: exclude unit tokens from name evidence,
  prefer a column read only when its quality >= whole-crop read, refuse splits with headings/serving headers or repeated
  nutrient names in both columns.
- Lows: two unmatched trusted rows on the none path not explained; one adjusted M20 test weakened; missing negative tests;
  pre-existing M22 gap: whole-image two-product case applies segment 0 servings to segment 1 rows unflagged.
- Confirmed OK: dropped-decimal and split-number guards; unit fixes cannot pass a 1000x mg/mcg swap; B6/B12 distinct;
  caps; metrics reproduce from stored outputs; no out-of-scope paths changed.

### Correction cycle (after QA FAIL)
- H1: only genuine source forms are stripped ("(as ...)", "(from ...)", OCR "las"/"{as"/"(a s"); kind qualifiers (added,
  soluble, insoluble, net, sugar alcohol, saturated, trans, total, mono/poly) are kept, never key to the total nutrient (also not
  by fuzzy %DV keying) and never collide with it.
- M1: "€" is no longer mapped; any `ocr_name_fix` row (incl. "©" -> C) is trusted only with a confident, regime-consistent
  %DV, else `ocr_name_fix_unconfirmed` (unparsed). Name-fixed rows never vote for the DV regime.
- M2: the corroborating %DV token must itself pass the number-confidence minimum.
- M3: one DV regime per panel (current vs pre-2016), voted by confident amount+%DV rows that match exactly one regime;
  undetermined -> only single-DV nutrients corroborate; a match in both regimes is rejected; integer amounts < 100 use at most
  +-5 % (not +-0.5); %DV slack is the rounding of the printed integer only (+-0.5 point).
- M4: unit/qualifier tokens are not name evidence for a split; a column read is chosen only if its quality is strictly above
  the best whole-crop read. M5: a split is refused when both sides carry a heading or a serving header, or >= 2 nutrient names
  repeat (checked on the first read and again on the column reads); the M20 side-by-side segmentation then stands.
- Re-score (`--localize opencv`): development 14/62 correct (was 19), diagnostic 8/16 (was 9), 0 wrong, 0 FP, 59/68 OCR calls,
  24.6 s / 30.0 s; 2 development rows are value-correct but scorer-unmatched (a wrapped name, a bracket-mangled source form).
  `--localize none`: development 10/62 correct, 0 wrong (back to the M20 count); its 1 unmatched trusted row is a wrapped name
  ("Total" / "Carbohydrate" on two lines), value correct.

## Final QA (independent Opus re-review, 2026-10-14): PASS (qualified) — M23 closed
- Recall fell from the pre-correction M23 run (development 19 -> 14 scorer-correct, diagnostic 9 -> 8) BECAUSE of the stricter
  safety rules required by QA (confident %DV only, one DV regime per panel, tighter tolerances, no unconfirmed OCR name fixes).
  Verified totals: 24/78 printed rows trusted correct (development 16/62 incl. 2 value-correct scorer name misses; diagnostic
  8/16) vs 18/78 at the M22 baseline; 0 wrong trusted values; 0/12 false-positive panels; all 18 images are development data.
- Residual (open, Low): source-form regex can swallow a qualifier in contrived text ("Sugars (as added sugars)"); a single
  confident row decides the DV regime (a wrong value needs two independent misreads, one an exact factor of 10); no unit test
  for the "column read strictly better" rule; two conditional end-to-end assertions. Pre-existing open items: M20 whole-image
  servings defects (H1/M1), M22 stable whole-image vs crop disagreement, M22 two-product servings applied across segments.
- Proposed (not applied; would change Worker code): registry aliases for Vitamin E/K/B6, thiamin, riboflavin, niacin, biotin,
  pantothenic acid, iodine, selenium, copper, manganese, chromium, molybdenum and "(as ...)" source forms in `resolveNutrient`.
