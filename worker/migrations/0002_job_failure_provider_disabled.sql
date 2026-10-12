-- 0002: add the distinct job failure code 'provider_disabled' (F1 option B: the live provider gate is closed while a
-- started run holds its snapshot reference and reservation). Additive: 0001_init.sql is unchanged and every existing
-- row, index and constraint is preserved. SQLite cannot alter a CHECK in place, so the jobs table is rebuilt:
-- rename -> create with the extended CHECK -> copy every row unchanged -> drop the old table. Nothing references
-- jobs(job_id) by foreign key, so no other table is touched. The statements run as one D1 migration batch (atomic:
-- if any statement fails, no part is applied).
DROP INDEX idx_jobs_wake;
ALTER TABLE jobs RENAME TO jobs_pre_0002;

CREATE TABLE jobs (
  job_id            TEXT NOT NULL PRIMARY KEY,
  type              TEXT NOT NULL CHECK (type IN ('search_fetch')),
  search_id         TEXT NOT NULL REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED,
  idempotency_key   TEXT NOT NULL UNIQUE,               -- 'search_fetch:<searchId>'
  status            TEXT NOT NULL CHECK (status IN ('queued','running','waiting','succeeded','failed','canceled')),
  stage             TEXT NOT NULL CHECK (stage IN ('trigger','poll','ingest','finalize')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  max_attempts      INTEGER NOT NULL DEFAULT 60,
  resend_count      INTEGER NOT NULL DEFAULT 0,
  stage_attempts    INTEGER NOT NULL DEFAULT 0,
  trigger_attempts  INTEGER NOT NULL DEFAULT 0,
  poll_count        INTEGER NOT NULL DEFAULT 0,
  snapshot_id       TEXT,
  lease_until       INTEGER,
  next_attempt_at   INTEGER,
  wake_at           INTEGER,
  deadline_at       INTEGER NOT NULL,
  last_error_code   TEXT CHECK (last_error_code IN ('trigger_rejected','trigger_retries_exhausted','trigger_outcome_unknown','snapshot_failed','snapshot_canceled','snapshot_deadline_exceeded','download_failed','payload_invalid','ingest_failed','search_capacity_reached','provider_disabled','canceled_by_admin','internal_error')),
  last_error_message TEXT CHECK (last_error_message IS NULL OR length(last_error_message) <= 300),
  last_error_at     INTEGER,
  enqueued_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  CHECK ((status IN ('succeeded','failed','canceled')) = (finished_at IS NOT NULL)),
  CHECK (status IN ('succeeded','failed','canceled') OR wake_at IS NOT NULL)
) WITHOUT ROWID;

INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, attempts, max_attempts, resend_count,
  stage_attempts, trigger_attempts, poll_count, snapshot_id, lease_until, next_attempt_at, wake_at, deadline_at,
  last_error_code, last_error_message, last_error_at, enqueued_at, created_at, updated_at, finished_at)
SELECT job_id, type, search_id, idempotency_key, status, stage, attempts, max_attempts, resend_count,
  stage_attempts, trigger_attempts, poll_count, snapshot_id, lease_until, next_attempt_at, wake_at, deadline_at,
  last_error_code, last_error_message, last_error_at, enqueued_at, created_at, updated_at, finished_at
FROM jobs_pre_0002;

DROP TABLE jobs_pre_0002;
CREATE INDEX idx_jobs_wake ON jobs(wake_at) WHERE wake_at IS NOT NULL;
