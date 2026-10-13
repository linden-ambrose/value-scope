// Migration 0003 (nutrition_nutrients) with real SQLite (node:sqlite): chain 0001->0002->0003, application over populated
// legacy rows (no backfill, nothing touched), per-state constraints, deferred FK, TS<->SQL enum parity, query plans.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { NUTRIENT_ROW_STATES, NUTRIENT_ROW_UNITS } from "../../src/db/nutrient-rows";
import { extractCheckLists } from "./helpers/sql-checks";

const M = ["0001_init.sql", "0002_job_failure_provider_disabled.sql"].map((f) => readFileSync(`migrations/${f}`, "utf8"));
const M3 = readFileSync("migrations/0003_nutrition_nutrients.sql", "utf8");

function fresh(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const m of M) db.exec(m);
  return db;
}
const rec = (db: DatabaseSync, id: string, cols: Record<string, number | null> = {}): void => {
  const names = ["nutrition_id", "source", "source_ref", "basis_kind", "fetched_at", "expires_at", ...Object.keys(cols)];
  db.prepare(`INSERT INTO nutrition_records (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`)
    .run(id, "usda_fdc", id.split(":")[1] ?? "1", "per_100g", 1, 2, ...Object.values(cols));
};
type V = string | number | null;
function ins(db: DatabaseSync, o: Record<string, V>): void {
  const row = { nutrition_id: "usda_fdc:1", nutrient_key: "protein", state: "present", amount: 5, unit: "g", record_fetched_at: 1, ...o };
  const c = Object.keys(row);
  db.prepare(`INSERT INTO nutrition_nutrients (${c.join(",")}) VALUES (${c.map(() => "?").join(",")})`).run(...Object.values(row) as V[]);
}

describe("migration 0003", () => {
  it("applies after 0001+0002 over populated legacy rows without touching them and without backfill", () => {
    const db = fresh();
    rec(db, "usda_fdc:1", { protein_g: 12, fat_g: 0 });
    rec(db, "usda_fdc:2");
    const before = db.prepare("SELECT * FROM nutrition_records ORDER BY nutrition_id").all();
    db.exec(M3);
    expect(db.prepare("SELECT * FROM nutrition_records ORDER BY nutrition_id").all()).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM nutrition_nutrients").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%nutrition_nutrients%' ORDER BY name").all().map((r) => r["name"]))
      .toEqual(expect.arrayContaining(["idx_nutrition_nutrients_key", "nutrition_nutrients"]));
    const ddl = String(db.prepare("SELECT sql FROM sqlite_master WHERE name='nutrition_nutrients'").get()?.["sql"]);
    expect(ddl).toContain("WITHOUT ROWID");
    expect(ddl).toContain("REFERENCES nutrition_records(nutrition_id) DEFERRABLE INITIALLY DEFERRED");
    expect(M3.split("\n").filter((l) => /^\s*(DROP|ALTER|UPDATE|DELETE)\b/i.test(l))).toEqual([]);
    db.close();
  });

  it("CHECK enums equal the TypeScript enums", () => {
    const lists = extractCheckLists(M3);
    expect(lists["nutrition_nutrients.state"]).toEqual(NUTRIENT_ROW_STATES);
    expect(lists["nutrition_nutrients.state"]).toEqual(["present", "zero", "trace", "unavailable", "invalid", "unmapped"]);
    expect(lists["nutrition_nutrients.unit"]).toEqual(NUTRIENT_ROW_UNITS);
    expect(lists["nutrition_nutrients.unit"]).toEqual(["g", "mg", "ug", "kcal"]);
    expect(lists["nutrition_nutrients.qualifier"]).toEqual(["approximate"]);
  });

  describe("constraints", () => {
    const db = fresh();
    db.exec(M3);
    rec(db, "usda_fdc:1");
    it("accepts one valid row of every state and several nutrients per profile", () => {
      ins(db, {});
      ins(db, { nutrient_key: "fat", state: "zero", amount: 0, unit: "g" });
      ins(db, { nutrient_key: "sodium", state: "trace", amount: null, unit: null });
      ins(db, { nutrient_key: "fiber", state: "unavailable", amount: null, unit: null });
      ins(db, { nutrient_key: "sugar", state: "invalid", amount: null, unit: null, original_value: -3, original_unit: "g", note: "negative" });
      ins(db, { nutrient_key: "unmapped:usda_fdc:1234", state: "unmapped", amount: null, unit: null, source_nutrient_id: "1234", original_name: "Choline", original_value: 40, original_unit: "mg", qualifier: "approximate" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM nutrition_nutrients").get()).toEqual({ n: 6 });
    });
    const rejects: [string, Record<string, V>][] = [
      ["duplicate PK", { nutrient_key: "protein" }],
      ["present amount 0", { nutrient_key: "k1", amount: 0 }],
      ["present amount NULL", { nutrient_key: "k2", amount: null }],
      ["present unit NULL", { nutrient_key: "k3", unit: null }],
      ["present negative", { nutrient_key: "k4", amount: -1 }],
      ["zero with amount>0", { nutrient_key: "k5", state: "zero", amount: 1 }],
      ["zero unit NULL", { nutrient_key: "k6", state: "zero", amount: 0, unit: null }],
      ["trace with amount", { nutrient_key: "k7", state: "trace", amount: 1, unit: null }],
      ["trace with unit", { nutrient_key: "k8", state: "trace", amount: null, unit: "g" }],
      ["unavailable with amount", { nutrient_key: "k9", state: "unavailable", amount: 1, unit: "g" }],
      ["invalid with amount", { nutrient_key: "k10", state: "invalid", amount: 1, unit: "g" }],
      ["unmapped with amount", { nutrient_key: "unmapped:a:1", state: "unmapped", amount: 1, unit: "g" }],
      ["unmapped state, registry key", { nutrient_key: "k11", state: "unmapped", amount: null, unit: null }],
      ["unmapped key, present state", { nutrient_key: "unmapped:a:2" }],
      ["bad unit", { nutrient_key: "k12", unit: "oz" }],
      ["bad state", { nutrient_key: "k13", state: "missing", amount: null, unit: null }],
      ["bad qualifier", { nutrient_key: "k14", qualifier: "exact" }],
      ["uppercase key", { nutrient_key: "Protein2" }],
      ["space in key", { nutrient_key: "a b" }],
      ["empty key", { nutrient_key: "" }],
      ["key too long", { nutrient_key: "a".repeat(81) }],
      ["negative original on present", { nutrient_key: "k15", original_value: -1 }],
      ["record_fetched_at NULL", { nutrient_key: "k17", record_fetched_at: null }],
      ["present amount text", { nutrient_key: "k18", amount: "abc" }],
      ["zero amount text", { nutrient_key: "k19", state: "zero", amount: "abc" }],
      ["present amount 1e308", { nutrient_key: "k20", amount: 1e308 }],
      ["original_value text", { nutrient_key: "k21", original_value: "abc" }],
      ["original_value 1e308", { nutrient_key: "k22", original_value: 1e308 }],
      ["unmapped key with empty suffix", { nutrient_key: "unmapped:", state: "unmapped", amount: null, unit: null }],
      ["note too long", { nutrient_key: "k16", note: "x".repeat(201) }],
    ];
    for (const [name, o] of rejects) it(`rejects ${name}`, () => expect(() => ins(db, o)).toThrow());

    it("rejects an unknown nutrition_id at commit (deferred FK), accepts when the parent exists by then", () => {
      db.exec("BEGIN");
      ins(db, { nutrition_id: "usda_fdc:99" }); // insert itself is allowed (deferred)
      expect(() => db.exec("COMMIT")).toThrow(/FOREIGN KEY/);
      db.exec("ROLLBACK");
      db.exec("BEGIN");
      ins(db, { nutrition_id: "usda_fdc:98" });
      rec(db, "usda_fdc:98");
      db.exec("COMMIT");
      expect(db.prepare("SELECT COUNT(*) AS n FROM nutrition_nutrients WHERE nutrition_id='usda_fdc:98'").get()).toEqual({ n: 1 });
    });

    it("serves by-id and by-nutrient reads from indexes (no full scans)", () => {
      const plan = (sql: string): string => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String(r["detail"])).join(" | ");
      const byId = plan("SELECT * FROM nutrition_nutrients WHERE nutrition_id = 'usda_fdc:1'");
      expect(byId).toMatch(/SEARCH .*PRIMARY KEY \(nutrition_id=\?\)/);
      expect(byId).not.toMatch(/SCAN/);
      const byKey = plan("SELECT nutrition_id FROM nutrition_nutrients WHERE nutrient_key = 'protein' AND state = 'present'");
      expect(byKey).toMatch(/SEARCH .*idx_nutrition_nutrients_key \(nutrient_key=\? AND state=\?\)/);
      expect(byKey).not.toMatch(/SCAN/);
      const join = plan(`SELECT r.protein_g, n.nutrient_key FROM nutrition_records r LEFT JOIN nutrition_nutrients n ON n.nutrition_id = r.nutrition_id WHERE r.nutrition_id = 'usda_fdc:1' ORDER BY n.nutrient_key`);
      expect(join).not.toMatch(/SCAN/);
    });
  });
});
