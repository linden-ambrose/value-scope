import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Self-contained: each test drops and recreates its own zz_* tables. No migration fixture.
const db = env.DB;

async function dropTables(...names: string[]): Promise<void> {
  for (const name of names) {
    await db.exec(`DROP TABLE IF EXISTS ${name};`);
  }
}

describe("local D1 SQLite behaviour", () => {
  it("foreign_keys is ON by default and FK violations are rejected", async () => {
    await dropTables("zz_fk_c", "zz_fk_p");
    const pragma = await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
    expect(pragma?.foreign_keys).toBe(1);
    await db.exec(
      "CREATE TABLE zz_fk_p (id INTEGER PRIMARY KEY); CREATE TABLE zz_fk_c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES zz_fk_p(id));",
    );
    await expect(db.prepare("INSERT INTO zz_fk_c (id, pid) VALUES (1, 999)").run()).rejects.toThrow();
  });

  it("UNIQUE and CHECK violations are rejected", async () => {
    await dropTables("zz_uc");
    await db.exec("CREATE TABLE zz_uc (id INTEGER PRIMARY KEY, k TEXT UNIQUE, n INTEGER CHECK (n >= 0));");
    await db.prepare("INSERT INTO zz_uc (id, k, n) VALUES (1, 'a', 1)").run();
    await expect(db.prepare("INSERT INTO zz_uc (id, k, n) VALUES (2, 'a', 1)").run()).rejects.toThrow();
    await expect(db.prepare("INSERT INTO zz_uc (id, k, n) VALUES (3, 'b', -1)").run()).rejects.toThrow();
  });

  it("PARTIAL unique index is enforced only for matching rows", async () => {
    await dropTables("zz_pi");
    await db.exec(
      "CREATE TABLE zz_pi (id INTEGER PRIMARY KEY, code TEXT, active INTEGER); CREATE UNIQUE INDEX zz_pi_active ON zz_pi(code) WHERE active = 1;",
    );
    await db.prepare("INSERT INTO zz_pi (id, code, active) VALUES (1, 'x', 1)").run();
    await db.prepare("INSERT INTO zz_pi (id, code, active) VALUES (2, 'x', 0)").run();
    await expect(db.prepare("INSERT INTO zz_pi (id, code, active) VALUES (3, 'x', 1)").run()).rejects.toThrow();
  });

  it("INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING returns rows only when the WHERE holds", async () => {
    await dropTables("zz_up");
    await db.exec("CREATE TABLE zz_up (k TEXT PRIMARY KEY, v INTEGER NOT NULL);");
    const sql =
      "INSERT INTO zz_up (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE excluded.v > zz_up.v RETURNING k, v";
    const first = await db.prepare(sql).bind("a", 5).all();
    const bumped = await db.prepare(sql).bind("a", 7).all();
    const ignored = await db.prepare(sql).bind("a", 6).all();
    expect(first.results).toEqual([{ k: "a", v: 5 }]);
    expect(bumped.results).toEqual([{ k: "a", v: 7 }]);
    expect(ignored.results).toEqual([]);
  });

  it("WITHOUT ROWID table works and rejects a duplicate PK", async () => {
    await dropTables("zz_wr");
    await db.exec("CREATE TABLE zz_wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;");
    await db.prepare("INSERT INTO zz_wr (k, v) VALUES ('a', 'x')").run();
    await expect(db.prepare("INSERT INTO zz_wr (k, v) VALUES ('a', 'y')").run()).rejects.toThrow();
    const sch = await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'zz_wr'").first<{ sql: string }>();
    expect(sch?.sql).toMatch(/WITHOUT ROWID/i);
  });

  it("row-value IN ((a,b),(c,d)) matches pairs", async () => {
    await dropTables("zz_rv");
    await db.exec("CREATE TABLE zz_rv (a INTEGER, b TEXT);");
    await db.exec("INSERT INTO zz_rv VALUES (1,'x'),(2,'y'),(1,'y');");
    const rows = await db
      .prepare("SELECT a, b FROM zz_rv WHERE (a, b) IN ((1,'x'),(2,'y')) ORDER BY a, b")
      .all();
    expect(rows.results).toEqual([
      { a: 1, b: "x" },
      { a: 2, b: "y" },
    ]);
  });

  it("db.batch is atomic: a failing second statement rolls back the first", async () => {
    await dropTables("zz_bt");
    await db.exec("CREATE TABLE zz_bt (id INTEGER PRIMARY KEY, n INTEGER CHECK (n >= 0));");
    const stmts = [
      db.prepare("INSERT INTO zz_bt (id, n) VALUES (1, 1)"),
      db.prepare("INSERT INTO zz_bt (id, n) VALUES (2, -1)"),
    ];
    await expect(db.batch(stmts)).rejects.toThrow(/CHECK constraint failed/);
    const count = await db.prepare("SELECT COUNT(*) AS c FROM zz_bt").first<{ c: number }>();
    expect(count?.c).toBe(0);
  });

  it("run() meta exposes changes and rows_written", async () => {
    await dropTables("zz_mt");
    await db.exec("CREATE TABLE zz_mt (id INTEGER PRIMARY KEY, v TEXT);");
    const res = await db.prepare("INSERT INTO zz_mt (id, v) VALUES (1, 'a')").run();
    expect(res.meta.changes).toBe(1);
    expect(res.meta.rows_written).toBe(1);
  });
});
