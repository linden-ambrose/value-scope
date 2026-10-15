# M28: label-first pipeline optimisation (complete nutrient-row recovery), local, offline, experimental

Start gate: M27 committed (`7648f20`), tree clean. Same boundaries as M27: no installs/downloads/network/providers/uploads/
Cloudflare/D1; Tesseract default and `--hybrid` byte-identical; missing/invalid frozen; OCR values stay `label_extraction`,
unverified, `not_linked`; per-container and nutrient-per-price stay blocked; the TS gate stays unwired from production.

## Audit (Overseer, read-only; private scoring in git-ignored `.cache/m28-eval/`)
Same 9 products / 30 images as M27. Truth: the M24-format row truth plus the 31 printed rows of the newly usable label (L3) (added by hand from
the panel, frozen before any change). Scoring: the M24 scorer (`trusted_correct`, comparator rows `<1 g` count when the row
is `less_than`), applied to the 8 label_usable products' chosen images with product-level trust. Canonical M27 baseline:
**50/85** (the "49/85" hand count did not count one `<1 g` comparator row as correct), 0 wrong.
| Run on the same 8 chosen images | Trusted correct | Wrong | Wall | Peak RSS | Paddle calls |
|---|---|---|---|---|---|
| M27 product CLI (1 Paddle read, default) | 50/85 | 0 | ~3.3 min (9 products) | 1.38 GB | 1 per product |
| M27 product CLI `--paddle-reads 2` (existing option) | 62/85 | 0 | 4.4 min (9 products) | 1.38 GB | 2 per product |
| Full PaddleOCR benchmark (M25 path: whole image + all crops + variants) | 68/85 | 0 | 7.8 min (8 images) | 3.6 GB | 56 |
Why standalone PaddleOCR beat the product path (it is not a crop or selection problem): (1) with one PaddleOCR read the
M22 crop gate has only Tesseract as the second read, and Tesseract cannot read many dense-panel rows, so correct PaddleOCR
rows stay `ocr_variant_uncorroborated` (12 rows recovered by the existing second read); (2) PaddleOCR glues tokens
(a vitamin name glued to its letter; an amount glued to a closing parenthesis) so name/amount split fails (`dv_only`, unrecognized name);
(3) remaining losses are correct fail-closed outcomes we keep: Tesseract reads differently (`hybrid_engine_disagreement`),
second PaddleOCR read differs, overlapping wrapped source-form lines on one dense panel (`overlapping_words`,
`too_many_columns`), `negative_context_line`, dual-column ambiguity.

## Change (smallest high-value)
A. Product CLI default `--paddle-reads 2` (existing, already-tested second read; corroboration is an acceptance gate, never
   verification). B. Product-path-only PaddleOCR token split: `Vitamin` glued to a vitamin letter (`VitaminE` -> `Vitamin E`)
   and `)` glued to an amount with an explicit unit (`)50mcg` -> `) 50mcg`). Tesseract, `--hybrid` and the benchmark keep
   their current splitting.

## Acceptance (frozen BEFORE implementation)
1. Trusted correct on the same 8 products > 50/85 (target >= 62), ZERO wrong trusted values (value or unit), reported per label.
2. Eligibility states unchanged: 8 label_usable + 1 no_label; 0 false eligibility; chosen images unchanged.
3. Wall time <= 2x M27 (<= ~400 s for the 9 products), peak RSS <= 1.6 GB, <= 2 PaddleOCR calls per labelled product.
4. Tesseract default and `--hybrid` output byte-identical (test); missing/invalid unchanged; adversarial disagreement tests
   (0.9/9, 0.5/5, 11/17, mg/mcg, B1/B12) stay untrusted; per-container / nutrient-per-price stay blocked.
5. The token split never fabricates a value: an amount is split only after `)` and only with an explicit unit; no split
   inside digits/letters of nutrient identities (`D3`, `B12`, `K2`, `Omega3`, `CoQ10`).
Development data only (no untouched holdout); not a generalisation estimate.

## Results (Overseer, final bytes; same 9 products / 8 chosen label images)
| Label (truth rows) | M27 | M28 | Change |
|---|---|---|---|
| L1 sparse supplement (6) | 5 | 5 | 0 |
| L2 protein nutrition facts (9) | 8 | 8 | 0 |
| L3 dense two-column supplement (31) | 21 | 25 (+1 unscored, see below) | +4 (+5) |
| L4 single-ingredient (1) | 1 | 1 | 0 |
| L5 dense multivitamin (22) | 5 | 15 | +10 |
| L6 fish-oil supplement (5) | 4 | 4 | 0 |
| L7 single-ingredient (1) | 1 | 1 | 0 |
| L8 fiber nutrition facts (10) | 5 | 7 | +2 |
| **Total (85)** | **50** | **66** | **+16; 0 wrong trusted** |
Scorer counts; one more trusted row (L3 folate (DFE)) is correct by hand but unmatched by the scorer's name
rule (so 67/85 by inspection). No per-label regression. Rows withheld on the 8 labels: 13 matched-but-untrusted, 6 never
extracted, 15 extracted rows not matching a printed name (all untrusted except the folate row). Withheld causes: Tesseract
reads differently (4 rows on L3), second PaddleOCR read differs or is missing, overlapping
wrapped source-form lines on L5, `negative_context_line`, dual-column ambiguity, low-confidence number.
States: 8 label_usable + 1 no_label (unchanged), chosen images unchanged. Wall 4 min 23 s (M27 ~3 min 18 s), peak RSS
1.42 GB (M27 1.36-1.38 GB), 2 PaddleOCR calls per labelled product. Gains are mapped registry rows plus rows already counted by
the scorer under printed names; no gain comes from loosened thresholds. Of the +16, about 12 come from A (2-read run alone: 62)
and 4 from B. Tests: `uv run pytest tests/ -q -k labels` 607 passed (developer); M26/M27/M28 label files 128 passed.

## QA (independent Opus, 2026-10-15): PASS (qualified) — M28 closed
No path to a wrong trusted value found: 37 adversarial split probes (identity digits kept: B1/B12, D3, K2; no split for
`Omega3`, `CoQ10`, digit-glued amounts without `)`, Greek mu, uppercase units); the split only inserts a space, ambiguous
separators still fail closed; with 2 PaddleOCR reads every disagreement probed (0.9/9, 0.5/5, 11/17, mg/mcg, B1/B12, glued
0.5 vs 5 mg, servings) stays untrusted / null; `split_glued` is on only in the product path; eligibility, missing/invalid,
per-container, nutrient-per-price and the TS gate untouched; 607 label tests passed. Private eval figures not reproducible by QA.
Residual lows (not fixed): (1) the bound is <= 2 PaddleOCR calls per label IMAGE attempt; a product whose first label image
is unusable can use up to 4 calls (still capped by the per-product time budget) — acceptance 3 held on the evaluation set
only; (2) the "default identical" tests are near-tautological and there is no CLI byte-identity test for Tesseract/--hybrid
(criterion 3 rests on code reading: `split_glued` defaults False outside product.py); (3) an error on the second read discards
a good first read (attempt ends `extraction_unavailable`, fail-closed); (4) no committed test of 2 agreeing PaddleOCR reads vs
a disagreeing Tesseract read (QA probe passed). Open defects carried forward unchanged: M20/M22/M23; M27 lows.
