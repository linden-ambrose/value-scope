# M27: label-first product image -> nutrients pipeline with a ranking eligibility gate (local, offline, experimental)
> Superseded in part (2026-10-18): the shared-bytes `image_ownership_ambiguous` rule below was removed; shared label images across products are allowed. See docs/m29-plan.md, "Policy update".

Start gate: M26 committed (`8805c28`), tree clean. Reuse M20-M26 (OpenCV localizer, Tesseract selection/scoring, parser and
M22-M26 gates, isolated PaddleOCR 3.12 venv + cached PP-OCRv5 mobile models). No installs/downloads/network/providers/
Cloudflare/D1/uploads; `SCRAPING_ENABLED=false`, `LIVE_TRANSPORT_WIRED=false`. Tesseract default and M26 `--hybrid` behaviour
stay byte-for-byte; M27 is a separate explicit label-first mode. Missing/invalid semantics frozen. Known M20/M22/M23 defects
are isolated from eligibility and derived values (per-container and nutrient-per-price stay blocked).

## Policy (user)
A product without a usable, product-matched Nutrition/Supplement Facts label image is NOT eligible for nutrition ranking.
USDA/OFF stay available for discovery/reference but their nutrient values cannot bypass the gate. Eligibility does not mean
every nutrient exists: each metric still needs its own operands; nutrient-per-price additionally needs a real offer price,
currency and defensible package correspondence (none exists for OCR data today, so it stays blocked).

## Pipeline
Product manifest (product_id, declared variant attributes, bounded list of local images) -> per-image cheap Tesseract/OpenCV
scan and ranking of label candidates (evidence kept) -> crop of the best panel with header retained -> PaddleOCR on the crop
as PRIMARY extractor (bounded; no download) -> existing parser/gates -> structured rows (mapped + unmapped, units, %DV, basis,
servings, provenance) -> eligibility state + reason codes. PaddleOCR missing -> `extraction_unavailable`.

## Input contract (user clarification, 2026-10-15)
AT MOST ONE Nutrition/Supplement Facts panel per image. Multi-panel images are not supported and never merged: an image whose
whole-image or crop read shows two facts headings, or a second non-overlapping label panel with its own heading, is marked
`multiple_panels_unsupported` and cannot make the product usable. Multi-image products and variant matching stay supported.

## Eligibility rules (fixed before evaluation)
- `no_label`: no image reaches likely-label evidence.
- `label_unusable`: label evidence exists but no usable panel (unreadable, no supported quantity with known basis, unresolved
  panel/identity ambiguity, or `variant_mismatch`).
- `variant_mismatch` (-> label_unusable): the manifest declares a flavor or net weight and the chosen label image's own text
  clearly contradicts it (a different flavor term from a closed list with none of the declared flavor's words, or a different
  printed net weight). A servings-count difference alone is NOT a mismatch: it sets `servings_conflict` (label usable for
  per-serving values; per-container blocked). Without declared attributes, association rests on the manifest only (reported).
- `extraction_unavailable`: PaddleOCR assets absent or failing.
- `label_usable`: product-associated image with full-panel evidence, >= 1 supported quantity with known basis, no unresolved
  contaminating panel/identity ambiguity. OCR values stay unverified (`label_extraction`, `not_linked`).

## Evaluation (development data only; no independent generalisation estimate)
9 products / 30 local images (all previously seen except four new Muscle Milk images and higher-resolution Nature Made copies).
Expected states (Overseer annotation, git-ignored `.cache/m27-eval/`): 7 label_usable, 1 no_label, 1 label_unusable
(variant_mismatch: the only panel is a different flavor/size of the same brand line). Acceptance (fixed now):
1. No ineligible product marked `label_usable` (0 false eligibility); expected state correct for >= 8/9 products.
2. 0 wrong trusted values; per-label rows reported vs Tesseract (p0), M26 t2 and M25 full PaddleOCR on the chosen crops.
3. Runtime, PaddleOCR calls and peak memory per product reported (no speed parity claimed).

## Enforcement boundary
`worker/src/domain/label-eligibility.ts` is a pure gate exercised only by tests; it is NOT imported by any route, handler or
queue. Production rankings are NOT label-gated yet. Wiring it (and closing the seam gaps below) needs a separate, reviewed
change. The Python CLI (`python -m value_scope.labels.product`) is the real offline enforcement today.

## Results (Overseer re-run; 9 products / 30 images; development data, no generalisation estimate)
- States: 9/9 as annotated (7 label_usable, 1 no_label, 1 label_unusable `variant_mismatch:flavor`); 0 false eligibility;
  all 7 usable products chose an acceptable label image. Total ~3 min (174-198 s across runs; 6-39 s per product), 1 PaddleOCR call per
  labelled product, peak RSS 1.36 GB.
- Rows on the 7 chosen labels: 29/54 trusted correct, 0 wrong. Same images: Tesseract p0 29, M26 t2 30, M25 full
  PaddleOCR 38 (394 s, 3.6 GB). M27 is safe on these images but NOT more complete than Tesseract; the requirement that
  each PaddleOCR row be corroborated by a second read is the main limit.

## QA (independent Opus, 2026-10-15): FAIL — M27 not closed
- Blocking (medium-high): `choose_crop` extension (product.py ~179-206) accepts any whole-image heading/serving line within
  35 % of the crop height above OR below with >= 50 % horizontal overlap, without checking it belongs to the same panel; the
  combination disputes only servings-per-container, not serving size. Synthetic repro: a second panel's "Serving Size 2
  Scoops (60g)" below a Supplement Facts crop is pulled in -> product label_usable with the other panel's serving size.
  Never triggered in the evaluation (no product used the extension). Fix: extend upward only; refuse when the added strip
  holds another heading or any nutrient row; treat an in-crop heading as a second segment; dispute/null serving size on an
  extended crop without agreeing reads; stacked-panel test.
- Medium: flavor check false mismatches (ingredient continuation lines, "Natural Orange Flavor", "Also try our Chocolate
  flavor!", OCR "Choc0late") and silent non-checks (unparseable declared net weight still reported as checked; printed
  "1,360 g" dropped). Accepted by design: "Chocolate" vs "Chocolate Peanut Butter", "Vanilla Bean" vs "French Vanilla".
- Low: TS seam does not check data provenance (label_usable + USDA data passes), lets price metrics through when
  labelDerived=false, does not block engine package totals, throws on missing `reasons`; shared image bytes go to the first
  product without an ownership flag; peak RSS is cumulative across products; `paddle.reason` may contain an absolute path.
- Confirmed: fail-closed states, Paddle-missing -> extraction_unavailable, no trusted wrong values in the adversarial probes,
  per-container and nutrient-per-price blocked in the Python output, defaults and `--hybrid` byte-identical, caps, metrics.

## Correction cycle (after QA FAIL; one cycle)
- Crop: extension is UPWARD only (facts heading / serving-size / servings-per-container lines just above an axis-aligned crop);
  refused when the added strip holds a second facts heading or any nutrient row; an extended crop's serving size and servings
  count are nulled unless a Tesseract read of the region agrees (`serving_size_uncorroborated`, `servings_uncorroborated`).
- Variant check: flavor evidence only from short title-like lines (top 30 % of the image or near the panel) outside ingredient/
  directions/warning blocks (incl. continuation lines) and cross-sell lines; "natural X flavor" / "X flavored" phrasing removed;
  declared words tolerate 1 edit and 0/o-style digit-letter confusions. Net weight: declared/printed quantities parsed
  ("2 lb (907 g)", "1,360 g", "32 oz"); unparseable or absent -> `net_weight_unchecked` (never counted as checked).
- Python: image bytes listed under several products -> `image_ownership_ambiguous` on all of them, usable for none;
  `paddle.reason` has paths replaced by `<path>`; Paddle RSS reported as `peak_rss_kb_paddle_run_cumulative`.
- TS seam: missing/invalid eligibility fails closed (no throw); only label-extracted data reaches the engine (`labelOnlyItem`
  drops USDA/OFF/listing data, per-package data, servings-per-package, net quantity, pack count and price); price operands need
  an explicit verified offer linkage (none today); net_mass/net_volume specs -> `package_quantity_unverified`. Still unwired.
- Single-read trust experiment (internal `single_read_trust=False` parameter only; no CLI flag): a lone PaddleOCR row whose only gate finding is
  "uncorroborated" may stay trusted if line score >= 95, registry name, explicit unit, no repair/fix flags, %DV regime-consistent
  and no differing reading anywhere. Dev: 29 -> 29 trusted correct (1 row restored, on the unusable product), 0 wrong -> NOT
  accepted (no gain). Remaining misses come from layout/parser findings (too_many_columns, overlapping_words, unrecognized
  names), not from corroboration.
- Re-run (9 products): states 9/9, 0 false eligibility, 29/54 trusted correct, 0 wrong, ~3 min 18 s total.

## QA re-review after the correction cycle (independent Opus, 2026-10-15): FAIL — M27 not closed
- D1 (medium-high, NEW false-eligibility path introduced by the correction): `_FLAVOR_PHRASE_RE` removes "natural X flavor",
  "X flavored" and "flavored with X" from title-like lines too, so a clear flavor contradiction on a front/title line is
  discarded while the output still says `declared_attributes_checked`. Synthetic e2e repro: "Chocolate Flavored" title with
  declared Vanilla -> label_usable with trusted rows; "Natural Orange Flavor" with declared Grape -> label_usable. Two tests
  (test_labels_m27.py ~331-332) encode this as intended. Fix: keep flavor terms from these phrases on title-like lines as
  evidence; rely on the ingredient-block exclusion for ingredient text; reverse those tests; add the e2e repro.
- Lows: label_unusable products still emit rows with `trusted: true` (safe at the TS gate, unsafe for a consumer ignoring
  state); the second-heading crop refusal has no strict test; one-line "NET WT 2 LB ... also available 5 LB" can hide a
  net-weight mismatch.
- Confirmed: upward-only crop extension and strip refusals, `multiple_panels_unsupported` never merged, shared-image
  ownership flag, net-weight parsing, adversarial numeric pairs untrusted, per-container/nutrient-per-price blocked,
  single_read_trust unreachable, TS gate fails closed (USDA-only, USDA operand, price, net mass, missing reasons) and unwired,
  defaults/--hybrid byte-identical, metrics (9/9, 29/54, 0 wrong).

## Policy change (user, 2026-10-15): flavor and net weight no longer gate eligibility
ValueScope evaluates the seller's Nutrition/Supplement Facts image; it does not guarantee that the image matches the listing's
flavor. Supersedes the `variant_mismatch` rule above and D1/L4 of the re-review (flavor heuristics are not repaired further).
- A flavor mismatch, missing or unrecognized flavor, or a printed net weight that differs from the listing NEVER makes an
  otherwise usable label ineligible. `variant_check` is kept as a non-blocking diagnostic: `variant_discrepancy:flavor` /
  `variant_discrepancy:net_weight` flags plus the `variant_check` evidence on the attempt. Title, image identity and label
  provenance are preserved unchanged.
- Unchanged: `no_label`, `unreadable`, `no_supported_quantity`, `panel_ambiguity` / `multiple_panels_unsupported`,
  `image_ownership_ambiguous`, `extraction_unavailable`; OCR disagreement, unit, amount and serving-basis gates; missing/invalid
  semantics. Package-dependent and price metrics stay blocked (`per_container: blocked`,
  `nutrient_per_price: blocked_no_offer_linkage`; TS gate `package_quantity_unverified` and verified-offer requirement).
- Tests: the wrong-variant e2e test now asserts `label_usable` + diagnostic flag for Chocolate/Vanilla, Grape/Orange ("Natural
  Orange Flavor"), "Chocolate Flavored" vs Vanilla, unrecognized and absent flavor, and a 2 lb vs 5 lb net weight; the TS
  reason-format example no longer uses a variant reason. Gate still unwired from production routes.
- Re-run (9 products, same images): 8 label_usable (Muscle Milk now usable with `variant_discrepancy:flavor`), 1 no_label;
  0 false eligibility under the new policy. The 7 previously usable products are unchanged at 29/54 trusted correct, 0 wrong.
  Muscle Milk (no row truth file; checked by hand against the printed panel): 21 trusted rows, 20 numeric values correct
  of 31 printed rows, 0 wrong (Added Sugars kept as a `<1 g` comparator without an amount).

## QA (independent Opus, 2026-10-15) of the policy change: PASS — M27 closed
Confirmed: no flavor/net-weight path to any eligibility reason (diagnostic flags only); all other unusable reasons and OCR/
unit/serving gates unchanged; per_container / nutrient_per_price blocked; TS gate blocks net mass/volume and unlinked price
and is not imported by production code; required positive tests present (59 + 15 passed on QA's run); default/--hybrid paths
unaffected. Residual (not fixed, cosmetic): label-eligibility.ts:23 doc comment still cites "variant_mismatch" as an example
code. Open lows carried forward: label_unusable products still emit trusted rows; loose second-heading crop-refusal test.
Production rankings remain NOT label-gated.
