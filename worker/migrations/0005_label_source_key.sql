-- 0005 (M31): per-product label source key for D1-side reuse of label results. Additive and forward-only: one new nullable
-- column on label_evidence; no existing row, column or index is rewritten and there is NO backfill (existing rows keep
-- source_key NULL = "no stored key", which never matches a computed key, so those products are simply reprocessed).
-- Written only by db/label-ingest.ts: NULL for a `valuescope.label_ingest.v1` bundle, the per-product `source_key` of a
-- `valuescope.label_ingest.v2` bundle (the label pipeline cache key: lowercase hex sha256). No image bytes, paths or text.
-- Rollback is a forward fix: ALTER TABLE label_evidence DROP COLUMN source_key.
ALTER TABLE label_evidence ADD COLUMN source_key TEXT CHECK (source_key IS NULL OR (length(source_key) = 64 AND source_key NOT GLOB '*[^0-9a-f]*'));
