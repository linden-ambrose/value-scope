// M29 shared fixtures: the SYNTHETIC label bundle (test/fixtures/m29-label-bundle.json, hand-built per the frozen
// valuescope.label_ingest.v1 contract, no private data), products, a USDA-matched product without a label and a legacy record.
import type { EpochMs } from "@valuescope/contracts";
import bundleJson from "../../fixtures/m29-label-bundle.json";
import { rawDb, resetDb, T0, DAY } from "./http-fixtures";

export const NOW = (T0 - DAY) as EpochMs;
export const clock = { now: () => NOW };
export const P = (n: number): string => `asin:US:B0M29A00${String(n).padStart(2, "0")}`;
export const USDA_ONLY = "asin:US:B0M29USDA1";
export const LEGACY = "asin:US:B0M29LEGC1";
export const BARE = "asin:US:B0M29BARE1";
export const LABEL_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(P);

/** A fresh deep copy of the fixture bundle (tests mutate copies, never the import). */
export const bundle = (): Record<string, unknown> & { products: Record<string, unknown>[] } =>
  JSON.parse(JSON.stringify(bundleJson)) as Record<string, unknown> & { products: Record<string, unknown>[] };

const prov = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null };
const packaging = (grams: number | null): string => JSON.stringify({
  packCount: { state: "verified", value: 1, provenance: prov },
  unitNetQuantity: grams === null ? { state: "missing", reason: null } : { state: "verified", value: { value: grams, unit: "g" }, provenance: prov },
  totalNetQuantity: { state: "missing", reason: null }, servingsPerPackage: { state: "missing", reason: null },
  pieceCount: { state: "missing", reason: null }, cues: [],
});

export async function addProduct(id: string, price: number | null, grams: number | null): Promise<void> {
  await rawDb.prepare(
    `INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand, first_seen_at, last_seen_at,
       metadata_fetched_at, latest_price_minor, latest_currency, latest_availability, latest_price_state, latest_observed_at, packaging_json)
     VALUES (?1, 'US', 'asin', 'high', ?2, 'record_field', ?3, 'Acme', ?4, ?4, ?4, ?5, ?6, 'in_stock', ?7, ?8, ?9)`,
  ).bind(id, id.slice(-10), `Title ${id.slice(-4)}`, NOW, price, price === null ? null : "USD", price === null ? "missing" : "verified",
    price === null ? null : NOW, packaging(grams)).run();
}

export async function addToSearch(searchId: string, ids: readonly string[]): Promise<void> {
  let pos = 1;
  for (const id of ids) {
    await rawDb.prepare(`INSERT INTO search_products (search_id, position, product_id, page, position_on_page, attribution, snapshot_id)
                         VALUES (?1, ?2, ?3, NULL, NULL, 'none', 'snap_x')`).bind(searchId, pos++, id).run();
  }
}

/** USDA record (per 100 g, table rows + legacy columns) matched to USDA_ONLY, and a legacy-columns-only record matched to LEGACY. */
export async function addProviderMatches(): Promise<void> {
  await rawDb.prepare(`INSERT INTO nutrition_records (nutrition_id, source, source_ref, basis_kind, protein_g, calories_kcal, sodium_mg, fetched_at, expires_at)
    VALUES ('usda_fdc:900001', 'usda_fdc', '900001', 'per_100g', 20, 400, 100, ?1, ?2)`).bind(NOW, NOW + 90 * DAY).run();
  await rawDb.prepare(`INSERT INTO nutrition_nutrients (nutrition_id, nutrient_key, state, amount, unit, record_fetched_at)
    VALUES ('usda_fdc:900001', 'magnesium', 'present', 300, 'mg', ?1), ('usda_fdc:900001', 'sodium', 'present', 100, 'mg', ?1),
           ('usda_fdc:900001', 'potassium', 'present', 500, 'mg', ?1), ('usda_fdc:900001', 'selenium', 'present', 30, 'ug', ?1)`).bind(NOW).run();
  await rawDb.prepare(`INSERT INTO nutrition_records (nutrition_id, source, source_ref, basis_kind, protein_g, calories_kcal, sodium_mg, fetched_at, expires_at)
    VALUES ('usda_fdc:legacy9', 'usda_fdc', 'legacy9', 'per_100g', 25, 400, 50, ?1, ?2)`).bind(NOW, NOW + 90 * DAY).run();
  for (const [pid, nid] of [[USDA_ONLY, "usda_fdc:900001"], [LEGACY, "usda_fdc:legacy9"]] as const) {
    await rawDb.prepare(`INSERT INTO nutrition_matches (product_id, nutrition_id, source, method, score, confidence, verified, matcher_version, matched_at, expires_at)
      VALUES (?1, ?2, 'usda_fdc', 'barcode_exact', 100, 'verified', 1, 'm1', ?3, ?4)`).bind(pid, nid, NOW, NOW + 30 * DAY).run();
  }
}

export async function resetM29(): Promise<void> {
  for (const t of ["label_evidence", "search_products", "nutrition_nutrients", "nutrition_lookups"]) await rawDb.prepare(`DELETE FROM ${t}`).run();
  await resetDb();
}

export async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ["label_evidence", "nutrition_records", "nutrition_nutrients", "nutrition_matches"]) {
    out[t] = ((await rawDb.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n) ?? -1;
  }
  return out;
}

/** Full dump of the label-owned rows (for idempotence / nothing-written comparisons). */
export async function labelDump(): Promise<unknown[]> {
  const a = (await rawDb.prepare("SELECT * FROM label_evidence ORDER BY product_id").all()).results;
  const b = (await rawDb.prepare("SELECT * FROM nutrition_records ORDER BY nutrition_id").all()).results;
  const c = (await rawDb.prepare("SELECT * FROM nutrition_nutrients ORDER BY nutrition_id, nutrient_key").all()).results;
  return [a, b, c];
}
