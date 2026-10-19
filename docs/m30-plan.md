# M30: automated local label-to-ranking pipeline (local only; no deploy, no remote D1, no providers)

Start gate: M29 committed (`859a5bd`), tree clean. Local D1: no persisted state exists (`worker/.wrangler` has only tmp);
migration 0004 has never been applied locally. Secrets-scan failure (`secrets.test.ts`, image sha256 in
`m20-label-extraction.json`) reproduced on pre-M29 commit `f2640a9` in a throw-away worktree: pre-existing.

## Shortest path (reuse only)
manifest (ASIN + image paths) -> validate -> existing product CLI (`value_scope.labels.product`, M28 two-read PaddleOCR)
-> existing exporter (`ingest_export`, bundle v1) -> `wrangler d1 migrations apply --local --persist-to <dir>` (0001-0004)
-> local seed of products + one local search for the manifest ASINs (local-only scaffolding; the marketplace acquisition
that normally creates them is not wired) -> real `ingestLabelBundle` against the persisted local D1 (wrangler
`getPlatformProxy`, same persist dir) -> `wrangler dev --local --persist-to <dir>` -> real HTTP
`GET /api/searches/{id}/metrics` checks -> machine-readable summary. Same safety guards as `local-smoke.mjs`
(refuse `--remote`, allowlisted child env, WRANGLER_SEND_METRICS=false).

## Manifest `valuescope.label_pipeline_manifest.v1`
{"schema":..., "marketplace":"US", "products":[{"asin":"^[A-Z0-9]{10}$" (unique), "title":str?, "variant":{flavor?,
net_weight?, servings_per_container?, count?}?, "images":[path (relative to the manifest dir), 1..12]}] (1..200)}
product_id = `asin:US:<ASIN>`. The API's ASIN-to-image association is authoritative; one image may appear under many ASINs.

## Semantics
- Outcome per product: label_usable | no_label | label_unusable | extraction_failed (= bundle `extraction_unavailable`);
  label_usable additionally requires >= 1 stored present/zero canonical nutrient (else label_unusable/no_safe_nutrients).
- Products in the batch are replaced product by product: a newly unusable/failed/no-label result removes that product's
  previous label record and rows (no stale eligible nutrition); omitted products keep their state.
- Environment failures (PaddleOCR venv/models missing, wrangler/local D1 unavailable) abort the run BEFORE any D1 write
  (they must not revoke eligibility for the whole batch); per-product timeouts and wall-clock budget hits abort the run too
  (exit 3, incomplete extraction; nothing exported, imported or cached).
- `--dry-run`: extraction + export + bundle validation, no D1 writes, no server.
- OCR result cache keyed by image sha256 + pipeline/options version (git-ignored `.cache/`), reused only on exact match.
- D1 never receives image bytes, paths, file names or OCR line text.

## Acceptance (frozen)
C1 One command runs manifest -> extraction -> local D1 -> real Worker API and writes a JSON summary.
C2 Through real local HTTP: label products rank in >= 2 nutrient-only ratios; no-label and USDA-only control products
   do not rank; flavor/net-weight warnings and shared images do not disqualify; unmapped/withheld rows never operands;
   price and net-mass metrics blocked (`unverifiable` / `package_quantity_unverified`).
C3 Repeat run = no D1 change; eligible -> unusable replacement removes old label nutrition; malformed bundle writes
   nothing; environment failure writes nothing.
C4 Bounded: existing image/byte/timeout caps, one PaddleOCR worker, no concurrency, temp files cleaned.
C5 Tests with deterministic OCR fixtures reach the real importer + D1; one bounded real-model smoke on private images.
C6 Missing/invalid handling, reason codes, metric semantics, frontend unchanged. C7 Independent Opus QA PASS.

## How to run (local only)
Prerequisites: `uv` (project venv, no sync), Node >= 22 with the repo's installed `node_modules` (wrangler, esbuild), `tesseract`
on PATH, the isolated PaddleOCR venv `.cache/m25-paddle-venv` and models `.cache/m25-paddle-models` (or `VALUE_SCOPE_PADDLE_PYTHON`
/ `VALUE_SCOPE_PADDLE_MODELS`). Nothing is installed or downloaded; a missing prerequisite aborts before any D1 write (exit 3).

    node worker/scripts/label-pipeline.mjs --manifest labels.json --summary .cache/m30-label-pipeline/summary.json \
      [--persist-to .cache/m30-label-pipeline/d1] [--dry-run] [--demo-controls] [--keep-server] \
      [--cache-dir <dir> | --no-cache] [--ratio magnesium/sodium ...]

Manifest (`labels.json`; image paths relative to its folder, 1..12 per ASIN, the same image may appear under several ASINs):

    {"schema": "valuescope.label_pipeline_manifest.v1", "marketplace": "US", "products": [
      {"asin": "B0EXAMPLE1", "title": "Whey 2 lb", "variant": {"flavor": "Vanilla", "net_weight": "2 lb"}, "images": ["b0example1/1.jpg", "b0example1/2.jpg"]},
      {"asin": "B0EXAMPLE2", "images": ["b0example1/2.jpg"]}]}

- Default persist dir `.cache/m30-label-pipeline/d1` (must be under `.cache/` or the OS temp dir; kept between runs). Temp work
  files (product manifest, bundle, bundled TS) live in an OS temp dir and are removed; wrangler temp dirs created by the run too.
- OCR result cache `.cache/m30-label-ocr-cache` (one JSON per product result; key = sha256 of the label-code fingerprint, OCR engine
  identity incl. model file sizes/mtimes and Tesseract version, options, variant and the ordered per-image sha256 list). Exact
  matches only; extraction failures and image errors are never cached. Delete the folder to force re-extraction.
- Local seed: one `products` row per ASIN (title from the manifest, price state `missing`, no packaging) and one `complete`
  search `srch_<sha256(ASIN list)[:20]>`; existing rows are never modified. `--demo-controls` adds `B0M30CTRL1`, a synthetic
  USDA-matched product without a label (must never rank).
- Checks: >= 2 nutrient-only ratios (auto-picked from stored present rows of eligible products, or `--ratio`), `<nutrient>/price`
  (`unverifiable`) and `<nutrient>/net_mass_g` (`package_quantity_unverified`), ineligible exclusion, `GET /api/searches/{id}`.
  Ratio mode: without `--ratio` two ratios are auto-picked and both must rank; with `--ratio` (one or more) every requested ratio
  must rank. Exit 0 = all checks passed; 1 = a check failed (NOTE: exit 1 can happen AFTER a successful seed + ingest: the D1
  writes stay, only the HTTP checks failed); 2 = input / bundle rejected (nothing written); 3 = environment / OCR infrastructure
  unavailable (nothing written).
- Incomplete vs genuine (full list in `src/value_scope/labels/label_pipeline.py`): ANY incomplete extraction aborts the WHOLE run
  with exit 3 before export / import / cache; the message names the ASIN. Incomplete = OCR infrastructure (PaddleOCR missing,
  warm-start failure, crash / exit, not ready, startup OR per-read timeout, malformed / oversized / invalid output; whole-image
  Tesseract errors; crop or crop-variant Tesseract reads that failed in the engine, `read_health.crop_read_failures > 0`) and
  wall-clock limits that skipped required reads (per-product PaddleOCR budget: `paddle_time_cap` or a read plan cut by time;
  per-image crop time cap: `read_health.crop_time_cap`). The caps themselves are unchanged.
  Genuine (updates eligibility) = completed extractions: no_label, label_unusable, label_usable; image input / decode errors;
  and the time-independent output guarantees (OCR-call cap, pixel caps `paddle_pixel_cap`).
- Cache entries are written only for complete extractions (every attempt ran every requested read; budget-truncated reads abort;
  pixel-capped reads (`reads_completed < n`, deterministic) are exported but not cached).
- Wrangler: `WRANGLER_SEND_METRICS=false`, `WRANGLER_HIDE_BANNER=true` (skips the banner update check), `--env-file <empty temp
  file>` (no .env loading); wrangler 4.149 has no switch for its error-path / compatibility-date npm update check (one registry
  lookup may be attempted there; non-fatal).
- Note: same-basis per-serving ratios need a serving size in g or ml (existing engine rule); capsule / tablet labels without a
  mass serving are stored but report `incompatible_basis`.

## QA
- Opus QA 1 (739434fe633e): FAIL. HIGH-1 a PaddleOCR start failure revoked the whole batch; MEDIUM-2 degraded results cached.
- Correction 1 (user-authorised): FAIL on Opus QA 2. MEDIUM-A: Tesseract crop-read failures were swallowed and cached.
- Correction 2 (user-authorised, final): Opus QA 3 (ce044faeb77f) PASS (qualified); M30 closed.
  - Python: 39 M30 tests and 706 label tests passed.
  - Worker: typecheck clean; m29/m30 HTTP tests 19 passed. `worker/src` is unchanged in M30.
- Overseer real-model run on the final code: 9 private products, ok, no abort, 4 min 36 s, peak RSS 1.44 GB.
  - Outcomes identical to the first run: 6 label_usable, 1 no_label, 2 no_safe_nutrients.
  - Repeat run: 0 written, 9 cache hits, 8.9 s.
  - Missing-models probe: exit 3, sqlite byte-identical.
- Residual lows:
  - The classifier is a deny-list: an unknown future reason code would count as genuine (none is producible today).
  - Test gaps: phase-2 and column time caps, a crop-failure test at node/D1 level, a baseline byte-identity test, and
    the pixel-cap path end to end.
  - A crop that deterministically makes Tesseract exit non-zero, or a machine that always hits the 60 s per-image cap,
    blocks every batch containing that ASIN. This fails closed; it is a liveness risk only.
  - A transient `file_not_found` counts as genuine (existing behaviour).
  - The full worker suite last showed 2 `prune.test.ts` timeouts under load; the file passes when run alone.
  - Same-basis ratios need a serving size in g or ml, so capsule labels report `incompatible_basis`.
  - Products and searches come from a local seed; there is no marketplace acquisition.
