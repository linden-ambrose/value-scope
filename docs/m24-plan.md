# M24: better complete nutrient-row extraction (local, offline, experimental)

Precondition: M23 committed (`69d001c`), tree clean. Tesseract 5.3.4 + opencv-python-headless 5.0.0.93 already installed;
no dependency change planned. No network, LLM/VLM, Worker/registry/ranking change; missing/invalid unchanged; OCR output
stays `label_extraction`, unverified, `not_linked`. Open defects carried forward unchanged: M20 whole-image H1/M1, M22
stable whole-image vs crop disagreement, M22 cross-segment servings leakage; M23 lows (contrived qualifier swallow,
single-vote DV regime).

## Data (counts only; images, truth and per-image results stay in git-ignored `.cache/m24-eval/`)
- Development set: the 18 images used through M23 (6 panels, 12 non-labels, 78 printed quantitative rows).
- HELD-OUT set (new in M24, frozen before development, never shown to the developer): 11 new images of 3 new products
  (3 panels: two images of one product's Supplement Facts at different resolutions and one sparse supplement panel;
  8 non-labels incl. a nutrient-claim marketing graphic and a listing screenshot); 13 printed quantitative rows.
- Truth: every printed quantitative row with unit, plus the printed servings count; %DV-only rows are not mass rows;
  each panel scored against its own image (no cross-panel matching); repeated rows count once.

## Baseline (M23 code, `--localize opencv`)
| Set | Panels | False positives | Servings | Trusted correct | Untrusted | Missing | Wrong | OCR calls | Time |
|---|---|---|---|---|---|---|---|---|---|
| Development 18 (78 rows) | 6/6 | 0/12 | 5/6 | 24 (22 + 2 scorer name misses) | 23 | 33 | 0 | 127 | 53.8 s |
| Held-out 11 (13 rows) | 3/3 | 0/8 | 3/3 | 8 | 5 | 0 | 0 | 78 | 37.1 s |

## Acceptance
More trusted-correct rows on the development set than 24/78, with 0 wrong trusted values, 0 false-positive panels and no
servings-header regression; the held-out set is then measured once and reported as-is (no tuning on it).

## Loss inventory (development 18; rows not trusted-correct, one primary cause each; counts only)
Heuristic attribution (script in /tmp): matched output row -> its blocking flag; unmatched truth row -> `name_normalisation`
when an output row carries its amount text under an unmatched name, `row_grouping` when its name and amount share an OCR line
without a row, else `not_in_ocr_words` (correct digits absent from the chosen read).

| Cause | Before (M23) | After (M24) |
|---|---|---|
| not_in_ocr_words | 16 | 11 |
| name_normalisation (mostly untrusted garbled names) | 17 | 12 |
| dv_gate: low confidence, no confirming %DV | 9 | 6 |
| dv_gate: %DV mismatch (misread digits/units) | 5 | 8 |
| dv_gate: unit/name fix unconfirmed | 4 | 6 |
| number_unit_parse (dropped decimal, split number, missing unit) | 1 | 4 |
| variant/crop dispute | 2 | 2 |
| column/segment ownership | 2 | 2 |
| row_grouping / wrong crop | 0 | 0 |
| Total lost of 78 | 56 | 51 |

Per label (before -> after), lost rows: D1 2 -> 1, D2 28 -> 26, D3 18 -> 17, D4 0 -> 0, D5 3 -> 3, D6 5 -> 4.

## Implementation (M24)
- Row completion (`pipeline._merge_variant_rows`): a nutrient the chosen read does not trust may come from another read of the
  same crop only as that read trusted it on its own, after the M22 crop gates of that read against all other reads (no
  differing trusted read; same digits + unit read by another variant). Agreement never lifts an untrusted row. [Corrected in the
  correction cycle below: as first implemented, keys read with different values were NOT reliably gated]; never from or into side-by-side segmented reads. Flag
  `merged_from_variant`; panel flag `rows_merged_from_variants`.
- Conservative OCR name repair (`names.fuzzy_name`): <= 2 letter edits to a registry/known name, runner-up >= 2 edits further
  (or the same nutrient), identical digit tokens (B1 never B12), identical kind words, >= 4 letters. Repaired rows
  (`ocr_name_fuzzy`) are trusted only with a confident, regime-consistent %DV, never vote for the DV regime and are no
  classifier evidence. Regime votes now require an exactly read nutrient name (stricter than M23).
- OCR bracket glyphs of a "(...)" pair in a name ("{as ...)", "(as ...}") are normalised (`ocr_bracket_normalised`); the
  original line text is kept.
- A wrapped name may sit up to 1.25 line heights below its first line (was < 1.0).
- Tried and dropped: a rule-free, row-spaced 4x column read (no measured gain: 26 vs 27 correct without it).

Results (development 18, `--localize opencv`): trusted correct 22 -> 27 of 78 (scorer; no scorer name misses remain),
untrusted 23 -> 28, missing 33 -> 23, wrong 0 -> 0, false-positive panels 0, servings 5/6 -> 5/6, OCR calls 127 -> 127,
time 54.3 s -> 55.4 s.

## OCR bottleneck evidence (Phase C)
On the two dense supplement panels (53 of 78 rows) the column reads contain a confident (>= 85) numeric token equal to the
printed value for only 6-8 rows across scales 3-6x and the preprocessing variants tried; the correct digits appear at any
confidence for about 29-33 rows, while roughly 25-30 % of all numeric tokens read there are misreads. Together with 11
`not_in_ocr_words` and 8 %DV-mismatch losses, recognition of the ~7 px source print (not parsing) is the limiting factor; a
stronger recogniser is the next lever to evaluate (not installed here).

## Held-out measurement (Overseer, measured ONCE after development, no tuning)
| Set | Panels | False positives | Servings | Trusted correct | Untrusted | Missing | Wrong | OCR calls | Time |
|---|---|---|---|---|---|---|---|---|---|
| Held-out 11, M23 code | 3/3 | 0/8 | 3/3 | 8/13 | 5 | 0 | 0 | 78 | 37.1 s |
| Held-out 11, M24 code | 3/3 | 0/8 | 3/3 | 10/13 | 3 | 0 | 0 | 78 | 37.1 s |
Per panel (H1..H3: truth/correct before -> after): H1 6 / 2 -> 3, H2 6 / 5 -> 6, H3 1 / 1 -> 1. The held-out set is tiny
(3 panels, 2 of them the same product at different resolutions): this is evidence of no regression and of a small
transferable gain, NOT a calibrated accuracy estimate. Overseer re-run on the final bytes: labels 443 passed (455 after the correction cycle), vitest 18,
worker typecheck clean; development 27/78, 0 wrong, 0 FP, servings 5/6, 127 OCR calls, 54.0 s.

## QA (independent Opus, 2026-10-14): FAIL — M24 not closed
- H1 (high, new trust-escalation path): `_merge_variant_rows` runs after the chosen read was gated in place, so another
  read's value is checked against the already-gated chosen panel, and the merged row replaces the chosen read's row before
  `_disputed` is computed -> the disagreement disappears and `_apply_crop_disputes` gates nothing. QA repros (synthetic):
  chosen "Copper 0.9 mg" vs two reads "Copper 9 mg" -> trusted 9 mg (10x); chosen "Protein 0.5 g" vs two reads "5 g" ->
  trusted 5 g; chosen "Zinc 11 mg" (low conf) vs two reads "17 mg" -> trusted 17 mg. M23 code left all three unparsed.
  The doc/docstring claim "keys read with different values are still gated" is false for these cases; the existing merge
  test passes for the wrong reason. Fix: compute disputes from pre-merge reads, refuse to merge any key whose reads differ
  in value, gate against the un-gated chosen read, keep the chosen reading in the dispute evidence; add tests for the repros.
- L1: merge accepts rows from non-likely_label/column reads and records thin provenance (no source variant/psm).
- L2: out-of-vocabulary names can be fuzzy-repaired into a different nutrient ("Choride" -> Choline), stopped in practice
  by the %DV gate; add Chloride/Fluoride/Boron as known unmapped names.
- Confirmed: fuzzy repair does not cross B1/B12, D/D3, EPA/DHA, kinds; repaired rows need a confident regime-consistent %DV
  and never vote; bracket normalisation keeps qualifiers unmapped; caps unchanged; metrics reproduce (dev 27/78, held-out
  10/13, 0 wrong, 0 FP) — QA notes the 0 wrong only shows the H1 path was not hit on these images.

### Correction cycle (after QA FAIL H1)
- Disputes are now computed from the UN-gated reads of the crop before any gating or row completion (any confidence; a key read
  with different values across reads, or with two values for the same basis in one read); the chosen read is gated against
  un-gated snapshots of the other reads; completion fills only keys with no conflicting reading anywhere, only from likely-label
  reads; the crop's own disputes gate its own panel and, as before, every overlapping whole-image / extra panel.
- Provenance: merged rows carry `merged_from_variant` and `merged_from_variant:<transform>:psm<n>`; their line index and box are
  the source read's. Chloride, Fluoride and Boron are known unmapped names (not repairable to Choline).
- The three QA repros (0.9 vs 9 mg, 0.5 vs 5 g, 11 vs 17 mg) end unparsed with the key disputed; also via the whole-image
  fallback and overlapping extra panels.
- Re-score (development 18, opencv): trusted correct 27/78 (unchanged), untrusted 28, missing 23, wrong 0, false positives 0,
  servings 5/6, 127 OCR calls, 53.5 s.

## Final QA (independent Opus re-review, 2026-10-14): PASS — M24 closed
Final bytes (Overseer re-run): development 27/78 trusted correct, 0 wrong, 0/12 FP, servings 5/6, 127 OCR calls, 53.7 s;
held-out (frozen, never seen by the developer) 10/13, 0 wrong, 0/8 FP, servings 3/3, 78 OCR calls, 37.0 s; labels 455
passed, vitest 18, worker typecheck clean; developer full pytest 2072 passed, 2 xfailed. QA reproduced H1 fixed (disputes
from un-gated reads, structural), confirmed by in-memory reverts. Residual lows: no test isolates the crop's own dispute call
(output still protected downstream); unit-less readings do not count as dispute evidence; two different printed names that
map to one key in one read become untrusted (fails closed). Unchanged open items: M20 whole-image servings defects, M22
stable whole-image vs crop disagreement, M22 cross-segment servings leakage, M23 single-vote DV regime. Next lever (Phase C
evidence): a stronger OCR recogniser for ~7 px print, which would need a separate Python environment and user approval.
