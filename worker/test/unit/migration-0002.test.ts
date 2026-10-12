// Migration 0002 (provider_disabled job failure code): applied over a POPULATED 0001 database with real SQLite
// (node:sqlite), not an empty one. Checks row/index/constraint preservation, the new code, TS<->SQL parity and
// atomic failure (a failing copy leaves the 0001 schema and rows intact).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { JOB_FAILURE_CODES } from "../../src/internal";
import { extractCheckLists } from "./helpers/sql-checks";

const M1 = readFileSync("migrations/0001_init.sql", "utf8");
const M2 = readFileSync("migrations/0002_job_failure_provider_disabled.sql", "utf8");
const COLS = ["job_id", "type", "search_id", "idempotency_key", "status", "stage", "attempts", "max_attempts", "resend_count",
  "stage_attempts", "trigger_attempts", "poll_count", "snapshot_id", "lease_until", "next_attempt_at", "wake_at", "deadline_at",
  "last_error_code", "last_error_message", "last_error_at", "enqueued_at", "created_at", "updated_at", "finished_at"];

function populated1(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(M1);
  db.exec(`INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status,
    listing_stage, nutrition_stage, requested_at, updated_at) VALUES
    ('s1','US|whey|1','US','whey','whey',1,'queued','pending','pending',1,1),
    ('s2','US|oats|1','US','oats','oats',1,'queued','pending','pending',1,1),
    ('s3','US|rice|1','US','rice','rice',1,'queued','pending','pending',1,1)`);
  const ins = (id: string, sid: string, status: string, stage: string, wake: number | null, err: string | null, fin: number | null) =>
    db.prepare(`INSERT INTO jobs (job_id,type,search_id,idempotency_key,status,stage,attempts,deadline_at,wake_at,last_error_code,
      last_error_message,last_error_at,created_at,updated_at,finished_at,snapshot_id,lease_until,trigger_attempts,poll_count)
      VALUES (?,?,?,?,?,?,7,999,?,?,?,?,5,6,?,?,?,2,3)`)
      .run(id, "search_fetch", sid, `search_fetch:${sid}`, status, stage, wake, err, err === null ? null : "msg", err === null ? null : 6, fin, "snap-" + id, 1234);
  ins("j1", "s1", "running", "poll", 100, null, null);
  ins("j2", "s2", "failed", "ingest", null, "internal_error", 6);
  ins("j3", "s3", "failed", "trigger", null, "search_capacity_reached", 6);
  return db;
}

describe("migration 0002 over a populated 0001 database", () => {
  it("preserves every row byte-for-byte, the wake index, unique key and CHECKs; accepts provider_disabled afterwards", () => {
    const db = populated1();
    const before = db.prepare("SELECT * FROM jobs ORDER BY job_id").all();
    expect(before).toHaveLength(3);
    expect(() => db.prepare("UPDATE jobs SET last_error_code='provider_disabled' WHERE job_id='j2'").run()).toThrow(); // 0001 refuses it

    db.exec(M2);

    expect(db.prepare("SELECT * FROM jobs ORDER BY job_id").all()).toEqual(before);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'jobs%' OR tbl_name LIKE 'jobs%' ORDER BY name").all()
      .map((r) => r["name"])).toEqual(expect.arrayContaining(["jobs", "idx_jobs_wake"]));
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'jobs_pre_0002'").all()).toEqual([]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_jobs_wake'").get()?.["sql"]).toContain("WHERE wake_at IS NOT NULL");
    const ddl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'").get()?.["sql"]);
    expect(ddl).toContain("WITHOUT ROWID");
    expect(ddl).toContain("job_id            TEXT NOT NULL PRIMARY KEY");
    expect(ddl).toContain("REFERENCES searches(search_id) DEFERRABLE INITIALLY DEFERRED");
    expect(ddl).toContain("idempotency_key   TEXT NOT NULL UNIQUE");
    expect(db.prepare("PRAGMA table_info(jobs)").all().map((c) => c["name"])).toEqual(COLS);

    db.prepare("UPDATE jobs SET last_error_code='provider_disabled', last_error_message='provider_disabled' WHERE job_id='j2'").run();
    expect(db.prepare("SELECT last_error_code FROM jobs WHERE job_id='j2'").get()).toEqual({ last_error_code: "provider_disabled" });
    // unchanged constraints
    expect(() => db.prepare("UPDATE jobs SET last_error_code='nope' WHERE job_id='j2'").run()).toThrow();
    expect(() => db.prepare("UPDATE jobs SET status='failed', finished_at=NULL WHERE job_id='j1'").run()).toThrow();
    expect(() => db.prepare("UPDATE jobs SET wake_at=NULL WHERE job_id='j1'").run()).toThrow();
    expect(() => db.prepare("INSERT INTO jobs (job_id,type,search_id,idempotency_key,status,stage,deadline_at,wake_at,created_at,updated_at) VALUES ('jx','search_fetch','s1','search_fetch:s1','queued','trigger',1,1,1,1)").run()).toThrow(); // UNIQUE
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  });

  it("is atomic: a failing copy inside a transaction leaves the 0001 table and rows untouched", () => {
    const db = populated1();
    const before = db.prepare("SELECT * FROM jobs ORDER BY job_id").all();
    // poison: a row the NEW table would reject (finished_at set while status running) cannot exist in 0001 either, so
    // simulate failure by making the M2 statement list fail midway (duplicate index name).
    db.exec("CREATE TABLE zz (x)");
    const broken = M2.replace("CREATE INDEX idx_jobs_wake ON jobs(wake_at) WHERE wake_at IS NOT NULL;", "CREATE TABLE zz (x);");
    db.exec("BEGIN");
    expect(() => db.exec(broken)).toThrow();
    db.exec("ROLLBACK");
    expect(db.prepare("SELECT * FROM jobs ORDER BY job_id").all()).toEqual(before);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('jobs_pre_0002','idx_jobs_wake')").all()
      .map((r) => r["name"])).toEqual(["idx_jobs_wake"]);
    db.close();
  });

  it("an empty 0001 database migrates too, and the TS enum equals the final SQL CHECK list (order included)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(M1);
    db.exec(M2);
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
    db.close();
    const lists = extractCheckLists(M1 + "\n" + M2);
    expect(lists["jobs.last_error_code"]).toEqual([...JOB_FAILURE_CODES]);
    expect(lists["jobs.last_error_code"]).toContain("provider_disabled");
    expect(lists["jobs.status"]).toEqual(["queued", "running", "waiting", "succeeded", "failed", "canceled"]);
  });
});
