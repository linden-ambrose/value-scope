// M14 per-nutrient persistence (migration 0003, table nutrition_nutrients). Named operations, bound parameters only.
//   writeNutrientRows: replaces the FULL row set of one nutrition_id atomically (DELETE + bounded multi-row INSERTs in ONE
//     db.batch: independent statements, rule B1 respected). Same input twice => identical table state (idempotent).
//     Every row is validated against the DB invariants BEFORE any statement is sent (the CHECKs are the second line).
//     nutrientRowStatements exposes the same validated DELETE+INSERTs for a writer that batches them with the record upsert.
//   readNutrientRows: ONE statement. Table rows win per nutrient_key; legacy-seven keys with no (fresh) table row are
//     synthesised from the nutrition_records columns (NULL => no row, 0 => 'zero'). Table rows whose record_fetched_at
//     differs from the parent's fetched_at are stale (the record was refreshed in place) and ignored.
import { NUTRIENT_REGISTRY } from "../domain/measures";
import type { NutrientId } from "../domain/measures";
import type { CanonicalUnit, NutrientKey, NutrientRow, NutrientRowState } from "../internal/nutrient-rows";
import { DbError } from "./core";
import type { Db } from "./core";

/** Max rows per nutrition_id per write. */
export const MAX_NUTRIENT_ROWS = 64;
/** 10 bound columns per row + 1 parent id; 8 rows = 81 parameters, under D1's 100 per statement. */
const ROWS_PER_INSERT = 8;
export const NUTRIENT_ROW_STATES: readonly NutrientRowState[] = ["present", "zero", "trace", "unavailable", "invalid", "unmapped"];
export const NUTRIENT_ROW_UNITS: readonly CanonicalUnit[] = ["g", "mg", "ug", "kcal"];
const KEY_PATTERN = /^[a-z0-9_:.-]{1,80}$/;

const bad = (msg: string): never => {
  throw new DbError("invalid_input", `nutrient rows: ${msg}`);
};
const boundedText = (v: string | null, max: number, what: string): void => {
  if (v !== null && (typeof v !== "string" || v.length < 1 || v.length > max)) bad(`${what} must be 1..${max} chars or null`);
};

/** Throws DbError('invalid_input') unless the row satisfies every table invariant. */
export function validateNutrientRow(r: NutrientRow): void {
  if (typeof r.nutritionId !== "string" || r.nutritionId === "") bad("nutritionId is empty");
  const k: string = r.nutrientKey;
  if (!KEY_PATTERN.test(k)) bad(`nutrientKey "${k}" must match [a-z0-9_:.-]{1,80}`);
  const isUnmappedKey = k.startsWith("unmapped:");
  if (isUnmappedKey && k.length <= "unmapped:".length) bad(`unmapped key "${k}" needs a non-empty suffix`);
  if (!NUTRIENT_ROW_STATES.includes(r.state)) bad(`unknown state "${String(r.state)}"`);
  if ((r.state === "unmapped") !== isUnmappedKey) bad(`state 'unmapped' and an 'unmapped:' key must go together (${k})`);
  if (!isUnmappedKey && !Object.prototype.hasOwnProperty.call(NUTRIENT_REGISTRY, k)) bad(`unknown registry id "${k}"`);
  if (r.state === "present" || r.state === "zero") {
    if (r.amount === null || typeof r.amount !== "number" || !Number.isFinite(r.amount) || Math.abs(r.amount) >= 1e300) bad(`${k}: finite amount required for ${r.state}`);
    if (r.state === "present" && !(r.amount as number > 0)) bad(`${k}: present requires amount > 0`);
    if (r.state === "zero" && r.amount !== 0) bad(`${k}: zero requires amount = 0`);
    if (r.unit === null || !NUTRIENT_ROW_UNITS.includes(r.unit)) bad(`${k}: unit required for ${r.state}`);
    const reg = NUTRIENT_REGISTRY[k as NutrientId];
    if (reg.canonicalUnit !== r.unit) bad(`${k}: unit ${String(r.unit)} is not the canonical unit ${reg.canonicalUnit}`);
  } else if (r.amount !== null || r.unit !== null) {
    bad(`${k}: amount and unit must be null for state ${r.state}`);
  }
  if (r.originalValue !== null) {
    if (typeof r.originalValue !== "number" || !Number.isFinite(r.originalValue) || Math.abs(r.originalValue) >= 1e300) bad(`${k}: originalValue must be finite`);
    if (r.originalValue < 0 && r.state !== "invalid") bad(`${k}: negative originalValue only allowed for state invalid`);
  }
  if (r.qualifier !== null && r.qualifier !== "approximate") bad(`${k}: unknown qualifier`);
  boundedText(r.sourceNutrientId, 80, "sourceNutrientId");
  boundedText(r.originalName, 200, "originalName");
  boundedText(r.originalUnit, 40, "originalUnit");
  boundedText(r.note, 200, "note");
}

const COLS = "nutrition_id, nutrient_key, state, amount, unit, source_nutrient_id, original_name, original_value, original_unit, qualifier, note, record_fetched_at";
const ROW_PLACEHOLDERS = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

function wrap(e: unknown, what: string): never {
  if (e instanceof DbError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/constraint|FOREIGN KEY|UNIQUE|CHECK/i.test(msg)) throw new DbError("constraint", `${what}: ${msg}`);
  throw new DbError("unavailable", `${what}: ${msg}`);
}

/**
 * Validated statements that replace the whole nutrient set of `nutritionId`: 1 DELETE + ceil(n/8) INSERTs, in order, so a
 * writer can place them in the SAME db.batch as the nutrition_records upsert (put them AFTER the upsert so the parent
 * exists and record_fetched_at copies the refreshed fetched_at). Each INSERT is `INSERT ... SELECT ... FROM
 * nutrition_records WHERE nutrition_id = ?`: record_fetched_at is copied from the parent in the same statement and a
 * missing parent inserts nothing. 10 columns x 8 rows + 1 = 81 bound parameters.
 * An empty `rows` means "no extra rows": it only clears table rows and readers fall back to the legacy columns.
 */
export function nutrientRowStatements(db: Db, nutritionId: string, rows: readonly NutrientRow[]): D1PreparedStatement[] {
  if (typeof nutritionId !== "string" || nutritionId === "") bad("nutritionId is empty");
  if (rows.length > MAX_NUTRIENT_ROWS) bad(`at most ${MAX_NUTRIENT_ROWS} rows per nutrition_id (got ${rows.length})`);
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.nutritionId !== nutritionId) bad(`row nutritionId "${r.nutritionId}" differs from "${nutritionId}"`);
    validateNutrientRow(r);
    if (seen.has(r.nutrientKey)) bad(`duplicate nutrientKey "${r.nutrientKey}"`);
    seen.add(r.nutrientKey);
  }
  const stmts: D1PreparedStatement[] = [db.prepare("DELETE FROM nutrition_nutrients WHERE nutrition_id = ?1").bind(nutritionId)];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const part = rows.slice(i, i + ROWS_PER_INSERT);
    const sql = `INSERT INTO nutrition_nutrients (${COLS}) SELECT r.nutrition_id, v.column1, v.column2, v.column3, v.column4, ` +
      `v.column5, v.column6, v.column7, v.column8, v.column9, v.column10, r.fetched_at ` +
      `FROM (VALUES ${part.map(() => ROW_PLACEHOLDERS).join(", ")}) AS v ` +
      `JOIN nutrition_records r ON r.nutrition_id = ?`;
    stmts.push(db.prepare(sql).bind(...part.flatMap((r) => [
      r.nutrientKey, r.state, r.amount, r.unit, r.sourceNutrientId, r.originalName, r.originalValue,
      r.originalUnit, r.qualifier, r.note,
    ]), nutritionId));
  }
  return stmts;
}

/**
 * Replace the whole nutrient set of `nutritionId` in one db.batch (nutrientRowStatements). A missing parent record
 * inserts nothing; that is detected from the INSERT change counts and surfaces as a permanent DbError('constraint').
 */
export async function writeNutrientRows(db: Db, nutritionId: string, rows: readonly NutrientRow[]): Promise<{ written: number }> {
  const stmts = nutrientRowStatements(db, nutritionId, rows);
  let results: D1Result[];
  try {
    results = await db.batch(stmts);
  } catch (e) {
    return wrap(e, "writeNutrientRows");
  }
  if (rows.length > 0) {
    const inserted = results.slice(1).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
    if (inserted !== rows.length) {
      throw new DbError("constraint", `writeNutrientRows: nutrition_records parent "${nutritionId}" not found (0 rows inserted)`);
    }
  }
  return { written: rows.length };
}

export interface ReadNutrientRows {
  /** 'table' only table rows, 'merged' table + legacy-synthesised rows, 'legacy_columns' only legacy-synthesised rows. */
  readonly source: "table" | "merged" | "legacy_columns";
  readonly rows: readonly NutrientRow[];
  /** True when table rows exist for the id but predate the parent's latest fetched_at (ignored). */
  readonly stale: boolean;
}

const LEGACY: readonly { col: string; key: NutrientId; unit: CanonicalUnit }[] = [
  { col: "protein_g", key: "protein", unit: "g" },
  { col: "calories_kcal", key: "energy", unit: "kcal" },
  { col: "fat_g", key: "fat", unit: "g" },
  { col: "carbs_g", key: "carbohydrate", unit: "g" },
  { col: "fiber_g", key: "fiber", unit: "g" },
  { col: "sugar_g", key: "sugar", unit: "g" },
  { col: "sodium_mg", key: "sodium", unit: "mg" },
];

interface JoinedRow {
  protein_g: number | null; calories_kcal: number | null; fat_g: number | null; carbs_g: number | null;
  fiber_g: number | null; sugar_g: number | null; sodium_mg: number | null; rec_fetched_at: number;
  n_key: string | null; n_state: NutrientRowState | null; n_amount: number | null; n_unit: CanonicalUnit | null;
  n_source_id: string | null; n_name: string | null; n_value: number | null; n_orig_unit: string | null;
  n_qualifier: "approximate" | null; n_note: string | null; n_rec_at: number | null;
}

/**
 * One statement (PK-served on both tables). Unknown nutritionId => { source: 'legacy_columns', rows: [], stale: false }.
 * Table rows are ordered by nutrient_key, followed by legacy-synthesised rows in legacy column order.
 */
export async function readNutrientRows(db: Db, nutritionId: string): Promise<ReadNutrientRows> {
  if (typeof nutritionId !== "string" || nutritionId === "") bad("nutritionId is empty");
  let res: D1Result<JoinedRow>;
  try {
    res = await db.prepare(
      `SELECT r.protein_g, r.calories_kcal, r.fat_g, r.carbs_g, r.fiber_g, r.sugar_g, r.sodium_mg, r.fetched_at AS rec_fetched_at,
              n.nutrient_key AS n_key, n.state AS n_state, n.amount AS n_amount, n.unit AS n_unit,
              n.source_nutrient_id AS n_source_id, n.original_name AS n_name, n.original_value AS n_value,
              n.original_unit AS n_orig_unit, n.qualifier AS n_qualifier, n.note AS n_note,
              n.record_fetched_at AS n_rec_at
         FROM nutrition_records r
         LEFT JOIN nutrition_nutrients n ON n.nutrition_id = r.nutrition_id
        WHERE r.nutrition_id = ?1
        ORDER BY n.nutrient_key`,
    ).bind(nutritionId).all<JoinedRow>();
  } catch (e) {
    return wrap(e, "readNutrientRows");
  }
  const list = res.results;
  const first = list[0];
  if (first === undefined) return { source: "legacy_columns", rows: [], stale: false };
  const hasTable = first.n_key !== null;
  const stale = hasTable && list.some((x) => x.n_rec_at !== x.rec_fetched_at);
  const tableRows: NutrientRow[] = hasTable && !stale
    ? list.map((x): NutrientRow => ({
        nutritionId, nutrientKey: x.n_key as NutrientKey, state: x.n_state as NutrientRowState, amount: x.n_amount, unit: x.n_unit,
        sourceNutrientId: x.n_source_id, originalName: x.n_name, originalValue: x.n_value, originalUnit: x.n_orig_unit,
        qualifier: x.n_qualifier, note: x.n_note,
      }))
    : [];
  const have = new Set<string>(tableRows.map((r) => r.nutrientKey));
  const legacyRows: NutrientRow[] = [];
  for (const l of LEGACY) {
    const v = first[l.col as keyof JoinedRow] as number | null;
    if (v === null || have.has(l.key)) continue;
    legacyRows.push({
      nutritionId, nutrientKey: l.key, state: v === 0 ? "zero" : "present", amount: v, unit: l.unit, sourceNutrientId: null,
      originalName: null, originalValue: null, originalUnit: null, qualifier: null, note: null,
    });
  }
  const source = tableRows.length === 0 ? "legacy_columns" : legacyRows.length === 0 ? "table" : "merged";
  return { source, rows: [...tableRows, ...legacyRows], stale };
}
