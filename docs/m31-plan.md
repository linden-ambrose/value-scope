# M31: ephemeral image processing, D1 nutrient cache, count-based serving ratios (local only)

Start gate: M30 committed (`b9dd7cd`), tree clean.

## Audit (Overseer)
- Originals: read in place from the manifest folder (user-owned; never written or deleted). Crops: saved only with
  product CLI `--crops-dir` (unused by the M30 pipeline). PaddleOCR: one `vs-paddle-*` temp dir per session, each crop
  PNG unlinked after its read; no leftovers found. M30 work dir (bundle, product manifest, bundled TS): OS temp, removed.
- Results: M30 per-product JSON result cache `.cache/m30-label-ocr-cache` (compact rows, no images/OCR text) keyed by
  `cache_key` (label_pipeline.py: code fingerprint + engine/model/package versions + options + variant + ordered image
  sha256s); D1 `label_evidence` (state, reasons, warnings, chosen image sha256, crop box, OCR engine/models/reads,
  pipeline_version, bundle_hash, rows_json) + `nutrition_records` / `nutrition_nutrients`. No image bytes in D1.
- Gaps: no D1-side reuse (a repeat ASIN reruns OCR unless the local JSON cache hits); a missing image aborts the whole
  manifest; count servings: exporter emits serving amount only in g/ml (household text kept), and
  `metric-engine.ts` `sameBasis` requires servingG/servingMl, so capsule/tablet labels are `incompatible_basis`.

## Design
1. Ephemeral staging (label_pipeline.py): per product, copy the API-associated images into a pipeline-owned staging dir
   (`<os tmp>/vs-label-stage-<run>/` with an ownership marker), hash, process, delete the product's staged files right after;
   whole staging dir removed in `finally`, on SIGINT/SIGTERM and on abort; stale marked staging dirs of dead runs swept at
   start. Limits: existing image count/byte/pixel/time caps + a staging disk cap. Sources are only read. Cleanup failure
   = visible error in the summary and non-zero exit. No R2, no BLOBs, no persistent image cache.
2. D1 as the nutrient cache: `source_key` (= the M30 `cache_key`, hex64) stored per product in `label_evidence`
   (local migration 0005, nullable). Before any OCR the pipeline reads stored keys for the manifest ASINs; same ASIN +
   same key => `reused_stored` (no OCR, no import, D1 untouched). Different key => reprocess and replace that product.
   The local JSON result cache stays (compact; it serves identical images across ASINs). A product whose images cannot
   all be staged/hashed => `source_unavailable`: no OCR, no import, stored evidence retained and reported as
   "retained, not reconfirmed" (never a guessed hash). Incomplete/infra failures keep the M30 abort (exit 3).
3. Count servings: TS ingest derives a count serving from `serving.household_text` when no g/ml amount exists
   (strict pattern: number + capsule|tablet|softgel|gummy|caplet|lozenge|chewable|vegcap and plurals; anything else stays
   unknown) -> nutrition_records serving_amount=N, serving_unit='piece', household text kept. `MeasurementBasis`
   per_serving gains an optional count identity (count + form); `sameBasis` accepts two per_serving bases with equal count
   identity even without g/ml. Never converted to mass, package totals or price.

## Frozen contracts
- Bundle `valuescope.label_ingest.v2` = v1 + required per-product `"source_key": hex64`; importer accepts v1 (source_key
  stored NULL) and v2. Exporter flag `--source-keys <json {product_id: hex64}>` emits v2.
- Migration `0005_label_source_key.sql`: `ALTER TABLE label_evidence ADD COLUMN source_key TEXT CHECK (source_key IS NULL
  OR (length(source_key)=64 AND source_key NOT GLOB '*[^0-9a-f]*'))`.
- TS `readLabelSourceKeys(db, productIds) -> Map<productId, {sourceKey: string|null, state: LabelState}>` in
  `worker/src/db/label-evidence.ts` (used by the pipeline through getPlatformProxy).

## Acceptance (frozen)
M1 temp images/crops removed on success, error, timeout, abort, signal; sources untouched; staging bounded; cleanup
failures visible. M2 D1 holds only compact nutrition + provenance + source_key (no bytes, transcripts, paths).
M3 same ASIN + same key = no OCR and no D1 change; changed image or extractor version = reprocess; shared images reusable
across ASINs; incomplete results never cached or imported; infra failure preserves D1; unavailable source never claims a
hash. M4 capsule/tablet labels rank in >= 2 nutrient ratios through the real local API; incompatible bases and zero
denominators keep existing semantics. M5 label-required exclusion (incl. USDA/OFF) and price/package blocking unchanged.
M6 missing/invalid semantics and public contracts unchanged. M7 independent Opus QA PASS.

## How to run (T-B pipeline; same command as M30)
    node worker/scripts/label-pipeline.mjs --manifest labels.json --summary .cache/m30-label-pipeline/summary.json \
      [--persist-to <dir>] [--staging-cap-bytes 536870912] [--dry-run] [--demo-controls] [--cache-dir <dir> | --no-cache]
Order: manifest structure + environment preflight (exit 2 / 3, nothing touched) -> local migrations (0001-0005) -> stored
`source_key`s read from D1 (`readLabelSourceKeys`, read only) -> per product: copy images into
`<os tmp>/vs-label-stage-<pid>-<random>/p<i>/` (marker `.vs-label-stage.json`), hash the staged copies, key = M30 `cache_key`
-> same key as stored => `reused_stored` (no OCR, not exported, not imported, no cache write) -> else extract (PaddleOCR
warm-started only now; local JSON result cache may hit) and export v2 -> staged files of the product removed at once ->
seed + `ingestLabelBundle` (changed products only) -> `wrangler dev` checks. `--dry-run` does not read D1 (no reuse).
- Invalidation: any change of image bytes, image order, variant, extractor code (labels/*.py), OCR engine / model / package
  / traineddata identity, options, or the TS importer closure (correction cycle: esbuild-metafile fingerprint of
  db/label-ingest.ts and its imports) changes the source_key => reprocess / re-import that product only.
- `source_unavailable` (missing / unreadable / empty / > max bytes / over the staging cap): no OCR, not exported, stored
  evidence untouched (`stored_evidence: retained_not_reconfirmed` when present; it may still rank), `source_key: null`.
- Cleanup: staging dir removed per product and in `finally`, on abort, timeout (SIGTERM, SIGKILL after 5 s) and on
  SIGINT/SIGTERM of the command (exit 130); stale MARKED dirs of dead runs are swept at start (unmarked / live dirs are never
  touched). PaddleOCR's `vs-paddle-*` session dir is removed when the session closes (normal end and every abort path;
  not after SIGKILL). Sources are only read. Cleanup failure: `cleanup.errors` in the summary, exit 5 (data may already be
  written). Exit codes: 0 ok, 1 checks failed (after D1 writes), 2 input / bundle, 3 environment / incomplete extraction
  (nothing imported or cached), 5 cleanup failed, 130 interrupted.
- Summary per product: `outcome` (label_usable | label_unusable | no_label | extraction_failed | reused_stored |
  source_unavailable | extraction_limited), `ocr_ran`, `source_key`, `staging_bytes`, `cleanup`, `stored_state`, `stored_nutrients`; run level:
  `staging.peak_bytes`, `cleanup.errors`, `d1.changed`, `ocr` (products_extracted, engine_started, reader_calls, paddle_reads).

### Correction cycle (cache defects)
- Key composition: `cache_key` = sha256(schema, sha256 of every `value_scope/labels/*.py`, OCR engine identity [Tesseract
  version + traineddata, PaddleOCR model files, package versions, or the test stub], extraction options, variant, ordered
  staged-image sha256s). D1 `source_key` = sha256(`cache_key`, importer fingerprint). Importer fingerprint = sha256 of the
  sorted (logical path, bytes) of every file in the import closure of `worker/src/db/label-ingest.ts` (esbuild metafile; stable
  across runs and cwd, no absolute paths or timestamps). The local result cache keeps the importer-independent `cache_key`
  (it stores Python output before import): an importer/registry change re-imports every product from the cache without OCR.
- Limited rule: `extraction_unavailable`; or a non-usable result with any attempt `reads_completed != requested` or
  `reads_stopped` (pixel_cap included) or any image error. A `label_usable` result whose chosen attempt completed all reads stays
  authoritative even if an unrelated image / discarded attempt failed. Limited => outcome `extraction_limited`: not exported,
  imported or cached, stored evidence untouched (`retained_not_reconfirmed`), retried next run. Stored
  `extraction_unavailable` rows are never reused. Exit precedence: 5 (cleanup) only when the run otherwise succeeded.

## QA
- Opus QA (85fd02487101): PASS (qualified); M31 closed. No critical or high findings.
- Tests:
  - Python: 64 tests in the M30/M31 files and 731 label tests passed.
  - Worker: typecheck clean; 215 tests in the M29-M31 files passed.
  - Full worker suite: 3801 passed, 7 skipped, 1 failed. The failure is the pre-existing secrets-scan finding on
    `m20-label-extraction.json`.
- Overseer real-model evidence (private, 9 products):
  - First run with the new code: outcomes identical to M30; 4 min 21 s; peak RSS 1.40 GB.
  - Staging peaked at 0.63 MB and was removed.
  - Repeat run: all 9 `reused_stored`, PaddleOCR not started, D1 unchanged, 6.8 s.
  - The real tablet product ranks vitamin_d/vitamin_e and riboflavin/vitamin_b6; the real softgel ranks fat/energy.
  - The source image tree hashes identically before and after; no temp dirs are left.
- Open findings (not fixed):
  - MEDIUM: `source_key` covers only the Python extractor. A change to the TS importer or registry (e.g. the count
    parser) does not invalidate a `reused_stored` product until its images or the Python code change.
  - MEDIUM: D1 reuse does not apply the M30 `_cacheable` rule. Stored `extraction_unavailable`, image-error and
    pixel-capped results are reused and never retried. These causes are deterministic, but the rule is inconsistent.
  - LOW: Python cleanup errors during an exit-3 abort are not reported; the node fallback removes the staging dir.
  - LOW: exit 1 becomes exit 5 when there are cleanup errors.
  - LOW: an `OSError` from `stage.open()` surfaces as a traceback (still fails closed).
  - LOW: PaddleOCR crop PNGs are not counted toward the staging cap.
  - LOW: the label-pipeline.mjs header (lines 11-18) is stale.
  - Not tested: node-level signal handling, the runChild timeout kill path, and a real PaddleOCR session dir removal
    (code-reviewed only).
- Opus QA 2 after the correction cycle (97d9ea50a987): PASS (qualified); M31 closed.
  - Both MEDIUM findings are resolved, and the LOWs on cleanup errors, exit precedence, the traceback and the mjs header too.
  - Tests: 75 in the M30/M31 files, 742 label tests, 215 worker tests in the M29-M31 files; typecheck clean.
  - Real runs: run 1 re-extracted all 9 (none limited, outcomes unchanged), 4 min 49 s, 1.43 GB. Run 2: all 9 reused,
    PaddleOCR not started, D1 unchanged, 7.6 s. Sources unchanged; no temp dirs left.
  - Residual lows:
    - worker/migrations is not in the importer fingerprint (a future data-shaping migration must bump the key schema).
    - The `label_pipeline.py:7` docstring still says source_key = cache_key.
    - The hidden `--test-max-variant-pixels` flag is not validated in node.
    - Deterministic limits are re-extracted on every run, and a label_usable product whose only usable attempt was
      pixel-capped is no longer imported.
    - A label_usable result from a lower-ranked image is persisted even when the higher-scored image failed with a
      deterministic decode error.
    - PaddleOCR crop PNGs are not counted toward the staging cap.
    - Untested end to end: a never-seen limited ASIN, a never-eligible product becoming eligible, and the
      sibling-image-failure case.
