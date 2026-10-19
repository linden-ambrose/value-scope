// M29 label ingest: a validated `valuescope.label_ingest.v1` bundle (docs/m29-plan.md, FROZEN bridge contract) -> D1.
// M31: also `valuescope.label_ingest.v2` = v1 + a REQUIRED per-product `source_key` (64 lowercase hex, the label pipeline
// cache key) stored in label_evidence.source_key (migration 0005); a v1 bundle stores source_key NULL. Count servings: a
// serving with no amount whose household text strictly parses as `<number> <form>` (parseCountServing) is stored as
// serving_amount = N, serving_unit = 'piece' (household text kept, pieces_per_serving NULL); never converted to mass/volume.
// Named operation, bound parameters only, injected clock. LOCAL operation: no route, queue or scheduled job calls it.
//
// Contract of ingestLabelBundle(db, clock, bundle):
//   - STRICT validation first (unknown keys, types, bounds, sort order, verified === false, offer_link === "not_linked");
//     any problem rejects the WHOLE bundle with DbError('invalid_input') and nothing is written. An unknown product_id
//     (not in `products`) also rejects the whole bundle.
//   - bundle hash = sha256 of the canonical JSON (recursively sorted keys, no whitespace) of the bundle.
//   - Idempotent: a product whose label_evidence.bundle_hash already equals the bundle hash is skipped (no statement touches
//     it); if every product is unchanged nothing is sent at all. Changed products are replaced in ONE db.batch (all-or-nothing):
//     label record upsert (or delete when the product no longer has image + OCR), lossless nutrient row replace, evidence upsert.
//   - Never touches nutrition_matches, nutrition_lookups or any USDA / OFF / listing record (label ids are
//     'label_extraction:<productId>' and every write is constrained to source = 'label_extraction').
//
// Row mapping (per product with image + OCR; the record is per_serving when `serving` is present, else basis_issue 'unknown'):
//   key  = resolveNutrient(printed name) (TS is the authority). A non-null Python hint that differs => unmapped.
//   two or more printed PER-SERVING rows resolving to one key => ONE row 'unavailable', note 'label_duplicate' (fail closed);
//     a same-key row of another / unknown basis next to one per-serving row (dual-column label) is not stored (rows_json keeps it);
//   untrusted => 'unavailable' (or 'unmapped' when the name does not resolve), note 'label_withheld:<status>', originals kept;
//   trusted mapped: row basis must be per_serving on a per_serving record (else 'unavailable', 'label_basis_unconfirmed'),
//     amount null => 'unavailable' 'label_amount_missing'; otherwise normalizeDatum (present / zero / invalid, IU never
//     converts) and comparator less_than => 'trace' 'label_upper_bound' (the provider upper-bound convention);
//   unresolved => 'unmapped:label_extraction:<slug>' (state 'unmapped').
//   servings_per_package is ALWAYS NULL (OCR package counts are blocked); legacy columns mirror the final present/zero rows
//   of the seven legacy keys (table rows stay authoritative for readers).
// Eligibility: state label_usable is stored only with image + OCR and >= 1 present/zero row; otherwise it is stored as
// label_unusable with reason 'no_safe_nutrients'.
import { UNITS } from "@valuescope/contracts";
import type { EpochMs, Unit } from "@valuescope/contracts";
import type { CanonicalUnit, NutrientKey, NutrientRow, NutrientRowState } from "../internal/nutrient-rows";
import { LABEL_STATES } from "../domain/label-eligibility";
import type { LabelState } from "../domain/label-eligibility";
import { normalizeDatum, NUTRIENT_REGISTRY, parseCountServing, resolveNutrient } from "../domain/measures";
import type { NutrientId } from "../domain/measures";
import { sha256Hex } from "../domain/sha256";
import { chunk, DbError } from "./core";
import type { Clock, Db } from "./core";
import { BATCH_JSON_MAX_BYTES, MAX_NUTRIENT_ROWS, nutrientRowsLosslessStatements } from "./nutrient-rows";

export const LABEL_BUNDLE_SCHEMA = "valuescope.label_ingest.v1";
export const LABEL_BUNDLE_SCHEMA_V2 = "valuescope.label_ingest.v2";
export const LABEL_BUNDLE_SCHEMAS = [LABEL_BUNDLE_SCHEMA, LABEL_BUNDLE_SCHEMA_V2] as const;
export const MAX_BUNDLE_PRODUCTS = 200;
export const MAX_BUNDLE_ROWS = 200;
/** rows_json cap (the migration CHECK allows 50 000 chars). */
export const MAX_ROWS_JSON_CHARS = 50_000;
/** Label records do not expire on their own: a newer bundle replaces them. Set far ahead; no reader enforces it. */
export const LABEL_RECORD_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export const labelNutritionId = (productId: string): string => `label_extraction:${productId}`;

// ---------------------------------------------------------------- bundle types (validated)

export interface BundleImage { readonly image_index: number; readonly image_sha256: string; readonly crop_kind: string; readonly crop_box: readonly number[] }
export interface BundleOcr { readonly engine: "paddle"; readonly models: string; readonly reads: number }
export interface BundleServing {
  readonly amount: number | null; readonly unit: string | null; readonly household_text: string | null; readonly servings_per_container: number | null;
}
export interface BundleRow {
  readonly name: string; readonly nutrient_id: string | null; readonly trusted: boolean; readonly status: string;
  readonly amount: number | null; readonly comparator: "less_than" | null; readonly unit: string | null;
  readonly basis: "per_serving" | "per_100g" | "per_100ml" | null; readonly dv_percent: number | null; readonly flags: readonly string[];
}
export interface BundleProduct {
  readonly product_id: string; readonly state: LabelState; readonly reasons: readonly string[]; readonly warnings: readonly string[];
  readonly image: BundleImage | null; readonly ocr: BundleOcr | null; readonly serving: BundleServing | null;
  readonly rows: readonly BundleRow[]; readonly verified: false; readonly offer_link: "not_linked";
  /** v2 only (64 lowercase hex); null for a v1 bundle. */
  readonly source_key?: string | null;
}
export interface LabelBundle { readonly schema: (typeof LABEL_BUNDLE_SCHEMAS)[number]; readonly pipeline_version: string; readonly products: readonly BundleProduct[] }

// ---------------------------------------------------------------- strict validator

const reject = (path: string, what: string): never => {
  throw new DbError("invalid_input", `label bundle rejected: ${path} ${what}`);
};
const isPlain = (x: unknown): x is Record<string, unknown> => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const p: unknown = Object.getPrototypeOf(x);
  return p === Object.prototype || p === null;
};
function obj(x: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!isPlain(x)) return reject(path, "must be an object");
  const got = Object.keys(x);
  for (const k of got) if (!keys.includes(k)) reject(`${path}.${k}`, "is not an allowed key");
  for (const k of keys) if (!Object.prototype.hasOwnProperty.call(x, k)) reject(`${path}.${k}`, "is required");
  return x;
}
function str(x: unknown, path: string, min: number, max: number): string {
  if (typeof x !== "string" || x.length < min || x.length > max) return reject(path, `must be a string of ${min}..${max} chars`);
  return x;
}
const strOrNull = (x: unknown, path: string, min: number, max: number): string | null => (x === null ? null : str(x, path, min, max));
function int(x: unknown, path: string, min: number, max: number): number {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < min || x > max) return reject(path, `must be an integer ${min}..${max}`);
  return x;
}
function num(x: unknown, path: string, test: (n: number) => boolean, what: string): number {
  if (typeof x !== "number" || !Number.isFinite(x) || Math.abs(x) >= 1e300 || !test(x)) return reject(path, what);
  return x;
}
const numOrNull = (x: unknown, path: string, test: (n: number) => boolean, what: string): number | null => (x === null ? null : num(x, path, test, what));
function sortedStrings(x: unknown, path: string, maxItems: number, maxLen: number, sorted: boolean): string[] {
  if (!Array.isArray(x) || x.length > maxItems) return reject(path, `must be an array of <= ${maxItems} strings`);
  const out = x.map((v, i) => str(v, `${path}[${i}]`, 1, maxLen));
  if (sorted) for (let i = 1; i < out.length; i++) if ((out[i - 1] as string) > (out[i] as string)) reject(path, "must be sorted");
  return out;
}

function parseRow(x: unknown, path: string): BundleRow {
  const o = obj(x, path, ["name", "nutrient_id", "trusted", "status", "amount", "comparator", "unit", "basis", "dv_percent", "flags"]);
  if (typeof o["trusted"] !== "boolean") reject(`${path}.trusted`, "must be a boolean");
  const comparator = o["comparator"];
  if (comparator !== null && comparator !== "less_than") reject(`${path}.comparator`, "must be null or 'less_than'");
  const basis = o["basis"];
  if (basis !== null && basis !== "per_serving" && basis !== "per_100g" && basis !== "per_100ml") reject(`${path}.basis`, "is not an allowed basis");
  return {
    name: str(o["name"], `${path}.name`, 0, 200),
    nutrient_id: strOrNull(o["nutrient_id"], `${path}.nutrient_id`, 1, 80),
    trusted: o["trusted"] as boolean,
    status: str(o["status"], `${path}.status`, 1, 40),
    amount: numOrNull(o["amount"], `${path}.amount`, (n) => n >= 0, "must be a finite number >= 0 or null"),
    comparator: comparator as BundleRow["comparator"],
    unit: strOrNull(o["unit"], `${path}.unit`, 1, 10),
    basis: basis as BundleRow["basis"],
    dv_percent: numOrNull(o["dv_percent"], `${path}.dv_percent`, () => true, "must be a finite number or null"),
    flags: sortedStrings(o["flags"], `${path}.flags`, 32, 80, false),
  };
}

const PRODUCT_KEYS = ["product_id", "state", "reasons", "warnings", "image", "ocr", "serving", "rows", "verified", "offer_link"] as const;
const HEX64 = /^[0-9a-f]{64}$/;

function parseProduct(x: unknown, path: string, v2: boolean): BundleProduct {
  const o = obj(x, path, v2 ? [...PRODUCT_KEYS, "source_key"] : PRODUCT_KEYS);
  let sourceKey: string | null = null;
  if (v2) {
    const k = o["source_key"];
    if (typeof k !== "string" || !HEX64.test(k)) reject(`${path}.source_key`, "must be 64 lowercase hex chars");
    sourceKey = k as string;
  }
  if (o["verified"] !== false) reject(`${path}.verified`, "must be false");
  if (o["offer_link"] !== "not_linked") reject(`${path}.offer_link`, "must be 'not_linked'");
  const state = o["state"];
  if (typeof state !== "string" || !(LABEL_STATES as readonly string[]).includes(state)) reject(`${path}.state`, "is not an allowed state");
  let image: BundleImage | null = null;
  if (o["image"] !== null) {
    const i = obj(o["image"], `${path}.image`, ["image_index", "image_sha256", "crop_kind", "crop_box"]);
    const sha = str(i["image_sha256"], `${path}.image.image_sha256`, 64, 64);
    if (!/^[0-9a-f]{64}$/.test(sha)) reject(`${path}.image.image_sha256`, "must be 64 lowercase hex chars");
    const box = i["crop_box"];
    if (!Array.isArray(box) || box.length !== 4) reject(`${path}.image.crop_box`, "must be 4 integers");
    image = {
      image_index: int(i["image_index"], `${path}.image.image_index`, 0, Number.MAX_SAFE_INTEGER),
      image_sha256: sha,
      crop_kind: str(i["crop_kind"], `${path}.image.crop_kind`, 0, 40),
      crop_box: (box as unknown[]).map((v, k) => int(v, `${path}.image.crop_box[${k}]`, 0, Number.MAX_SAFE_INTEGER)),
    };
  }
  let ocr: BundleOcr | null = null;
  if (o["ocr"] !== null) {
    const c = obj(o["ocr"], `${path}.ocr`, ["engine", "models", "reads"]);
    if (c["engine"] !== "paddle") reject(`${path}.ocr.engine`, "must be 'paddle'");
    ocr = { engine: "paddle", models: str(c["models"], `${path}.ocr.models`, 1, 80), reads: int(c["reads"], `${path}.ocr.reads`, 1, 4) };
  }
  let serving: BundleServing | null = null;
  if (o["serving"] !== null) {
    const s = obj(o["serving"], `${path}.serving`, ["amount", "unit", "household_text", "servings_per_container"]);
    serving = {
      amount: numOrNull(s["amount"], `${path}.serving.amount`, (n) => n > 0, "must be a number > 0 or null"),
      unit: strOrNull(s["unit"], `${path}.serving.unit`, 1, 10),
      household_text: strOrNull(s["household_text"], `${path}.serving.household_text`, 1, 80),
      servings_per_container: numOrNull(s["servings_per_container"], `${path}.serving.servings_per_container`, (n) => n > 0, "must be a number > 0 or null"),
    };
  }
  const rows = o["rows"];
  if (!Array.isArray(rows) || rows.length > MAX_BUNDLE_ROWS) reject(`${path}.rows`, `must be an array of <= ${MAX_BUNDLE_ROWS} rows`);
  return {
    product_id: str(o["product_id"], `${path}.product_id`, 1, 200),
    state: state as LabelState,
    reasons: sortedStrings(o["reasons"], `${path}.reasons`, 64, 80, true),
    warnings: sortedStrings(o["warnings"], `${path}.warnings`, 32, 80, true),
    image, ocr, serving,
    rows: (rows as unknown[]).map((r, i) => parseRow(r, `${path}.rows[${i}]`)),
    verified: false, offer_link: "not_linked", source_key: sourceKey,
  };
}

/** Strict, total validator of the frozen bundle schema. Throws DbError('invalid_input'); never touches the database. */
export function parseLabelBundle(x: unknown): LabelBundle {
  try {
    const o = obj(x, "$", ["schema", "pipeline_version", "products"]);
    const schema = o["schema"];
    if (schema !== LABEL_BUNDLE_SCHEMA && schema !== LABEL_BUNDLE_SCHEMA_V2) reject("$.schema", `must be '${LABEL_BUNDLE_SCHEMA}' or '${LABEL_BUNDLE_SCHEMA_V2}'`);
    const v2 = schema === LABEL_BUNDLE_SCHEMA_V2;
    const products = o["products"];
    if (!Array.isArray(products) || products.length > MAX_BUNDLE_PRODUCTS) reject("$.products", `must be an array of <= ${MAX_BUNDLE_PRODUCTS} products`);
    const parsed = (products as unknown[]).map((p, i) => parseProduct(p, `$.products[${i}]`, v2));
    for (let i = 1; i < parsed.length; i++) {
      if ((parsed[i - 1] as BundleProduct).product_id >= (parsed[i] as BundleProduct).product_id) reject("$.products", "must be sorted by product_id and unique");
    }
    return { schema: v2 ? LABEL_BUNDLE_SCHEMA_V2 : LABEL_BUNDLE_SCHEMA, pipeline_version: str(o["pipeline_version"], "$.pipeline_version", 1, 40), products: parsed };
  } catch (e) {
    if (e instanceof DbError) throw e;
    throw new DbError("invalid_input", "label bundle rejected: unreadable input"); // hostile getters / proxies
  }
}

/** Canonical JSON: recursively sorted object keys, no whitespace (JSON.stringify number formatting). */
export function canonicalJson(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(",")}]`;
  if (x !== null && typeof x === "object") {
    const o = x as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(x);
}

// ---------------------------------------------------------------- planning (pure)

const LEGACY_COLUMNS: readonly { readonly key: NutrientId; readonly col: string }[] = [
  { key: "protein", col: "protein_g" }, { key: "energy", col: "calories_kcal" }, { key: "fat", col: "fat_g" },
  { key: "carbohydrate", col: "carbs_g" }, { key: "fiber", col: "fiber_g" }, { key: "sugar", col: "sugar_g" }, { key: "sodium", col: "sodium_mg" },
];
const UNMAPPED_PREFIX = "unmapped:label_extraction:";

export interface LabelRecordPlan {
  readonly nutritionId: string;
  readonly productId: string;
  readonly basisKind: "per_serving" | null;
  readonly basisIssue: "unknown" | null;
  readonly servingAmount: number | null;
  readonly servingUnit: Unit | null;
  readonly householdText: string | null;
  readonly legacy: Readonly<Record<string, number | null>>;
  readonly models: string;
}

export interface LabelProductPlan {
  readonly productId: string;
  readonly state: LabelState;
  readonly reasons: readonly string[];
  readonly warnings: readonly string[];
  readonly image: BundleImage | null;
  readonly ocr: BundleOcr | null;
  readonly record: LabelRecordPlan | null;
  readonly rows: readonly NutrientRow[];
  readonly rowsJson: string;
  /** label_evidence.source_key: the v2 per-product key, null for v1. */
  readonly sourceKey: string | null;
}

function servingUnitOf(u: string | null): Unit | null {
  if (u === null) return null;
  const t = u.trim().toLowerCase().replace(/[µμ]/g, "u").replace(/\./g, "").replace(/\s+/g, "_");
  const alias: Readonly<Record<string, string>> = { gram: "g", grams: "g", gm: "g", floz: "fl_oz", milliliter: "ml", milliliters: "ml", mls: "ml" };
  const v = alias[t] ?? t;
  return (UNITS as readonly string[]).includes(v) ? (v as Unit) : null;
}

function slugOf(name: string): string {
  const s = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return s.slice(0, 48).replace(/_+$/g, "");
}

interface Mapped { readonly i: number; readonly row: BundleRow; readonly key: NutrientId | null; readonly hintMismatch: boolean }

function mappedRowOf(nid: string, key: NutrientId, r: BundleRow, perServing: boolean): NutrientRow {
  const base = { nutritionId: nid, nutrientKey: key as NutrientKey, sourceNutrientId: null, originalName: r.name || null, originalValue: r.amount, originalUnit: r.unit, qualifier: null };
  const off = (state: NutrientRowState, note: string): NutrientRow => ({ ...base, state, amount: null, unit: null, note });
  if (!r.trusted) return off("unavailable", `label_withheld:${r.status}`);
  if (!perServing || r.basis !== "per_serving") return off("unavailable", "label_basis_unconfirmed");
  if (r.amount === null) return off("unavailable", "label_amount_missing");
  const d = normalizeDatum({
    name: r.name, nutrient: key, value: r.amount, unit: r.unit, basis: { kind: "unknown" }, source: "label_extraction",
    observedAt: 0 as EpochMs, verification: "unverified",
  });
  if (d === null || d.state === "missing") return off("unavailable", "label_amount_missing");
  if (d.state !== "present" && d.state !== "zero") {
    const note = d.note !== undefined && d.note.startsWith("unit_mismatch:iu") ? "unit_not_convertible:iu" : (d.note ?? `label_${d.state}`);
    return off(d.state === "invalid" ? "invalid" : d.state === "trace" ? "trace" : "unavailable", note.slice(0, 200));
  }
  if (r.comparator === "less_than") return off("trace", "label_upper_bound");
  const amount = d.state === "zero" ? 0 : d.value;
  if (amount === null || !Number.isFinite(amount) || amount < 0 || amount >= 1e300 || (d.state === "present" && amount === 0)) return off("invalid", "not_representable");
  const unit: CanonicalUnit = NUTRIENT_REGISTRY[key].canonicalUnit;
  return { ...base, state: d.state, amount, unit, note: null };
}

/** Pure per-product plan (rows, effective state, record fields). Throws DbError('invalid_input') when provenance is too large. */
export function planLabelProduct(p: BundleProduct): LabelProductPlan {
  const hasRecord = p.image !== null && p.ocr !== null;
  const nid = labelNutritionId(p.product_id);
  const perServing = p.serving !== null;
  const warnings = [...p.warnings];
  const keyOfRow = new Map<number, string>();
  let rows: NutrientRow[] = [];
  let record: LabelRecordPlan | null = null;

  if (hasRecord) {
    const mapped: Mapped[] = p.rows.map((row, i) => {
      const ts = resolveNutrient(row.name);
      const hintMismatch = row.nutrient_id !== null && row.nutrient_id !== ts;
      return { i, row, key: ts !== null && !hintMismatch ? ts : null, hintMismatch };
    });
    const byKey = new Map<NutrientId, Mapped[]>();
    for (const m of mapped) if (m.key !== null) byKey.set(m.key, [...(byKey.get(m.key) ?? []), m]);
    const registryRows: NutrientRow[] = [];
    for (const [key, list] of byKey) {
      // Only rows that could be the per-serving value compete for the key: a per-container / unknown-basis column of the same
      // nutrient (dual-column labels) is not stored (one row per key; it could never be an operand) and stays in rows_json.
      const perServingRows = list.filter((m) => m.row.basis === "per_serving");
      const pool = perServingRows.length > 0 ? perServingRows : list;
      const first = pool[0] as Mapped;
      for (const m of pool) keyOfRow.set(m.i, key);
      if (pool.length === 1) {
        registryRows.push(mappedRowOf(nid, key, first.row, perServing));
        continue;
      }
      const dup: NutrientRow = {
        nutritionId: nid, nutrientKey: key, state: "unavailable", amount: null, unit: null, sourceNutrientId: null, originalName: first.row.name || null,
        originalValue: first.row.amount, originalUnit: first.row.unit, qualifier: null, note: "label_duplicate",
      };
      registryRows.push(dup);
    }
    const used = new Set<string>();
    const unmappedRows: NutrientRow[] = [];
    for (const m of mapped) {
      if (m.key !== null) continue;
      const slug = slugOf(m.row.name) || `row${m.i}`;
      let k = `${UNMAPPED_PREFIX}${slug}`;
      for (let n = 2; used.has(k); n++) k = `${UNMAPPED_PREFIX}${slug}-${n}`;
      used.add(k);
      const note = !m.row.trusted ? `label_withheld:${m.row.status}` : m.hintMismatch ? `label_hint_mismatch:${m.row.nutrient_id ?? ""}` : "label_unmapped";
      unmappedRows.push({
        nutritionId: nid, nutrientKey: k as NutrientKey, state: "unmapped", amount: null, unit: null, sourceNutrientId: null,
        originalName: m.row.name || null, originalValue: m.row.amount, originalUnit: m.row.unit, qualifier: null, note: note.slice(0, 200),
      });
      keyOfRow.set(m.i, k);
    }
    rows = [...registryRows, ...unmappedRows];
    if (rows.length > MAX_NUTRIENT_ROWS) {
      const dropped = rows.slice(MAX_NUTRIENT_ROWS);
      for (const d of dropped) for (const [i, k] of keyOfRow) if (k === d.nutrientKey) keyOfRow.delete(i);
      warnings.push(`ingest_rows_truncated:${dropped.length}`);
      rows = rows.slice(0, MAX_NUTRIENT_ROWS);
    }
    const legacy: Record<string, number | null> = {};
    for (const l of LEGACY_COLUMNS) {
      const r = rows.find((x) => x.nutrientKey === l.key);
      legacy[l.col] = r !== undefined && (r.state === "present" || r.state === "zero") ? r.amount : null;
    }
    const s = p.serving;
    const sUnit = s === null ? null : servingUnitOf(s.unit);
    const withQty = s !== null && s.amount !== null && sUnit !== null;
    // M31 count serving: only when no amount is given and the household text is exactly `<number> <form>`.
    const count = s !== null && s.amount === null ? parseCountServing(s.household_text) : null;
    record = {
      nutritionId: nid, productId: p.product_id, basisKind: perServing ? "per_serving" : null, basisIssue: perServing ? null : "unknown",
      servingAmount: withQty ? s.amount : count !== null ? count.count : null,
      servingUnit: withQty ? sUnit : count !== null ? "piece" : null, householdText: s?.household_text ?? null,
      legacy, models: (p.ocr as BundleOcr).models,
    };
  }

  const safe = rows.some((r) => r.state === "present" || r.state === "zero");
  let state: LabelState = p.state;
  let reasons = [...p.reasons];
  if (state === "label_usable" && !(hasRecord && safe)) {
    state = "label_unusable";
    if (!reasons.includes("no_safe_nutrients")) reasons = [...reasons, "no_safe_nutrients"].sort();
  }
  const rowsJson = JSON.stringify(p.rows.map((r, i) => ({
    key: keyOfRow.get(i) ?? null, resolved: hasRecord ? resolveNutrient(r.name) : null, name: r.name, hint: r.nutrient_id, trusted: r.trusted, status: r.status, amount: r.amount,
    comparator: r.comparator, unit: r.unit, basis: r.basis, dv_percent: r.dv_percent, flags: r.flags,
  })));
  if (rowsJson.length > MAX_ROWS_JSON_CHARS) reject(`product ${p.product_id}`, `row provenance exceeds ${MAX_ROWS_JSON_CHARS} chars`);
  return {
    productId: p.product_id, state, reasons, warnings: [...warnings].sort(), image: p.image, ocr: p.ocr, record, rows, rowsJson,
    sourceKey: typeof p.source_key === "string" ? p.source_key : null,
  };
}

// ---------------------------------------------------------------- statements

function wrap(e: unknown, what: string): never {
  if (e instanceof DbError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/constraint|FOREIGN KEY|UNIQUE|CHECK/i.test(msg)) throw new DbError("constraint", `${what}: ${msg}`);
  throw new DbError("unavailable", `${what}: ${msg}`);
}

/** JSON array payloads split at row boundaries under BATCH_JSON_MAX_BYTES (a single item may exceed it alone). */
function jsonPayloads(items: readonly string[]): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let size = 2;
  for (const j of items) {
    const b = new TextEncoder().encode(j).length + 1;
    if (cur.length > 0 && size + b > BATCH_JSON_MAX_BYTES) {
      out.push(`[${cur.join(",")}]`);
      cur = [];
      size = 2;
    }
    cur.push(j);
    size += b;
  }
  if (cur.length > 0) out.push(`[${cur.join(",")}]`);
  return out;
}

const RECORD_COLS = ["nutrition_id", "source", "source_ref", "basis_kind", "basis_issue", "serving_amount", "serving_unit", "serving_household_text",
  "pieces_per_serving", "servings_per_package", "protein_g", "calories_kcal", "fat_g", "carbs_g", "fiber_g", "sugar_g", "sodium_mg", "name", "brand",
  "gtin", "label_source_kind", "label_image_url", "extraction_method", "extraction_model", "extraction_version", "extraction_confidence",
  "label_confirmation", "payload_hash", "fetched_at", "expires_at"] as const;
const RECORD_UPSERT_SQL = `INSERT INTO nutrition_records (${RECORD_COLS.join(", ")})
SELECT ${RECORD_COLS.map((c) => `json_extract(j.value, '$.${c}')`).join(", ")} FROM json_each(?1) AS j WHERE true
ON CONFLICT (nutrition_id) DO UPDATE SET ${RECORD_COLS.filter((c) => c !== "nutrition_id" && c !== "source" && c !== "source_ref").map((c) => `${c} = excluded.${c}`).join(", ")}
WHERE nutrition_records.source = 'label_extraction'`;

const EVIDENCE_COLS = ["product_id", "nutrition_id", "state", "reasons_json", "warnings_json", "image_sha256", "image_index", "crop_kind", "crop_box_json",
  "ocr_engine", "ocr_models", "ocr_reads", "pipeline_version", "bundle_hash", "rows_json", "ingested_at", "source_key"] as const;
const EVIDENCE_UPSERT_SQL = `INSERT INTO label_evidence (${EVIDENCE_COLS.join(", ")})
SELECT ${EVIDENCE_COLS.map((c) => `json_extract(j.value, '$.${c}')`).join(", ")} FROM json_each(?1) AS j WHERE true
ON CONFLICT (product_id) DO UPDATE SET ${EVIDENCE_COLS.filter((c) => c !== "product_id").map((c) => `${c} = excluded.${c}`).join(", ")}`;

export interface LabelIngestResult {
  readonly bundleHash: string;
  readonly products: number;
  /** Products whose label rows were (re)written in this call. */
  readonly written: number;
  /** Products skipped because their stored bundle_hash already equals this bundle's hash. */
  readonly unchanged: number;
}

/** Validate and ingest one bundle (see the header). Throws DbError: invalid_input (nothing written), constraint, unavailable. */
export async function ingestLabelBundle(db: Db, clock: Clock, bundle: unknown): Promise<LabelIngestResult> {
  const parsed = parseLabelBundle(bundle);
  const bundleHash = sha256Hex(canonicalJson(bundle));
  const plans = parsed.products.map(planLabelProduct);
  const ids = plans.map((p) => p.productId);

  // Existence + stored hash (independent reads, before any write).
  const stored = new Map<string, string | null>();
  try {
    for (const part of chunk(ids)) {
      const r = await db.prepare(`SELECT p.product_id AS product_id, le.bundle_hash AS bundle_hash FROM products p
LEFT JOIN label_evidence le ON le.product_id = p.product_id WHERE p.product_id IN (${part.map((_, i) => `?${i + 1}`).join(", ")})`)
        .bind(...part).all<{ product_id: string; bundle_hash: string | null }>();
      for (const row of r.results) stored.set(row.product_id, row.bundle_hash);
    }
  } catch (e) {
    return wrap(e, "ingestLabelBundle");
  }
  const unknown = ids.filter((id) => !stored.has(id));
  if (unknown.length > 0) reject("$.products", `contains ${unknown.length} product_id(s) not present in products`);

  const changed = plans.filter((p) => stored.get(p.productId) !== bundleHash);
  if (changed.length === 0) return { bundleHash, products: plans.length, written: 0, unchanged: plans.length };

  const now = clock.now();
  if (!Number.isSafeInteger(now) || now < 0) throw new DbError("invalid_input", "clock.now() must be integer epoch ms");
  const stmts: D1PreparedStatement[] = [];
  const withRecord = changed.filter((p) => p.record !== null);
  const withoutRecord = changed.filter((p) => p.record === null).map((p) => labelNutritionId(p.productId));

  const recordJson = withRecord.map((p) => {
    const r = p.record as LabelRecordPlan;
    return JSON.stringify({
      nutrition_id: r.nutritionId, source: "label_extraction", source_ref: r.productId, basis_kind: r.basisKind, basis_issue: r.basisIssue,
      serving_amount: r.servingAmount, serving_unit: r.servingUnit, serving_household_text: r.householdText, pieces_per_serving: null,
      servings_per_package: null, ...r.legacy, name: null, brand: null, gtin: null, label_source_kind: "label_image_ocr", label_image_url: null,
      extraction_method: "ocr", extraction_model: r.models, extraction_version: parsed.pipeline_version, extraction_confidence: null,
      label_confirmation: "none", payload_hash: bundleHash, fetched_at: now, expires_at: now + LABEL_RECORD_TTL_MS,
    });
  });
  for (const payload of jsonPayloads(recordJson)) stmts.push(db.prepare(RECORD_UPSERT_SQL).bind(payload));
  // Products that no longer have image + OCR lose their label record (rows first; constrained to label records).
  for (const part of chunk(withoutRecord)) {
    const ph = part.map((_, i) => `?${i + 1}`).join(", ");
    stmts.push(db.prepare(`DELETE FROM nutrition_nutrients WHERE nutrition_id IN (${ph}) AND nutrition_id IN (SELECT nutrition_id FROM nutrition_records WHERE source = 'label_extraction')`).bind(...part));
    stmts.push(db.prepare(`DELETE FROM nutrition_records WHERE nutrition_id IN (${ph}) AND source = 'label_extraction'`).bind(...part));
  }
  stmts.push(...nutrientRowsLosslessStatements(db, withRecord.map((p) => ({ nutritionId: (p.record as LabelRecordPlan).nutritionId, rows: p.rows }))));
  const evidenceJson = changed.map((p) => JSON.stringify({
    product_id: p.productId, nutrition_id: p.record === null ? null : p.record.nutritionId, state: p.state,
    reasons_json: JSON.stringify(p.reasons), warnings_json: JSON.stringify(p.warnings),
    image_sha256: p.image?.image_sha256 ?? null, image_index: p.image?.image_index ?? null, crop_kind: p.image?.crop_kind ?? null,
    crop_box_json: p.image === null ? null : JSON.stringify(p.image.crop_box),
    ocr_engine: p.ocr?.engine ?? null, ocr_models: p.ocr?.models ?? null, ocr_reads: p.ocr?.reads ?? null,
    pipeline_version: parsed.pipeline_version, bundle_hash: bundleHash, rows_json: p.rowsJson, ingested_at: now, source_key: p.sourceKey,
  }));
  for (const payload of jsonPayloads(evidenceJson)) stmts.push(db.prepare(EVIDENCE_UPSERT_SQL).bind(payload));

  try {
    await db.batch(stmts);
  } catch (e) {
    return wrap(e, "ingestLabelBundle");
  }
  return { bundleHash, products: plans.length, written: changed.length, unchanged: plans.length - changed.length };
}
