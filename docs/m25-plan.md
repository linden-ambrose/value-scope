# M25: lightweight OCR engine benchmark and conditional opt-in integration (local, offline, experimental)

Precondition: M24 committed (`686c217`), tree clean. Tesseract 5.3.4 is the default and stays the default. Main project Python
3.14 / `pyproject.toml` / `uv.lock` are NOT changed. No network inference, uploads, providers, Cloudflare, Worker or
registry changes; missing/invalid semantics unchanged; OCR output stays `label_extraction`, unverified, `not_linked`.

## Data
- No new images exist (29 = the 18 development + 11 prior-evaluation images). Both sets have been evaluated before, so M25
  has NO untouched holdout and makes no generalisation claim. Truth and per-image results stay in git-ignored `.cache/`.
- M24 reference (Tesseract, `--localize opencv`): development 27/78 trusted correct (D2 5/31, D3 5/22), 0 wrong, 0/12 FP,
  servings 5/6; prior-evaluation 10/13, 0 wrong, 0/8 FP, servings 3/3.

## Candidate engine (one only)
PaddleOCR 3.7.0 (PP-OCRv5 mobile detection + recognition, CPU) in an ISOLATED Python 3.12 environment outside the
project lock (system Python 3.12.3), driven by a subprocess adapter that returns the existing word/line geometry contract.

## Decision thresholds (fixed BEFORE any PaddleOCR evaluation; not to be moved)
GO (wire an OFF-by-default opt-in `--engine paddle`) only if ALL hold, same crops, same parser and guards:
1. Development trusted-correct rows >= 32/78 (M24 27 + 5) AND D2 + D3 combined >= 15/53 (M24 10).
2. Prior-evaluation trusted-correct >= 10/13 (no regression).
3. 0 wrong trusted values (value or unit) on both sets; 0 false-positive panels; servings correct not lower on either set.
4. No safety-gate regression in the existing test suite; runtime <= 3x the Tesseract path per image.
Otherwise NO-GO: keep the benchmark harness and evidence, Tesseract unchanged, adapter not wired into the CLI.
Cross-engine agreement is never used to raise trust in either outcome.

## Results (Overseer, clean sequential run on final bytes; `python -m value_scope.labels.benchmark --engines tesseract,paddle`)
| Set | Engine | Trusted correct | Wrong trusted | FP panels | Servings | Total time | Mean / p95 s per image | OCR calls | Peak RSS (OCR) |
|---|---|---|---|---|---|---|---|---|---|
| Development 18 (78 rows) | Tesseract | 27 | 0 | 0/12 | 5/6 | 53.1 s | 2.9 / 5.7 | 127 | 129,184 kB |
| Development 18 | PaddleOCR | 46 | 0 | 0/12 | 4/6 | 639.6 s | 35.5 / 72.0 | 113 | 3,696,344 kB (~3.5 GiB) |
| Prior-evaluation 11 (13 rows) | Tesseract | 10 | 0 | 0/8 | 3/3 | 36.8 s | 3.3 / 7.7 | 78 | 130,188 kB |
| Prior-evaluation 11 | PaddleOCR | 12 | 0 | 0/8 | 3/3 | 360.7 s | 32.8 / 74.5 | 67 | 3,820,740 kB (~3.6 GiB) |
Dense panels: D2 5/31 -> 23/31, D3 5/22 -> 2/22 (D2+D3 10/53 -> 25/53). PaddleOCR's 2 scorer-unmatched trusted rows were
checked by hand: correct values under OCR-garbled names (unmapped), not wrong. Servings: PaddleOCR lost two printed counts
on the development set and gained one.

## Decision: NO-GO (thresholds unchanged)
Criteria 1 and 2 pass; criterion 3 FAILS (development servings 4/6 < 5/6) and criterion 4 FAILS (runtime 12.0x / 9.8x
Tesseract, limit 3x; peak memory ~3.5-3.6 GiB vs ~0.13 GiB). The adapter stays an internal benchmark path (`engine="paddle"`
for `benchmark.py` only); no CLI flag; Tesseract remains the default. No untouched holdout exists: these are development
and prior-evaluation comparisons, not generalisation estimates.
Evidence for a future decision (not acted on): PaddleOCR roughly doubles correct rows on dense two-column panels but is
far slower and loses some servings headers; options are a hybrid (PaddleOCR only for crops whose Tesseract read is weak),
fixing the servings loss, or higher-resolution label images, each needing new thresholds set BEFORE evaluation and a fresh
untouched image set.

## QA (independent Opus, 2026-10-14): PASS — M25 closed with NO-GO
Confirmed: CLI exposes only `--engine {tesseract,fixture}`; Tesseract outputs unchanged on both sets (only the benchmark's
own `max_total_s` parameter differs); main pyproject/uv.lock untouched; no venv/models/images tracked; adapter has no network
code and runs the worker without a shell, with timeouts, kill and cleanup; missing venv/models fail (no fallback, no
download); paddle reads pass the same parser and M22-M24 gates (adversarial line-level probes produced no trusted wrong
value); no cross-engine comparison path; metrics reproduce from stored outputs; NO-GO follows from the fixed thresholds.
Residual lows (not blocking; relevant only if PaddleOCR is ever enabled): one side-by-side test assertion is weak; worker
replies have no size cap and a restart after timeout is not counted in the per-image budget; an empty/corrupt model folder
is not proven to avoid a download attempt (env flags only, no network sandbox).
