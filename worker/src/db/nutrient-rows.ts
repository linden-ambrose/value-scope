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
import type { NutrientObservation, NutritionId } from "@valuescope/contracts";
import { chunk, DbError } from "./core";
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
 * HARD bound on the UTF-8 bytes of the single JSON parameter of the batched INSERT (D1 statement limit is 100 KB).
 * The batched form is therefore ALWAYS at most 2 statements (1 DELETE + 1 INSERT), whatever the text lengths.
 * Over budget, in this order and without ever touching nutrientKey/state/amount/unit/originalValue/qualifier:
 *   1. note is dropped (null) on all rows, 2. originalName, 3. originalUnit, 4. sourceNutrientId is clipped to 40 chars;
 *   5. still over: whole rows are dropped, unmapped rows first, then the highest nutrientKey (then nutritionId), until it fits.
 * Only step 5 loses a row; it is reported as `truncatedRows` (never in practice: 160 typical rows are ~25 KB, and
 * 160 rows of maximum-length text still fit after step 4).
 */
export const BATCH_JSON_MAX_BYTES = 60_000;

export interface NutrientRowsBatchPlan {
  readonly statements: D1PreparedStatement[];
  /** Rows actually sent to the INSERT (sum of insert meta.changes when every parent exists). */
  readonly plannedRows: number;
  /** Rows dropped by the byte budget (step 5); 0 in every realistic case. */
  readonly truncatedRows: number;
  /** Rows kept per nutritionId (0 => DELETE-only group). */
  readonly keptByNutritionId: ReadonlyMap<string, number>;
}

/** Exact UTF-8 byte length of a JS string (lone surrogates count as 3, like their U+FFFD replacement). */
function utf8Bytes(s: string): number {
  let b = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { b += 4; i++; }
    else b += 3;
  }
  return b;
}

/** First `max` code points of `s` (never splits a surrogate pair). */
function clipCodePoints(s: string, max: number): string {
  return Array.from(s).slice(0, max).join("");
}

const rowJson = (r: NutrientRow): string => JSON.stringify({
  id: r.nutritionId, k: r.nutrientKey, s: r.state, a: r.amount, u: r.unit, sid: r.sourceNutrientId,
  n: r.originalName, v: r.originalValue, ou: r.originalUnit, q: r.qualifier, t: r.note,
});
const arrayBytes = (rows: readonly NutrientRow[]): number => rows.reduce((n, r) => n + utf8Bytes(rowJson(r)), 0) + Math.max(0, rows.length - 1) + 2;

/**
 * Constant-cost form for several records: ONE `DELETE ... WHERE nutrition_id IN (...)` plus (when any row remains) ONE
 * `INSERT ... SELECT ... FROM json_each(?1) JOIN nutrition_records` whose single bound parameter is a JSON array of all
 * rows (n <= 50 records, 160 rows in the lookup writer). Exactly <= 2 statements, bounded by BATCH_JSON_MAX_BYTES (see there
 * for the shrink/drop order and `truncatedRows`). record_fetched_at is copied from the parent in the same statement; a
 * missing parent inserts nothing. Validation is identical to nutrientRowStatements.
 * Returns no statements when no group has been planned; groups with zero rows still DELETE (clear to legacy columns).
 */
export function planNutrientRowsBatch(
  db: Db, groups: readonly { readonly nutritionId: string; readonly rows: readonly NutrientRow[] }[],
): NutrientRowsBatchPlan {
  const kept = new Map<string, number>();
  if (groups.length === 0) return { statements: [], plannedRows: 0, truncatedRows: 0, keptByNutritionId: kept };
  if (groups.length > 50) bad(`at most 50 records per batched nutrient write (got ${groups.length})`);
  const ids = new Set<string>();
  let rows: NutrientRow[] = [];
  for (const g of groups) {
    if (typeof g.nutritionId !== "string" || g.nutritionId === "") bad("nutritionId is empty");
    if (ids.has(g.nutritionId)) bad(`duplicate nutritionId "${g.nutritionId}" in batch`);
    ids.add(g.nutritionId);
    if (g.rows.length > MAX_NUTRIENT_ROWS) bad(`at most ${MAX_NUTRIENT_ROWS} rows per nutrition_id (got ${g.rows.length})`);
    const seen = new Set<string>();
    for (const r of g.rows) {
      if (r.nutritionId !== g.nutritionId) bad(`row nutritionId "${r.nutritionId}" differs from "${g.nutritionId}"`);
      validateNutrientRow(r);
      if (seen.has(r.nutrientKey)) bad(`duplicate nutrientKey "${r.nutrientKey}"`);
      seen.add(r.nutrientKey);
      rows.push(r);
    }
  }
  const total = rows.length;
  if (arrayBytes(rows) > BATCH_JSON_MAX_BYTES) {
    const steps: ((r: NutrientRow) => NutrientRow)[] = [
      (r) => (r.note === null ? r : { ...r, note: null }),
      (r) => (r.originalName === null ? r : { ...r, originalName: null }),
      (r) => (r.originalUnit === null ? r : { ...r, originalUnit: null }),
      (r) => (r.sourceNutrientId === null ? r : { ...r, sourceNutrientId: clipCodePoints(r.sourceNutrientId, 40) }),
    ];
    for (const step of steps) {
      if (arrayBytes(rows) <= BATCH_JSON_MAX_BYTES) break;
      rows = rows.map(step);
    }
    if (arrayBytes(rows) > BATCH_JSON_MAX_BYTES) {
      const dropOrder = [...rows].sort((x, y) => {
        const ux = x.state === "unmapped" ? 1 : 0, uy = y.state === "unmapped" ? 1 : 0;
        if (ux !== uy) return uy - ux;
        if (x.nutrientKey !== y.nutrientKey) return x.nutrientKey < y.nutrientKey ? 1 : -1;
        return x.nutritionId < y.nutritionId ? 1 : x.nutritionId > y.nutritionId ? -1 : 0;
      });
      const drop = new Set<NutrientRow>();
      let bytes = arrayBytes(rows); // each dropped row removes its own bytes plus one comma
      for (const r of dropOrder) {
        if (bytes <= BATCH_JSON_MAX_BYTES) break;
        drop.add(r);
        bytes -= utf8Bytes(rowJson(r)) + 1;
      }
      rows = rows.filter((x) => !drop.has(x));
    }
  }
  const idList = [...ids];
  for (const id of idList) kept.set(id, 0);
  for (const r of rows) kept.set(r.nutritionId, (kept.get(r.nutritionId) ?? 0) + 1);
  const stmts: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM nutrition_nutrients WHERE nutrition_id IN (${idList.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...idList),
  ];
  if (rows.length > 0) {
    const sql = `INSERT INTO nutrition_nutrients (${COLS}) SELECT r.nutrition_id, json_extract(j.value,'$.k'), json_extract(j.value,'$.s'), ` +
      `json_extract(j.value,'$.a'), json_extract(j.value,'$.u'), json_extract(j.value,'$.sid'), json_extract(j.value,'$.n'), ` +
      `json_extract(j.value,'$.v'), json_extract(j.value,'$.ou'), json_extract(j.value,'$.q'), json_extract(j.value,'$.t'), r.fetched_at ` +
      `FROM json_each(?1) AS j JOIN nutrition_records r ON r.nutrition_id = json_extract(j.value,'$.id')`;
    stmts.push(db.prepare(sql).bind(`[${rows.map(rowJson).join(",")}]`));
  }
  return { statements: stmts, plannedRows: rows.length, truncatedRows: total - rows.length, keptByNutritionId: kept };
}

const JSON_INSERT_SQL = `INSERT INTO nutrition_nutrients (${COLS}) SELECT r.nutrition_id, json_extract(j.value,'$.k'), json_extract(j.value,'$.s'), ` +
  `json_extract(j.value,'$.a'), json_extract(j.value,'$.u'), json_extract(j.value,'$.sid'), json_extract(j.value,'$.n'), ` +
  `json_extract(j.value,'$.v'), json_extract(j.value,'$.ou'), json_extract(j.value,'$.q'), json_extract(j.value,'$.t'), r.fetched_at ` +
  `FROM json_each(?1) AS j JOIN nutrition_records r ON r.nutrition_id = json_extract(j.value,'$.id')`;

/**
 * M29 lossless form for a bulk writer that must keep every provenance field (label ingest): validation identical to
 * planNutrientRowsBatch, but NOTHING is shrunk or dropped. ceil(ids / 90) DELETEs, then INSERTs whose JSON parameter is
 * split at BATCH_JSON_MAX_BYTES (row boundaries; a single row is far below the budget: <= ~1 KB). Same parent-join and
 * record_fetched_at semantics. Place the statements AFTER the parents' upserts in the same db.batch.
 */
export function nutrientRowsLosslessStatements(
  db: Db, groups: readonly { readonly nutritionId: string; readonly rows: readonly NutrientRow[] }[],
): D1PreparedStatement[] {
  const ids: string[] = [];
  const seenIds = new Set<string>();
  const json: string[] = [];
  for (const g of groups) {
    if (typeof g.nutritionId !== "string" || g.nutritionId === "") bad("nutritionId is empty");
    if (seenIds.has(g.nutritionId)) bad(`duplicate nutritionId "${g.nutritionId}" in batch`);
    seenIds.add(g.nutritionId);
    ids.push(g.nutritionId);
    if (g.rows.length > MAX_NUTRIENT_ROWS) bad(`at most ${MAX_NUTRIENT_ROWS} rows per nutrition_id (got ${g.rows.length})`);
    const seen = new Set<string>();
    for (const r of g.rows) {
      if (r.nutritionId !== g.nutritionId) bad(`row nutritionId "${r.nutritionId}" differs from "${g.nutritionId}"`);
      validateNutrientRow(r);
      if (seen.has(r.nutrientKey)) bad(`duplicate nutrientKey "${r.nutrientKey}"`);
      seen.add(r.nutrientKey);
      json.push(rowJson(r));
    }
  }
  const stmts: D1PreparedStatement[] = [];
  for (const part of chunk(ids)) {
    stmts.push(db.prepare(`DELETE FROM nutrition_nutrients WHERE nutrition_id IN (${part.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...part));
  }
  let cur: string[] = [];
  let bytes = 2;
  for (const j of json) {
    const b = utf8Bytes(j) + 1;
    if (cur.length > 0 && bytes + b > BATCH_JSON_MAX_BYTES) {
      stmts.push(db.prepare(JSON_INSERT_SQL).bind(`[${cur.join(",")}]`));
      cur = [];
      bytes = 2;
    }
    cur.push(j);
    bytes += b;
  }
  if (cur.length > 0) stmts.push(db.prepare(JSON_INSERT_SQL).bind(`[${cur.join(",")}]`));
  return stmts;
}

/** Statements-only convenience wrapper of planNutrientRowsBatch (see there). */
export function nutrientRowsBatchStatements(
  db: Db, groups: readonly { readonly nutritionId: string; readonly rows: readonly NutrientRow[] }[],
): D1PreparedStatement[] {
  return planNutrientRowsBatch(db, groups).statements;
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
  rec_id: string;
  protein_g: number | null; calories_kcal: number | null; fat_g: number | null; carbs_g: number | null;
  fiber_g: number | null; sugar_g: number | null; sodium_mg: number | null; rec_fetched_at: number;
  n_key: string | null; n_state: NutrientRowState | null; n_amount: number | null; n_unit: CanonicalUnit | null;
  n_source_id: string | null; n_name: string | null; n_value: number | null; n_orig_unit: string | null;
  n_qualifier: "approximate" | null; n_note: string | null; n_rec_at: number | null;
}

const JOINED_SELECT = `SELECT r.nutrition_id AS rec_id, r.protein_g, r.calories_kcal, r.fat_g, r.carbs_g, r.fiber_g, r.sugar_g, r.sodium_mg,
              r.fetched_at AS rec_fetched_at,
              n.nutrient_key AS n_key, n.state AS n_state, n.amount AS n_amount, n.unit AS n_unit,
              n.source_nutrient_id AS n_source_id, n.original_name AS n_name, n.original_value AS n_value,
              n.original_unit AS n_orig_unit, n.qualifier AS n_qualifier, n.note AS n_note,
              n.record_fetched_at AS n_rec_at
         FROM nutrition_records r
         LEFT JOIN nutrition_nutrients n ON n.nutrition_id = r.nutrition_id`;

/** Merge/stale semantics for ONE nutrition_id from its joined rows (shared by the single and the bulk reader). */
function assemble(nutritionId: string, list: readonly JoinedRow[]): ReadNutrientRows {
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

/**
 * One statement (PK-served on both tables). Unknown nutritionId => { source: 'legacy_columns', rows: [], stale: false }.
 * Table rows are ordered by nutrient_key, followed by legacy-synthesised rows in legacy column order.
 */
export async function readNutrientRows(db: Db, nutritionId: string): Promise<ReadNutrientRows> {
  if (typeof nutritionId !== "string" || nutritionId === "") bad("nutritionId is empty");
  let res: D1Result<JoinedRow>;
  try {
    res = await db.prepare(`${JOINED_SELECT}\n        WHERE r.nutrition_id = ?1\n        ORDER BY n.nutrient_key`)
      .bind(nutritionId).all<JoinedRow>();
  } catch (e) {
    return wrap(e, "readNutrientRows");
  }
  return assemble(nutritionId, res.results);
}

/** Max ids per IN statement of readNutrientRowsMany. */
export const NUTRIENT_READ_CHUNK = 50;

/**
 * Bulk form of readNutrientRows: ceil(n / 50) statements, parameterised IN lists, identical merge/stale semantics
 * (same assemble). Every distinct requested id is present in the map; unknown ids map to the empty legacy_columns result.
 */
export async function readNutrientRowsMany(db: Db, nutritionIds: readonly string[]): Promise<Map<NutritionId, ReadNutrientRows>> {
  for (const id of nutritionIds) if (typeof id !== "string" || id === "") bad("nutritionId is empty");
  const ids = [...new Set(nutritionIds)];
  const out = new Map<NutritionId, ReadNutrientRows>();
  for (const part of chunk(ids, NUTRIENT_READ_CHUNK)) {
    let res: D1Result<JoinedRow>;
    try {
      res = await db.prepare(
        `${JOINED_SELECT}\n        WHERE r.nutrition_id IN (${part.map((_, i) => `?${i + 1}`).join(", ")})\n        ORDER BY r.nutrition_id, n.nutrient_key`,
      ).bind(...part).all<JoinedRow>();
    } catch (e) {
      return wrap(e, "readNutrientRowsMany");
    }
    const groups = new Map<string, JoinedRow[]>();
    for (const x of res.results) {
      const g = groups.get(x.rec_id);
      if (g === undefined) groups.set(x.rec_id, [x]);
      else g.push(x);
    }
    for (const id of part) out.set(id as NutritionId, assemble(id, groups.get(id) ?? []));
  }
  return out;
}

/** Max nutrient rows persisted per record by the lookup writer (the table allows MAX_NUTRIENT_ROWS). */
export const MAX_NUTRIENT_ROWS_PER_RECORD = 32;

/**
 * Maps a record's NutrientObservations to validated NutrientRows of `nutritionId` (the facts' id wins; an observation
 * that carries a different nutritionId is a programmer error). Every observation is validated and duplicate keys are
 * rejected BEFORE the cap. Cap: registry-mapped rows first, then unmapped ones, each group in input order; the rest is
 * dropped deterministically. Throws DbError('invalid_input'); never touches the database.
 */
export function observationsToNutrientRows(nutritionId: string, observations: readonly NutrientObservation[]): NutrientRow[] {
  const seen = new Set<string>();
  const rows: NutrientRow[] = [];
  for (const o of observations) {
    const claimed = (o as { nutritionId?: unknown }).nutritionId;
    if (claimed !== undefined && claimed !== nutritionId) bad(`observation nutritionId "${String(claimed)}" differs from "${nutritionId}"`);
    const r: NutrientRow = {
      nutritionId, nutrientKey: o.nutrientKey as NutrientKey, state: o.state, amount: o.amount, unit: o.unit,
      sourceNutrientId: o.sourceNutrientId, originalName: o.originalName, originalValue: o.originalValue,
      originalUnit: o.originalUnit, qualifier: o.qualifier, note: o.note,
    };
    validateNutrientRow(r);
    if (seen.has(r.nutrientKey)) bad(`duplicate nutrientKey "${r.nutrientKey}"`);
    seen.add(r.nutrientKey);
    rows.push(r);
  }
  const mapped = rows.filter((r) => !r.nutrientKey.startsWith("unmapped:"));
  const unmapped = rows.filter((r) => r.nutrientKey.startsWith("unmapped:"));
  return [...mapped, ...unmapped].slice(0, MAX_NUTRIENT_ROWS_PER_RECORD);
}
