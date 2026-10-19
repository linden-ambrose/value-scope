// M29 read side of label_evidence (migration 0004). Read-only, named operations, bound parameters only.
//   readLabelInputs: ONE statement per search (search_products JOIN label_evidence LEFT JOIN the product's own label record).
//   readLabelUsableIds: ONE statement per search (ids of label_usable products), used by the E2 gate and its ETag token.
//   readLabelSourceKeys (M31, migration 0005): stored source_key + state per product id, one statement per <= MAX_IN_CHUNK ids.
// A product without a row is absent from the result: its eligibility is missing and every gate fails closed.
import type { NutritionFacts, ProductId } from "@valuescope/contracts";
import { LABEL_STATES } from "../domain/label-eligibility";
import type { LabelState } from "../domain/label-eligibility";
import { chunk, DbError } from "./core";
import type { Db } from "./core";
import { decodeFacts, RECORD_COLUMNS } from "./nutrition";
import type { Raw } from "./nutrition";

export interface LabelInput {
  /** Untrusted eligibility candidate for labelGate ({ state, reasons }); null when the stored row is unreadable. */
  readonly eligibility: { readonly state: unknown; readonly reasons: unknown } | null;
  /** The product's own label record (source label_extraction), or null when absent. */
  readonly facts: NutritionFacts | null;
}

function wrap(e: unknown, what: string): never {
  if (e instanceof DbError) throw e;
  throw new DbError("unavailable", `${what}: ${e instanceof Error ? e.message : String(e)}`);
}

export async function readLabelInputs(db: Db, searchId: string): Promise<Map<ProductId, LabelInput>> {
  if (typeof searchId !== "string" || searchId === "") throw new DbError("invalid_input", "searchId is empty");
  let rows: Raw[];
  try {
    rows = (await db.prepare(`SELECT le.product_id AS le_product_id, le.state AS le_state, le.reasons_json AS le_reasons_json,
  le.nutrition_id AS le_nutrition_id, ${RECORD_COLUMNS}
FROM search_products sp
JOIN label_evidence le ON le.product_id = sp.product_id
LEFT JOIN nutrition_records nr ON nr.nutrition_id = le.nutrition_id AND nr.source = 'label_extraction'
WHERE sp.search_id = ?1`).bind(searchId).all<Raw>()).results;
  } catch (e) {
    return wrap(e, "readLabelInputs");
  }
  const out = new Map<ProductId, LabelInput>();
  for (const r of rows) {
    const pid = r["le_product_id"] as ProductId;
    let reasons: unknown = null;
    try {
      reasons = JSON.parse(String(r["le_reasons_json"]));
    } catch {
      reasons = null;
    }
    const facts = decodeFacts(r);
    out.set(pid, {
      eligibility: reasons === null ? null : { state: r["le_state"], reasons },
      facts: facts !== null && facts.source === "label_extraction" && facts.nutritionId === r["le_nutrition_id"] ? facts : null,
    });
  }
  return out;
}

export async function readLabelUsableIds(db: Db, searchId: string): Promise<string[]> {
  if (typeof searchId !== "string" || searchId === "") throw new DbError("invalid_input", "searchId is empty");
  try {
    const r = await db.prepare(`SELECT le.product_id AS product_id FROM search_products sp
JOIN label_evidence le ON le.product_id = sp.product_id
WHERE sp.search_id = ?1 AND le.state = 'label_usable' AND le.nutrition_id IS NOT NULL
ORDER BY le.product_id`).bind(searchId).all<{ product_id: string }>();
    return r.results.map((x) => x.product_id);
  } catch (e) {
    return wrap(e, "readLabelUsableIds");
  }
}

export interface LabelSourceKey {
  /** Stored label_evidence.source_key (64 lowercase hex), or null (v1 bundle / pre-0005 row). */
  readonly sourceKey: string | null;
  readonly state: LabelState;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * M31 D1 reuse check: the stored source key and state of each listed product that HAS a label_evidence row (absent ids are
 * absent from the map). Read-only; ids are de-duplicated and read in bounded chunks. Throws DbError: invalid_input for a
 * non-array / non-string / empty id, corrupt_state for a stored row outside the schema, unavailable for a D1 failure.
 */
export async function readLabelSourceKeys(db: Db, productIds: readonly string[]): Promise<Map<string, LabelSourceKey>> {
  if (!Array.isArray(productIds) || productIds.some((id) => typeof id !== "string" || id === "")) {
    throw new DbError("invalid_input", "productIds must be non-empty strings");
  }
  const ids = [...new Set(productIds)];
  const out = new Map<string, LabelSourceKey>();
  for (const part of chunk(ids)) {
    let rows: { product_id: string; source_key: unknown; state: unknown }[];
    try {
      rows = (await db.prepare(`SELECT product_id, source_key, state FROM label_evidence WHERE product_id IN (${part.map((_, i) => `?${i + 1}`).join(", ")})`)
        .bind(...part).all<{ product_id: string; source_key: unknown; state: unknown }>()).results;
    } catch (e) {
      return wrap(e, "readLabelSourceKeys");
    }
    for (const r of rows) {
      const k = r.source_key;
      if ((k !== null && (typeof k !== "string" || !HEX64.test(k))) || typeof r.state !== "string" || !(LABEL_STATES as readonly string[]).includes(r.state)) {
        throw new DbError("corrupt_state", "readLabelSourceKeys: stored label_evidence row outside the schema");
      }
      out.set(r.product_id, { sourceKey: k as string | null, state: r.state as LabelState });
    }
  }
  return out;
}
