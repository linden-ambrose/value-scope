# M26: selective PaddleOCR fallback (Tesseract-first hybrid), local, offline, experimental

Start gate: M25 committed (`e853343`), tree clean. Tesseract 5.3.4 (default). PaddleOCR assets from M25 present and reused
(isolated Python 3.12 venv `.cache/m25-paddle-venv`, PP-OCRv5 mobile det/rec in `.cache/m25-paddle-models`); no new
download or install. No network, providers, Worker/registry/ranking changes; missing/invalid frozen; OCR output stays
`label_extraction`, unverified, `not_linked`; per-container values never feed per-package or per-price metrics.

## Data
All 29 images were seen in earlier milestones: development 18 (78 rows, 6 panels, 12 non-labels) and prior-evaluation 11
(13 rows, 3 panels, 8 non-labels). Results are development/diagnostic, NOT generalisation estimates. Same manifests,
crops and annotations as M25; artifacts in git-ignored `.cache/m26-eval/`.

## Baseline (M25, same settings)
Tesseract: dev 27/78, servings 5/6, 0/12 FP, 0 wrong, mean 2.9 s, p95 5.7 s, ~0.13 GiB; prior-eval 10/13, servings 3/3,
0/8 FP, 0 wrong, mean 3.3 s, p95 7.7 s. Full PaddleOCR: dev 46/78, servings 4/6, 0 wrong, mean 35.5 s, p95 72.0 s,
~3.5 GiB; prior-eval 12/13, servings 3/3, mean 32.8 s. D2 5/31 vs 23/31; D3 5/22 vs 2/22 (complementary engines).

## Frozen GO criteria (set before any hybrid evaluation; ALL must pass; not relaxed afterwards)
(a) development trusted correct >= 28/78 AND prior-evaluation >= 10/13;
(b) servings headers correct >= 5/6 (development) AND >= 3/3 (prior-evaluation);
(c) ZERO wrong trusted values and ZERO new false-positive panels on both sets and on the adversarial fixtures;
(d) development mean <= 10 s/image over all 18 images including Paddle worker startup/fallback overhead (p95, peak RSS,
    Paddle invocations, per-image OCR time and calls also reported);
(e) with the hybrid disabled or PaddleOCR unavailable, Tesseract output is byte-for-byte unchanged.
GO -> explicit opt-in CLI flag (default stays Tesseract-only). NO-GO -> prototype/benchmark only, no CLI exposure.

## Experiment
Policies compared on the same inputs: P0 always-Tesseract, P1 full-PaddleOCR reference (M25), and at least two
deterministic Tesseract-first trigger policies using only pre-Paddle runtime evidence (no truth, no product ids).
Combination is per image/crop/panel/nutrient, fail-closed: each engine parsed independently under existing validation; a
trusted Tesseract value is never overridden; any credible disagreement (identity, amount, unit, decimal, basis, panel) ->
untrusted with conflict evidence; agreement is never verification; servings disagreements -> null.

## Implementation
`labels/hybrid.py` (trigger policies t1/t2, fail-closed per-nutrient combination, caps, provenance), `pipeline.py` (`hybrid=`
plumbing), `paddle_ocr.py` (reply-size cap; worker startup counted against the per-image budget), `benchmark.py`
(`--policies p0,p1,t1,t2`, `--paddle-variants`), `models.py` (`ImageResult.hybrid`, dropped when unset), `__main__.py`
(opt-in `--hybrid {off,t2}`, default off; stderr warning when PaddleOCR is unavailable), tests `tests/test_labels_m26.py`.
- t1: likely-label panel with >= 8 amount rows and either >= 50 % untrusted or numeric-token confidence < 0.75 (sparse and
  non-label panels never trigger t1). t2: t1 OR heading present with the servings header missing/gated (t2 CAN fire on a sparse
  supplement panel whose servings count is missing; fail-closed, costs PaddleOCR time). PaddleOCR reads the
  chosen crop only (1 read), parsed independently; combination keeps trusted Tesseract rows, any differing reading
  (amount/unit/basis/identity incl. B1 vs B12) -> untrusted `hybrid_engine_disagreement` + disputes propagated; a Paddle row
  fills a key only when no Tesseract read conflicts AND another read of the same crop corroborates it (acceptance gate, not a
  trust raise); servings disagreement -> null. Fallback to the unchanged Tesseract result on error/timeout/invalid output/
  missing assets.
- Choices made after early development runs (not predeclared; criteria unchanged): the corroboration requirement for Paddle
  rows, and the identity guard for unregistered names (which demotes some correct Tesseract rows on one panel).

## Results (Overseer; `python -m value_scope.labels.benchmark --policies p0,t1,t2 --paddle-variants 1`; same manifests/crops)
| Set | Policy | Trusted correct | Wrong | FP | Servings | Mean / p95 s | Peak RSS (Paddle) | Paddle reads |
|---|---|---|---|---|---|---|---|---|
| Development 18 (78) | p0 Tesseract | 27 | 0 | 0/12 | 5/6 | 3.0 / 5.7 | - | 0 |
| Development 18 | t1 | 31 | 0 | 0/12 | 5/6 | 4.9 / 15.9 | ~1.06 GB | 2 |
| Development 18 | t2 | 33 | 0 | 0/12 | 5/6 | 5.7 / 15.6 | ~1.17 GB | 4 |
| Prior-eval 11 (13) | p0 | 10 | 0 | 0/8 | 3/3 | 3.3 / 7.7 | - | 0 |
| Prior-eval 11 | t1 / t2 | 10 | 0 | 0/8 | 3/3 | 3.3 / 7.5 | - | 0 (no trigger fired) |
Full PaddleOCR reference (M25): development 46/78, servings 4/6, mean 35.5 s. Dense panels with t2: D2 5 -> 11/31, D3 5 -> 3/22.
t2 triggered on 4 development images (2 `t1:dense_table_mostly_untrusted`, 2 `t2:servings_header_missing`); no fallbacks.

## Decision (frozen criteria): GO for policy t2, 1 PaddleOCR read, as an explicit opt-in
(a) 33 >= 28 and 10 >= 10; (b) 5/6 and 3/3; (c) 0 wrong, 0 FP on both sets (+ adversarial tests); (d) mean 5.7 s <= 10 s;
(e) `--hybrid off` output equals the Tesseract output (verified by CLI run and test). Caveats: the prior-evaluation set never
triggered PaddleOCR (hybrid untested there); all 29 images are development/diagnostic, so this is not a generalisation
estimate; the trigger thresholds were chosen on the development set. Default stays Tesseract-only.

## QA (independent Opus, 2026-10-15): PASS (qualified) — M26 closed, GO as opt-in
No data-integrity defect: every engine disagreement probed (0.9/9 mg, 0.5/5 g, 11/17 mg, mg/mcg, B1/B12, D3 25 vs D 2.5,
low-confidence conflicting Tesseract reads) ends untrusted; PaddleOCR agreement never raises trust (a fill needs PaddleOCR's
own parser trust AND an identical ungated Tesseract reading); `servings_from_paddle` cannot fire with the default 1 read;
mixed-engine derived amounts are dropped; no absolute paths; criterion (e) byte identity confirmed via the CLI (no flag,
`--hybrid off`, and `--hybrid t2` with PaddleOCR unavailable are identical). Metrics reproduce from stored outputs.
Corrections to the results table: the "p95" values above are the second-largest per-image times; with the benchmark's own
nearest-rank estimator (`p95_wall_s`) development p95 = per-image maximum = 28.8 s (t1) / 25.5 s (t2); criterion (d) is the
mean and is unaffected. When PaddleOCR is unavailable at run start no hybrid block is emitted (byte identity); the signals are
the stderr warning and the absence of the `hybrid_*` report parameters.
Residual lows (not fixed): stale "not exposed in the normal CLI" docstrings in hybrid.py and benchmark.py; hybrid PaddleOCR
budgets (60 s/image, 600 s/run) are independent of `--max-total-s` (one image can overrun the remaining run budget by up to
~60 s); only OcrError/ValueError/KeyError/TypeError are contained inside the hybrid step; no unit test drives the crop path or
cross-panel dispute propagation of `apply` (the crop path did run on 3 of the 4 development triggers).
Open items carried forward unchanged: M20 whole-image servings defects, M22 stable whole-image vs crop disagreement, M22
cross-panel servings leakage, M23 single-row DV regime. OCR output remains experimental, offline, unverified, not linked.
Reproduce: `uv run python -m value_scope.labels --input <folder|manifest> --output out.json --engine tesseract --localize opencv --hybrid t2`;
benchmark: `uv run python -m value_scope.labels.benchmark --input <manifest> --policies p0,t1,t2 --paddle-variants 1 --out-dir <dir>`.
