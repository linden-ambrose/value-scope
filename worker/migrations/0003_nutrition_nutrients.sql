-- 0003 (M14): flexible per-nutrient records. Additive and forward-only: one new table + one new index; no existing table,
-- row or index is touched and there is NO backfill (no write amplification, nothing inferred). Until a writer calls
-- writeNutrientRows for a nutrition_id, readers synthesise rows from the seven legacy nutrition_records columns, which stay
-- authoritative for existing readers. Rollback is a forward fix: DROP TABLE nutrition_nutrients (its index goes with it).
--
-- Absent row = not reported (missing). Basis and quantity evidence stay on nutrition_records (one basis per record).
-- nutrient_key = a registry id, or 'unmapped:<source>:<sourceNutrientId>' (never checked against a fixed id list so
-- provider nutrients without a registry id stay representable). Lowercase-safe charset enforced via GLOB.
--
-- record_fetched_at snapshots nutrition_records.fetched_at at write time (copied by the writer in the SAME statement).
-- nutrition_records is upserted in place on refresh (basis/serving/legacy columns rewritten), so rows whose
-- record_fetched_at differs from the parent's fetched_at are STALE and readers ignore them.
CREATE TABLE nutrition_nutrients (
  nutrition_id      TEXT NOT NULL REFERENCES nutrition_records(nutrition_id) DEFERRABLE INITIALLY DEFERRED,
  nutrient_key      TEXT NOT NULL CHECK (length(nutrient_key) BETWEEN 1 AND 80 AND nutrient_key NOT GLOB '*[^a-z0-9_:.-]*'),
  state             TEXT NOT NULL CHECK (state IN ('present','zero','trace','unavailable','invalid','unmapped')),
  record_fetched_at INTEGER NOT NULL,
  amount            REAL,                                -- canonical unit; non-NULL only for present (>0) and zero (=0)
  unit              TEXT CHECK (unit IN ('g','mg','ug','kcal')),
  source_nutrient_id TEXT CHECK (source_nutrient_id IS NULL OR length(source_nutrient_id) BETWEEN 1 AND 80),
  original_name     TEXT CHECK (original_name IS NULL OR length(original_name) <= 200),
  original_value    REAL CHECK (original_value IS NULL OR (typeof(original_value) IN ('real','integer')
                      AND original_value < 1e300 AND original_value > -1e300 AND (original_value >= 0 OR state = 'invalid'))),
  original_unit     TEXT CHECK (original_unit IS NULL OR length(original_unit) <= 40),
  qualifier         TEXT CHECK (qualifier IN ('approximate')),
  note              TEXT CHECK (note IS NULL OR length(note) <= 200),
  PRIMARY KEY (nutrition_id, nutrient_key),
  CHECK (
    (state = 'present' AND typeof(amount) IN ('real','integer') AND amount > 0 AND amount < 1e300 AND unit IS NOT NULL)
    OR (state = 'zero' AND typeof(amount) IN ('real','integer') AND amount = 0 AND unit IS NOT NULL)
    OR (state NOT IN ('present','zero') AND amount IS NULL AND unit IS NULL)
  ),
  CHECK ((state = 'unmapped') = (nutrient_key GLOB 'unmapped:*')),
  CHECK (nutrient_key NOT GLOB 'unmapped:*' OR nutrient_key GLOB 'unmapped:?*')  -- non-empty suffix
) WITHOUT ROWID;

-- Cross-record lookup by nutrient (the PK already serves by-nutrition_id reads).
CREATE INDEX idx_nutrition_nutrients_key ON nutrition_nutrients(nutrient_key, state, nutrition_id);
