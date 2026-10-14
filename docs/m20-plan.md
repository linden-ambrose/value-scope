# M20: local Nutrition Facts image classification and extraction (offline-first)

Precondition: M19 committed (`efacc96`), tree clean. Local only: no Bright Data/Amazon/USDA/OFF call, no remote upload,
no LLM or vision-language model, no Worker/D1/contract change, no deploy. `SCRAPING_ENABLED`, `LIVE_TRANSPORT_WIRED`,
`PRUNE_APPLY` untouched. Missing-vs-invalid semantics unchanged.

## Preflight and dependency decision (2026-10-13)
- Python 3.14.8 (uv); Pillow 12.3.0 and numpy present; no OpenCV, pytesseract, PaddleOCR, EasyOCR.
- Tesseract: not installed. Approved: `sudo apt install tesseract-ocr` (5.3.4-1build5; eng data 4.1.0; Apache-2.0), run by
  the user. Called as a CLI (`tesseract ... tsv`), so no Python OCR package is added.
- PaddleOCR: approved to try; NOT installable: `paddlepaddle` 3.3.1 ships wheels for cp39-cp313 only, the project requires
  Python >= 3.14 (`uv pip install --dry-run` resolution failure). Tesseract-vs-PaddleOCR benchmark: NOT POSSIBLE.
- Real label images: never in the repository. User-provided photos live in the git-ignored `practice-images/`; 7 were used
  during development (fix cycles 1-2) and a separate held-out set is kept by the Overseer. All tests use synthetic OCR fixtures.

## Architecture (Python, `src/value_scope/labels/`, CLI `uv run python -m value_scope.labels`)
1. Input: folder or JSON manifest (image path, product/offer id). SHA-256 per image; identical images deduplicated;
   deterministic order; caps on image count, pixels, bytes, OCR time, output size; corrupt/unsupported images => an
   error entry, never a crash.
2. Preprocess (Pillow): EXIF orientation, grayscale, autocontrast, bounded upscale. No guessing beyond that.
3. OCR adapter: engine `tesseract` (subprocess, TSV words with boxes and confidence, `--psm` explicit, timeout) or
   `fixture` (pre-recorded word boxes JSON, for tests and for runs without Tesseract). Engine choice explicit; no GPU.
4. Classifier: deterministic features (heading "Nutrition Facts" or "Supplement Facts", recorded in `features.heading`, "Serving size", "servings per container", "Calories",
   "% Daily Value", count of nutrient-row matches) => `likely_label` / `uncertain` / `other`, with the features listed.
   Thresholds documented as uncalibrated until real images exist.
5. Parser: geometry-aware lines (y-overlap clustering, x order), US Nutrition Facts rows: servings per container (with
   `about` => approximate), serving size (household text + metric g/ml), Calories, nutrient name, amount, unit, %DV as a
   separate field, column headers (per serving / per container / per 100 g / per 100 ml); wrapped rows, dual columns,
   OCR confusions (O/0, l/1, S/5 only inside numeric tokens with a flag). Ambiguity => field kept raw with a flag, no guess.
   Fix cycle 1 (real-photo evaluation): lines are split into side-by-side segments before row parsing (no cross-segment
   attribution); a value is `present` only when its number/unit OCR confidence >= 85, its unit is known, it is plausible for the
   basis and agrees with a printed %DV; otherwise `unparsed` + flag (heuristic, uncalibrated). %DV printed left of the name =>
   `dv_only`.
   Fix cycle 2 (QA): servings ranges => null + `servings_range`; serving header parsed per side-by-side segment and derivation per
   segment from its own header only (never duplicated across segments); DV reference footnote => `ignored_text`; any duplicate-row
   conflict => all rows `unparsed`; US-only number separators (`1.200`, `1,20` => `separator_ambiguous`); `~/approx./around`;
   run caps `--max-total-s`, `--max-output-bytes`, `--max-bytes`; output paths never absolute; consumers must refuse
   per-package/per-price use unless independently linked (TS test gate).
   Final cycle: servings count must be ONE plain number (fractions, alternatives, several numbers => null + `servings_ambiguous`;
   ranges => `servings_range`; approximate kept; no derivation); identical repeated rows for one canonical nutrient in one segment
   and basis are kept but flagged `duplicate_nutrient_row` and never yield a container amount (`duplicate_nutrient_rows`).
   Last correction: servings statements (any order, glued OCR, serv./svg/portion) are never column headers (`servings_unparsed` when
   no count); conflicting single-column headers => `unknown` + `column_header_conflict`; letter-digit name separators ignored;
   servings flags propagate to derived amounts; trailing `about` is approximate.
6. Output JSON (schema `docs/m20-image-extraction.md`): per image provenance (path, sha256, product/offer id, engine,
   preprocessing), classification + features, OCR words/lines with boxes, header, rows {original_text, name, amount,
   unit, dv_percent, column/basis, bbox, flags}, per-column basis, errors. Rows are RAW label data: no registry id
   mapping in Python beyond a suggestion; canonical mapping happens in the existing TypeScript `normalizeDatum`.
7. Per-container derivation: only for a column explicitly labelled per container, or servings x per-serving amount when
   servings per container is printed; marked `derived` (+ `approximate` when servings is "about"). Never verified.
8. Verification gate: extracted rows are `label_extraction` source and never verified; per-package / per-price use
   requires independent evidence linking the panel to the purchasable offer (variant, pack multiplier) which M20 does
   not have => the gate always says "not linked". Conflicting panels for one product stay separate and flagged.

## Acceptance tests (pytest, synthetic OCR fixtures; no images needed except tiny generated PNGs for the input stage)
Non-label rejection; label acceptance; "about N servings"; serving size g/ml/household; dual column per serving vs per
container (no double counting); %DV never mass; mg vs mcg/ug; zero vs missing ("0g" vs absent row); unreadable label;
ambiguous totals; conflicting images; alias correctness; OCR noise; per-offer gate; corrupt/oversized image handling;
deterministic output. TypeScript integration test (worker, test-only): golden CLI JSON -> `normalizeDatum` -> metric
engine, asserting label_extraction rows are never verified. Real-image evaluation (detection precision/recall,
servings/size exact match, nutrient name/unit/value accuracy, false-verified count) only once real images exist.
