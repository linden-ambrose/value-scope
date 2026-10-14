# M21: automatic Nutrition/Supplement Facts panel detection and cropping (local)

Precondition: M19 committed (`efacc96`); M20 uncommitted (pipeline + tests preserved; known parser defects H1 split
servings line, M1 directions/marketing lines read as servings, remain OPEN and are not addressed here). Tesseract 5.3.4.
Dependency approved by the user: `opencv-python-headless==5.0.0.93` (Apache-2.0). No model weights, no network, no
provider calls, no Worker/contract change, no OCR-derived per-price ranking, no git staging.

## Goal
Locate label panels inside product photos, crop them (padding, upscaling, deskew/perspective where justified), run the
existing M20 OCR/classifier/parser on each crop, and keep full provenance (source image sha256, crop box in original
pixel coordinates, rotation/warp applied, candidate score, selection reason).

## Design
- `src/value_scope/labels/localize.py`: interface `Localizer.candidates(image) -> list[Candidate]` (box, score,
  features); implementations `none` (whole image, the M20 behaviour) and `opencv` (contours of rectangular, high-contrast,
  ruled regions + text-density map from morphological gradient/closing + geometric filters; several candidates per image,
  capped).
- Selection: OCR each candidate crop (Tesseract, existing adapter) and score by label text evidence (heading
  "Nutrition Facts"/"Supplement Facts", serving lines, %DV header, nutrient-row matches); keep likely/uncertain
  candidates, drop the rest; whole-image fallback stays as one candidate so recall never drops below baseline.
- CLI: `--localize {auto,none,opencv}` (auto = opencv for the tesseract engine, none for the fixture engine),
  `--max-candidates`, per-image time cap respected. Output adds per-panel `crop` provenance; parser contracts unchanged.
- Crops are never verified evidence: rows keep `label_extraction`, `verified: false`, `offer_link: not_linked`.

## Evaluation (Overseer; scorer and ground truth in git-ignored `.cache/m21-eval/`)
- Tuned/development set: the 7 images used in M20 (in-sample). Held-out set: the 11 images added later; the developer
  never sees them; if they influence implementation they are relabelled development data.
- Whole-image baseline (current M20 code): tuned 3/3 panels, 0/4 false positives, 9/61 trusted rows correct, 0 wrong;
  held-out 0/3 panels, 0/8 false positives, 0/16 rows, 0 wrong; about 0.7 s/image.
- Report: panels detected, false positives, serving header visible/parsed, trusted rows correct, wrong trusted values,
  seconds per image, before vs after, per set.

## Implementation
Files: `src/value_scope/labels/localize.py` (new), `pipeline.py`, `__main__.py`, `models.py` (additions only); tests `tests/test_labels_localize.py`
(synthetic Pillow composites; Tesseract-dependent tests skip without the binary). Parser/derive/classifier rules and thresholds are unchanged.

How it works (`--localize opencv`):
1. The EXIF-oriented original is searched on a copy of at most 1400 px; boxes are mapped back to ORIGINAL pixel coordinates.
2. Three proposers: `contour` (Canny + closed adaptive-threshold ink + bright/uniform regions, rectangular fill >= 0.6, area 2-85 % of image;
   keeps a 4-point quad and a minAreaRect tilt), `ruled` (long horizontal rules clustered by vertical proximity, >= 3 rules; extra top padding
   because the heading sits above the first rule) and `text_density` (morphological gradient + closing, merged nearby blobs).
   Score = ink density near a facts panel, rule count, aspect, size (heuristic, not calibrated). Dedupe by IoU 0.55, pad 4 %, clamp, cap (`--max-candidates`, default 6).
3. Crop: a perspective warp only for a clear convex quad tilted 2-25 degrees, else a deskew only when the tilt is 0.7-10 degrees, else a plain crop.
   The crop then goes through the existing `preprocess` (autocontrast, bounded upscale), Tesseract and the unchanged classifier/parser.
4. Selection: the whole image is always OCRed as candidate 0 (fallback, recall never below the baseline). Best = highest (label rank, score, parsed rows);
   ties keep the whole image; if nothing is better than `other` the whole image is kept. Other likely_label crops that do not overlap the chosen one
   (intersection/min-area <= 0.3 and IoU <= 0.1) are emitted under `extra_panels`, never merged. Candidates covering >= 90 % of the image are skipped.
   Product-level conflict grouping (`multi.py`) still looks only at each image's main `panel`; `extra_panels` are not grouped.
5. Limits: `--max-image-s` (default 60) bounds the crop passes of one image, `--max-total-s` still bounds the run, `--timeout-s` bounds each OCR call.
   Localisation errors fall back to the whole-image result.

CLI: `--localize {auto,none,opencv}` (auto = opencv for `--engine tesseract`, none for fixture), `--max-candidates N`, `--max-image-s S`.
Output (present only when a localizer ran; `none`/fixture output is byte-identical to M20): per image `candidates[]` {box (original coords), score,
method, chosen, reason, classification}, `crop` {box (original coords), method, score, rotation_deg, warp, scale} when the chosen panel is a crop,
`extra_panels[]`; `parameters` gains `localize`, `max_candidates`, `max_image_s`. For a cropped panel, `ocr`/row boxes are in crop pixels (post warp/deskew);
`crop.box` maps the crop to the original image. Crops stay `label_extraction`, `verified: false`, `offer_link: not_linked`.
Known limits: curved/tiny/partly visible panels (photos of jars) are not recovered; the ruled proposer assumes near-horizontal rules; two-column panels
still depend on the M20 segment parser; the heuristics were tuned on synthetic composites and a 7-image development set only.
