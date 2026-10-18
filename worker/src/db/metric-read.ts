// M15 read model for the metric engine: one search's ranking inputs plus the per-nutrient rows of its matched records.
// M29: also the search's label evidence (label_evidence + the product's own label record) and the label records' rows.
// Read-only (no writes). Statements: 1 search lookup + 1 input query (MATERIALISE_INPUT_SQL, PK/index served) + 1 label
// evidence query (readLabelInputs) + ceil(n / 50) bulk row reads over the matched AND label record ids together; capped at
// MAX_METRIC_PRODUCTS products (position order), so n <= 200 ids and the total is <= 7 statements.
import type { EpochMs, NutritionId, ProductId } from "@valuescope/contracts";
import type { RankingInputItem } from "../domain/ranking";
import { DbError } from "./core";
import type { Db } from "./core";
import { readLabelInputs } from "./label-evidence";
import type { LabelInput } from "./label-evidence";
import { readNutrientRowsMany } from "./nutrient-rows";
import type { ReadNutrientRows } from "./nutrient-rows";
import { decodeItem, MATERIALISE_INPUT_SQL } from "./nutrition";
import type { Raw } from "./nutrition";

/** Products read per search (listing order). 100 products => 2 row reads => 4 statements total. */
export const MAX_METRIC_PRODUCTS = 100;
const READABLE = ["enriching", "partial", "complete"];

export interface MetricInputs {
  readonly searchVersion: number;
  readonly asOf: EpochMs;
  readonly items: readonly RankingInputItem[];
  /** True when the search had more than MAX_METRIC_PRODUCTS products (items holds the first MAX_METRIC_PRODUCTS). */
  readonly truncated: boolean;
  /** Rows (table + legacy synthesised, stale-aware) per matched nutrition record; unmatched products have no entry. */
  readonly rows: ReadonlyMap<NutritionId, ReadNutrientRows>;
  /** M29: label evidence of the considered products (absent => no evidence => not eligible); rows of label records are in `rows`. */
  readonly labels: ReadonlyMap<ProductId, LabelInput>;
}

function wrap(e: unknown, what: string): never {
  if (e instanceof DbError) throw e;
  throw new DbError("unavailable", `${what}: ${e instanceof Error ? e.message : String(e)}`);
}

/** Null when the search does not exist or is queued/fetching/failed (nothing materialisable to read). */
export async function readMetricInputs(db: Db, searchId: string): Promise<MetricInputs | null> {
  if (typeof searchId !== "string" || searchId === "") throw new DbError("invalid_input", "searchId is empty");
  let search: { status: string; version: number; as_of: number | null } | null;
  let raw: Raw[];
  try {
    search = await db.prepare(`SELECT status, version, as_of FROM searches WHERE search_id = ?1`).bind(searchId)
      .first<{ status: string; version: number; as_of: number | null }>();
    if (search === null || !READABLE.includes(search.status)) return null;
    if (search.as_of === null) throw new DbError("corrupt_state", `search ${searchId} is ${search.status} without as_of`);
    raw = (await db.prepare(`${MATERIALISE_INPUT_SQL}
 LIMIT ?2`).bind(searchId, MAX_METRIC_PRODUCTS + 1).all<Raw>()).results;
  } catch (e) {
    return wrap(e, "readMetricInputs");
  }
  const truncated = raw.length > MAX_METRIC_PRODUCTS;
  const items = raw.slice(0, MAX_METRIC_PRODUCTS).map(decodeItem);
  const considered = new Set<string>(items.map((i) => i.product.identity.productId));
  const allLabels = await readLabelInputs(db, searchId);
  const labels = new Map<ProductId, LabelInput>([...allLabels].filter(([pid]) => considered.has(pid)));
  const labelIds = [...labels.values()].flatMap((l) => (l.facts === null ? [] : [l.facts.nutritionId]));
  const ids = [...new Set([...items.flatMap((i) => (i.match === null ? [] : [i.match.nutritionId])), ...labelIds])];
  const rows = ids.length === 0 ? new Map<NutritionId, ReadNutrientRows>() : await readNutrientRowsMany(db, ids);
  return { searchVersion: search.version, asOf: search.as_of as EpochMs, items, truncated, rows, labels };
}
