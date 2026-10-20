// M33 read-only label reads for the public routes (named operations, bound parameters only; no writes).
//   readProductLabel: label_evidence row of ONE product + its own label record (1 statement) + that record's nutrient rows (1 statement
//     when a label record exists). Null when the product has no label_evidence row.
//   readSearchNutrientInputs: search status/total (1 statement) + the search's label inputs (readLabelInputs, 1 statement) + the label
//     records' nutrient rows (plus 1 ordering statement shared with the metrics route) for at most MAX_METRIC_PRODUCTS products (ceil(n / 50) <= 2 statements). No per-product queries.
import type { NutritionFacts, NutritionId, ProductId } from "@valuescope/contracts";
import { DbError } from "./core";
import type { Db } from "./core";
import { readLabelInputs } from "./label-evidence";
import type { LabelInput } from "./label-evidence";
import { MAX_METRIC_PRODUCTS } from "./metric-read";
import { readNutrientRows, readNutrientRowsMany } from "./nutrient-rows";
import type { ReadNutrientRows } from "./nutrient-rows";
import { decodeFacts, MATERIALISE_INPUT_SQL, RECORD_COLUMNS } from "./nutrition";
import type { Raw } from "./nutrition";

function wrap(e: unknown, what: string): never {
  if (e instanceof DbError) throw e;
  throw new DbError("unavailable", `${what}: ${e instanceof Error ? e.message : String(e)}`);
}

export interface ProductLabelRead {
  /** Untrusted stored values (validated by the caller's gate). */
  readonly state: unknown;
  readonly reasons: unknown; // parsed JSON, or null when unreadable
  readonly warnings: unknown; // parsed JSON, or null when unreadable
  /** The product's own label record (source label_extraction, id matching the row), or null. */
  readonly facts: NutritionFacts | null;
  readonly rows: ReadNutrientRows | null;
}

const parse = (s: unknown): unknown => {
  try {
    return JSON.parse(String(s));
  } catch {
    return null;
  }
};

export async function readProductLabel(db: Db, productId: string): Promise<ProductLabelRead | null> {
  if (typeof productId !== "string" || productId === "") throw new DbError("invalid_input", "productId is empty");
  let r: Raw | null;
  try {
    r = await db.prepare(`SELECT le.state AS le_state, le.reasons_json AS le_reasons_json, le.warnings_json AS le_warnings_json,
  le.nutrition_id AS le_nutrition_id, ${RECORD_COLUMNS}
FROM label_evidence le
LEFT JOIN nutrition_records nr ON nr.nutrition_id = le.nutrition_id AND nr.source = 'label_extraction'
WHERE le.product_id = ?1`).bind(productId).first<Raw>();
  } catch (e) {
    return wrap(e, "readProductLabel");
  }
  if (r === null) return null;
  const f = decodeFacts(r);
  const facts = f !== null && f.source === "label_extraction" && f.nutritionId === r["le_nutrition_id"] ? f : null;
  let rows: ReadNutrientRows | null = null;
  if (facts !== null) {
    try {
      rows = await readNutrientRows(db, facts.nutritionId);
    } catch {
      rows = null; // degrade: the label view still shows state/eligibility; nutrients stay empty (never fabricated)
    }
  }
  return { state: r["le_state"], reasons: parse(r["le_reasons_json"]), warnings: parse(r["le_warnings_json"]), facts, rows };
}

export interface SearchNutrientInputs {
  readonly searchVersion: number;
  readonly totalProducts: number;
  /** Products in the considered set (MATERIALISE_INPUT_SQL rows after the cap). */
  readonly consideredProducts: number;
  /** True when the search has more than MAX_METRIC_PRODUCTS products (labels holds only the metrics route's considered set). */
  readonly truncated: boolean;
  readonly labels: ReadonlyMap<ProductId, LabelInput>;
  readonly rows: ReadonlyMap<NutritionId, ReadNutrientRows>;
}

const READABLE = ["enriching", "partial", "complete"];

/** Null when the search is unknown or not readable (status is returned for the 404 / 503 decision). */
export async function readSearchNutrientInputs(
  db: Db, searchId: string,
): Promise<{ readonly status: string | null; readonly inputs: SearchNutrientInputs | null }> {
  if (typeof searchId !== "string" || searchId === "") throw new DbError("invalid_input", "searchId is empty");
  let s: { status: string; version: number; total: number } | null;
  try {
    s = await db.prepare(`SELECT s.status AS status, s.version AS version,
  (SELECT COUNT(*) FROM search_products sp WHERE sp.search_id = s.search_id) AS total
FROM searches s WHERE s.search_id = ?1`).bind(searchId).first<{ status: string; version: number; total: number }>();
  } catch (e) {
    return wrap(e, "readSearchNutrientInputs");
  }
  if (s === null) return { status: null, inputs: null };
  if (!READABLE.includes(s.status)) return { status: s.status, inputs: null };
  // Same population as the metrics route: MATERIALISE_INPUT_SQL order, same cap (cap + 1 rows detect truncation).
  let order: Raw[];
  try {
    order = (await db.prepare(`${MATERIALISE_INPUT_SQL}
 LIMIT ?2`).bind(searchId, MAX_METRIC_PRODUCTS + 1).all<Raw>()).results;
  } catch (e) {
    return wrap(e, "readSearchNutrientInputs");
  }
  const truncated = order.length > MAX_METRIC_PRODUCTS;
  const all = await readLabelInputs(db, searchId);
  const ids = order.slice(0, MAX_METRIC_PRODUCTS).map((r) => r["product_id"] as ProductId).filter((id) => all.has(id));
  const labels = new Map<ProductId, LabelInput>(ids.map((id) => [id, all.get(id) as LabelInput]));
  const nids = [...new Set([...labels.values()].flatMap((l) => (l.facts === null ? [] : [l.facts.nutritionId])))];
  const rows = nids.length === 0 ? new Map<NutritionId, ReadNutrientRows>() : await readNutrientRowsMany(db, nids);
  return { status: s.status, inputs: { searchVersion: s.version, totalProducts: s.total, consideredProducts: Math.min(order.length, MAX_METRIC_PRODUCTS), truncated, labels, rows } };
}
