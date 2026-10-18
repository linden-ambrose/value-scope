-- 0004 (M29): per-product label evidence for label-first ranking eligibility. Additive and forward-only: one new table, no
-- existing table, row or index is touched, NO backfill (a product without a row has no eligibility and fails closed).
-- Written only by db/label-ingest.ts from a validated `valuescope.label_ingest.v1` bundle (one db.batch per bundle).
-- Rollback is a forward fix: DROP TABLE label_evidence.
--
-- state: the stored (effective) eligibility state; 'label_usable' requires the label nutrition record and the image / OCR
-- provenance. nutrition_id: NULL, or the product's own label record 'label_extraction:<product_id>'.
-- reasons_json / warnings_json: sorted JSON arrays of short codes from the label pipeline (plus ingest codes).
-- Image identity is the content hash only (no URL, no path). rows_json: per printed row ingest provenance (key, status,
-- trusted, comparator, basis, dv_percent, flags) in label order; the values themselves live in nutrition_nutrients.
CREATE TABLE label_evidence (
  product_id       TEXT NOT NULL PRIMARY KEY REFERENCES products(product_id) DEFERRABLE INITIALLY DEFERRED,
  nutrition_id     TEXT REFERENCES nutrition_records(nutrition_id) DEFERRABLE INITIALLY DEFERRED,
  state            TEXT NOT NULL CHECK (state IN ('no_label','label_unusable','extraction_unavailable','label_usable')),
  reasons_json     TEXT NOT NULL CHECK (length(reasons_json) <= 6000 AND json_valid(reasons_json) AND json_type(reasons_json) = 'array'),
  warnings_json    TEXT NOT NULL CHECK (length(warnings_json) <= 3000 AND json_valid(warnings_json) AND json_type(warnings_json) = 'array'),
  image_sha256     TEXT CHECK (image_sha256 IS NULL OR (length(image_sha256) = 64 AND image_sha256 NOT GLOB '*[^0-9a-f]*')),
  image_index      INTEGER CHECK (image_index IS NULL OR (typeof(image_index) = 'integer' AND image_index >= 0)),
  crop_kind        TEXT CHECK (crop_kind IS NULL OR length(crop_kind) <= 40),
  crop_box_json    TEXT CHECK (crop_box_json IS NULL OR (length(crop_box_json) <= 200 AND json_valid(crop_box_json)
                     AND json_type(crop_box_json) = 'array' AND json_array_length(crop_box_json) = 4)),
  ocr_engine       TEXT CHECK (ocr_engine IS NULL OR ocr_engine IN ('paddle')),
  ocr_models       TEXT CHECK (ocr_models IS NULL OR length(ocr_models) BETWEEN 1 AND 80),
  ocr_reads        INTEGER CHECK (ocr_reads IS NULL OR (typeof(ocr_reads) = 'integer' AND ocr_reads BETWEEN 1 AND 4)),
  pipeline_version TEXT NOT NULL CHECK (length(pipeline_version) BETWEEN 1 AND 40),
  bundle_hash      TEXT NOT NULL CHECK (length(bundle_hash) = 64 AND bundle_hash NOT GLOB '*[^0-9a-f]*'),
  rows_json        TEXT NOT NULL CHECK (length(rows_json) <= 50000 AND json_valid(rows_json) AND json_type(rows_json) = 'array'),
  ingested_at      INTEGER NOT NULL CHECK (typeof(ingested_at) = 'integer' AND ingested_at >= 0),
  -- image and OCR provenance are all-or-nothing groups
  CHECK ((image_sha256 IS NULL) = (image_index IS NULL) AND (image_sha256 IS NULL) = (crop_kind IS NULL) AND (image_sha256 IS NULL) = (crop_box_json IS NULL)),
  CHECK ((ocr_engine IS NULL) = (ocr_models IS NULL) AND (ocr_engine IS NULL) = (ocr_reads IS NULL)),
  -- a label record exists only with image + OCR provenance, and it is the product's own label record
  CHECK (nutrition_id IS NULL OR (nutrition_id = 'label_extraction:' || product_id AND image_sha256 IS NOT NULL AND ocr_engine IS NOT NULL)),
  CHECK (state <> 'label_usable' OR nutrition_id IS NOT NULL)
) WITHOUT ROWID;
