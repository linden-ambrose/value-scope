# M29: label-first nutrition integration and ranking eligibility (local, offline; no deploy)

Start gate: M28 committed (`f2640a9`), tree clean. Boundaries: no provider/network calls, no uploads, no installs, no
remote D1/Cloudflare/deploy; SCRAPING_ENABLED=false, LIVE_TRANSPORT_WIRED=false; missing/invalid semantics frozen.

## Audit (Overseer, read-only)
- Ranking entry points: (E1) `GET /api/searches/{id}/metrics` (live compute: `db/metric-read.ts` -> `domain/metric-ranking.ts`
  -> `domain/metric-engine.ts`); (E2) `GET /api/searches/{id}` (protein per dollar, precomputed by `materialiseSearch` ->
  `rankSearch` into `search_results`, served as stored blob). `GET /api/products/{id}` shows facts, does not rank.
- Gate `domain/label-eligibility.ts` (`labelGate`, `labelOnlyItem`) is pure and imported by nothing in production.
- Storage: `nutrition_records` already has label provenance columns (`label_source_kind`, `label_image_url`,
  `extraction_*`, `label_confirmation`, `payload_hash`); `nutrition_nutrients` holds per-nutrient rows with original
  name/value/unit, `note`, `unmapped:*` keys. `db/nutrition.ts` refuses `label_extraction` records/matches today.
  No home for per-product eligibility state/reasons/warnings/crop -> one additive local migration is needed.
- Registry: 23 TS ids (`domain/measures.ts`); Python `labels/names.py` lists the vitamins/minerals seen in M20-M28 as
  KNOWN_UNMAPPED. Metric route uses `basisPolicy: per_package_total`; `labelOnlyItem` strips servings-per-package, so
  label nutrient-only ratios need `same_basis` (engine supports it).

## Design
1. Registry (additive): vitamin_e (mg), vitamin_k (ug), thiamin, riboflavin, niacin, vitamin_b6, pantothenic_acid (mg),
   biotin, iodine, selenium, chromium, molybdenum (ug), copper, manganese, choline, chloride (mg), polyunsaturated_fat,
   monounsaturated_fat, soluble_fiber, insoluble_fiber, sugar_alcohol (g), epa, dha (mg). Distinct ids, no cross-aliases
   (soluble != total fiber, added != total sugars, EPA != DHA != omega-3, B6 != B12). Bare "Vitamin A"/"Folate" stay
   unmapped; IU never converts to mass. Python hints mirror the TS aliases (hint only; TS resolves).
2. Bridge: Python `labels/ingest_export.py` turns product-CLI output into a versioned, deterministic, path-free ingest
   bundle; TS `db/label-ingest.ts` validates it and writes (one batch, idempotent by bundle hash):
   `nutrition_records` (source label_extraction, `label_extraction:<productId>`), `nutrition_nutrients` (trusted mapped rows ->
   present/zero; untrusted rows -> `unavailable` with original values + note; unmapped -> `unmapped:label_extraction:*`),
   and new `label_evidence` (product_id PK: state, reasons, warnings, image/crop provenance, nutrition_id, bundle_hash).
   USDA/OFF records and `nutrition_matches` are never touched.
3. Gate at E1 (read time): eligibility from `label_evidence`; ineligible -> `no_nutrition_match`; eligible -> engine sees
   `labelOnlyItem` of the label record only; price operands -> `unverifiable`; net_mass -> `package_quantity_unverified`;
   nutrient-only specs use `same_basis`. Gate at E2: see decision below.

## Acceptance (frozen before implementation)
A1 Eligible label nutrients persist via the bundle -> D1 path and appear ranked in E1 for >= 2 nutrient ratios.
A2 No-label / unusable / extraction_unavailable / malformed / missing-evidence products are excluded at E1 and E2,
   including USDA/OFF-matched and legacy records. A3 Flavor/net-weight warnings never block nutrient-only ranking.
A4 Price and package operands blocked for every item (no verified offer linkage exists). A5 Provenance (image/crop ref,
   original name/value/unit, OCR flags, verified=false) survives storage and the API shows label values as unverified.
A6 Re-import identical bundle = no change; corrupt bundle = rejected with nothing written; shared label images across
   products allowed (see policy below). A7 Missing/invalid semantics and existing reason codes unchanged; contract changes additive only.
A8 Independent Opus QA PASS on final code.

## Decision (user, 2026-10-15): E2 gated with existing codes
E2 is gated at read time, including blobs materialised before M29: ineligible -> unranked `nutrition_not_found`;
label_usable -> unranked `servings_per_package_missing` (OCR package totals and price are blocked). No contract change.
Until offer linkage exists, E2 ranks 0 products; E1 nutrient-only ratios are the label-derived ranking surface.

## Frozen bridge contract: ingest bundle `valuescope.label_ingest.v1` (JSON, UTF-8, sorted keys, no paths/URLs/OCR line text)
{"schema":"valuescope.label_ingest.v1","pipeline_version":str<=40,"products":[ sorted by product_id, unique, <=200
 {"product_id":str (must exist in D1 `products`, else that product is rejected),
  "state":"label_usable"|"label_unusable"|"no_label"|"extraction_unavailable","reasons":[str<=80]<=64 sorted,
  "warnings":[str<=80]<=32 sorted (e.g. variant_discrepancy:flavor, variant_discrepancy:net_weight),
  "image":null|{"image_index":int>=0,"image_sha256":hex64,"crop_kind":str<=40,"crop_box":[4 ints>=0]},
  "ocr":null|{"engine":"paddle","models":str<=80,"reads":int 1..4},
  "serving":null|{"amount":num>0|null,"unit":str<=10|null,"household_text":str<=80|null,"servings_per_container":num>0|null},
  "rows":[ <=200, label order
   {"name":str<=200 (printed name),"nutrient_id":str|null (Python hint; TS re-resolves, hint never trusted alone),
    "trusted":bool,"status":str<=40,"amount":num>=0|null,"comparator":null|"less_than","unit":str<=10|null,
    "basis":"per_serving"|"per_100g"|"per_100ml"|null,"dv_percent":num|null,"flags":[str<=80]<=32}],
  "verified":false,"offer_link":"not_linked"}]}
state=label_usable requires image and ocr non-null and >= 1 trusted row that resolves to a registry id; otherwise the
product is stored as not eligible (`label_evidence` reason `no_safe_nutrients`). Bundle hash = sha256 of canonical JSON.

## Policy update (user, 2026-10-18): shared label images allowed (supersedes the M27 shared-bytes rule and plan A6)
Images arrive from the marketplace API already associated with their ASIN; that association is the product association.
Identical label images (same sha256) on different products are allowed and invalidate neither: no cross-product hash
uniqueness, invalidation or ownership check (Python product path and TS ingest). Eligibility = an API-associated image with a
usable label and >= 1 safely extracted nutrient. Shared images, flavor and net-weight differences never block. Fail-closed
for missing labels, unusable extraction, ambiguous values and malformed provenance is unchanged. Import is product by
product: a product omitted from a later bundle keeps its earlier evidence (no full-replace mode). `ocr` provenance is
exported only when OCR actually ran with recorded models.

## QA
- Opus QA 1 (f1b378c3d43c): FAIL. D1 shared image hash not enforced (made obsolete by the 2026-10-18 policy), D2 made-up
  OCR provenance, D3 full-replace mode and id naming, D4 misleading price notice.
- Correction cycle (user-authorised): nutrition-developer, sonnet (GLiDE fallback after HTTP 401).
- Opus QA 2 (same key): PASS, M29 closed.
  - Python: 119 (M27/M29) and 667 label tests passed.
  - Worker: typecheck clean; 3713 passed, 1 failed, 7 skipped. The failure is the existing secrets-scan finding on the
    unchanged fixture `m20-label-extraction.json`: an image sha256, not a credential.
- Residual lows:
  - `product.py` `image_owners()` is dead code.
  - The exporter defaults `reads` to 1 and hard-codes engine "paddle" when its input is malformed (unreachable from
    today's product output).
  - No assertion checks the exact text of the ungated `no_priced_products` message.
  - Ingest has no production caller (route, CLI or image acquisition); migration 0004 is local only.
  - E2 ranks 0 products until offer/package linkage exists.
  - `web/src/fixtures/m18-e2e-metrics.json` shows ungated values.
