# M22: cropped label recognition and OCR recovery (local, offline)

Precondition: M20/M21 committed (`9875655`), tree clean. Tesseract 5.3.4 and opencv-python-headless 5.0.0.93 already
installed; no dependency change planned. No network/provider calls, uploads, Cloudflare, credentials or git staging.
Missing/invalid semantics and public contracts unchanged. M20 parser defects H1 (split servings line can become a
per-container column) and M1 (directions/marketing lines read as servings) remain OPEN and are not in M22 scope.

## Data and leakage
- Development set: the 7 images used since M20.
- Diagnostic set: the 11 images added in M20. They were examined during M21 (candidate diagnosis), so they are
  development/diagnostic data, NOT a blind held-out set.
- No untouched images exist: M22 reports no independent held-out accuracy. All 18 images are evaluated ("full dataset"),
  per set, with aggregate counts only. Evaluation files live in git-ignored `.cache/m22-eval/`.

## Baseline (current code, `--localize opencv`, 2026-10-14)
| Set | Panels accepted | False positives | Servings correct | Trusted rows correct | Wrong trusted | Time |
|---|---|---|---|---|---|---|
| Development 7 | 3/3 | 0/4 | 2/3 | 9/61 | 0 | 13.9 s total |
| Diagnostic 11 | 1/3 (regions proposed 3/3) | 0/8 | 1/3 | 5/16 | 0 | 22.7 s total |

## Objectives
A. Recognise sparse Nutrition/Supplement Facts panels on crops from structure/text evidence (heading variants,
serving size, amount-per-serving, %DV, recognised rows, ruled table geometry) without requiring many rows; keep
`uncertain` distinct from `other`; explicit false-positive checks (bottle fronts, directions, ingredients, marketing).
B. Bounded crop OCR variants (a few PSMs, grayscale/contrast/scale/threshold, deskew only when justified) chosen by a
quality score that rewards a readable heading, serving header and number/unit coherence, never raw row count; caps on
variants and OCR calls per image; whole-image fallback kept.
C. Row/layout recovery from OCR word coordinates only where cleanly read crops fail; any parser touch is minimal and
regression-tested.
D. Fail closed: no trust escalation; provenance (image id, crop box, transforms, variant) recorded.

## Implementation
Files: `labels/classify.py` (crop evidence + `classify_crop`, `variant_quality`), `labels/ocr.py` (`variant_plan`, `render_variant`),
`labels/pipeline.py` (phased crop OCR, variant selection, fail-closed gates), `labels/models.py` (optional provenance fields),
`labels/__main__.py` (`--max-ocr-calls-per-image` default 12, `--max-variants` default 4); tests `tests/test_labels_m22.py`.
Parser, derivation, the whole-image M20 classifier and its thresholds are unchanged; `--localize none` output is byte-identical.

- Crop recognition (crops only; the whole image keeps the M20 rule): `likely_label` = facts heading (exact, fuzzy, or <= 2 edits on
  "nutrition"/"supplement" and <= 1 on "facts", lines of <= 3 words for fuzzy matches; the heading must start the line) AND a serving-size/servings/"amount per serving" header AND >= 1
  amount row (trusted row, name + number + g/mg/mcg, not on a directions/ingredients/"free from"/warning line); or the M20 rule AND a
  heading or header. Heading alone, or header + %DV/ruled geometry/amount row -> `uncertain`; otherwise `other`.
- Variants per crop (deterministic order): base psm `--psm`, base psm 4, base psm 11, then 2x upscale (median word height < 20 px)
  or Otsu threshold. Phase 1 runs variant 0 on every candidate; phase 2 spends the remaining call budget on candidates with label
  evidence (or ruled geometry + a number), best first. Choice = highest bounded quality (heading 3, parsed serving header 2,
  amount/%DV header 1, unit coherence 2, numeric-token confidence 2; never row count); ties -> earlier variant.
- Fail closed on the chosen variant: a trusted row read with a different value by another variant -> `unparsed`
  (`ocr_variant_disagreement`); when other variants ran but none read the same amount text + unit -> `unparsed`
  (`ocr_variant_uncorroborated`); servings read differently -> null (`servings_variant_disagreement`); M1 guard: directions-like
  servings line -> null (`servings_line_gated`); H1 guard: a per-container column with no per-serving column -> rows `unparsed`
  (`per_container_column_gated`). A crop read only once keeps the M21 behaviour.
- Provenance: `crop.{variant, psm, transforms, variants_tried}`, `candidates[].{variant, psm, ocr_calls, quality, evidence}`,
  per-image `ocr_calls`; `parameters` gains `max_ocr_calls_per_image`, `max_variants`. Trust unchanged (`verified: false`, `not_linked`).
- Row recovery from word coordinates (objective C) was not needed: line clustering is coordinate-based and already joins a
  right-aligned amount column; no parser change.

Results (`--localize opencv`, all 18 images are development/diagnostic data, no held-out estimate):
| Set | Panels accepted | False positives | Servings correct | Trusted rows correct | Wrong trusted | Time | Mean OCR calls/image |
|---|---|---|---|---|---|---|---|
| Development 7 | 3/3 | 0/4 | 2/3 | 9/61 | 0 | 25.0 s total | 7.6 |
| Diagnostic 11 | 3/3 | 0/8 | 3/3 | 6/16 | 0 | 29.7 s total | 6.2 |
Scorer `unmatched_trusted` (2 + 2) are name-normalisation misses whose values equal the ground truth.

## QA round 1 (independent Opus, 2026-10-14): FAIL (superseded by the correction cycle and QA re-review below)
- H-1 (high): on side-by-side (multi-segment) panels the servings gates (`servings_line_gated`, `servings_variant_disagreement`)
  null only the top-level servings value; `segment_headers[*]` keep the ungated value and derivation reads them, so
  per-container amounts are still emitted from a gated count (M1 reachable again on crops).
- M-1 (medium, regression): the crop amount-row rule accepts warning/allergen lines ("Do not exceed ... mg", "Contains: ... g",
  "may contain ... mg"), making such crops `likely_label` with trusted rows.
- M-2 (medium): when the ungated whole-image read wins selection, a crop's variant-disagreement evidence is discarded.
- Lows: over-cap upscale variant mislabelled in provenance; candidate `ocr_calls` omit failed calls; fuzzy heading matches
  "Nutrition Fats"/"See Supplement Facts"; corroboration is within one crop and exact-text only.
- Confirmed: `--localize none` byte-identical to HEAD; caps and determinism; no absolute paths; metrics in the table above
  reproduce from stored outputs; scorer name misses verified correct by the Overseer (4 rows).

### Correction cycle (after QA)
- H-1: the servings gates now apply to the panel header AND every `segment_headers[*]` (compared segment-wise with the other
  variants); a gated count derives nothing, and derived amounts of a gated segment are dropped as defence in depth.
- M-1: a crop amount row needs a registry nutrient identity OR table structure (%DV, dagger, below an "Amount per serving"
  header, or the amount in its own right-hand column with only unit/%DV/mark after it). Negatives extended (do not exceed,
  contains, allergen, may contain, consult); rows on negative lines in a crop panel become `unparsed` (`negative_context_line`).
  Whole-image/`--localize none` parsing is unchanged.
- M-2: nutrients that two variants of a crop read differently are gated in the chosen panel (whole image or crop) and extra panels
  whose box overlaps that crop (intersection/min-area > 0.3 or IoU > 0.1) when their value differs (`ocr_variant_disagreement_crop`).
- L-1: an over-cap 2x upscale is skipped without an OCR call. L-2: candidate `ocr_calls` counts failed calls. L-3: the crop heading
  must start the line ("See Supplement Facts" rejected); fuzzy matches need <= 3 words; "Nutrition Fats" is accepted (1 edit).
- Re-run (same 18 images): counts unchanged from the table above (dev7 9/61, diag11 6/16, 0 wrong, 0 FP); 25.4 s / 30.0 s;
  7.6 / 6.2 mean OCR calls per image.

## QA re-review (independent Opus, 2026-10-14): PASS (qualified) — M22 closed
H-1, M-1, M-2 and L-1..L-3 fixed; in-memory reverts of each fix make its regression tests fail; no new trust-escalation
path; `--localize none` byte-identical to HEAD; stored metrics reproduce. Residual (open, documented):
- MEDIUM (pre-existing since M21, not a regression): a STABLE disagreement between the whole-image read and an overlapping
  crop (e.g. whole image "11 mg", every crop variant "0.11 mg") is not gated; the whole-image value can stay trusted.
- LOW: other dose-limit phrasings ("not to exceed", "do not take more than", "maximum ... per day") below an
  "Amount per serving" header still count as table rows (name maps to no registry nutrient).
- LOW: variant-disagreement keys ignore the segment, so equal rows in two side-by-side segments can be falsely gated
  (fails closed, loses rows).
- LOW: no test for overlapping extra_panels gating or three segments; timings are not stored in outputs.
Not resolved by M22: M20 parser defects H1/M1 on the whole-image path; OCR values are not production nutrition data and
must not feed per-package or per-price metrics. No blind holdout exists; all 18 images are development/diagnostic.
Reproduce: `uv run python -m value_scope.labels --input <folder|manifest> --output out.json --engine tesseract --localize opencv`.
