// Product identity construction and dedupe primitives (data-contracts.md section 3). Pure and synchronous.
import type { Asin, AsinSource, Gtin14, IdentityConfidence, IdentityKind, Marketplace, ProductId, ProductIdentity } from "@valuescope/contracts";
import { normalizeGtin } from "./gtin";
import { sha256Hex } from "./sha256";
import { canonicalizeProductUrl } from "./url";

const ASIN_RE = /^[A-Z0-9]{10}$/;

export type AsinParse =
  | { readonly status: "valid"; readonly asin: Asin }
  | { readonly status: "missing" } // null/undefined/blank/whitespace/non-text: counts as absent
  | { readonly status: "malformed" }; // non-blank but not ^[A-Z0-9]{10}$ (log asin_malformed)

/** Trim + uppercase + validate. Numbers are stringified (prototype accepted them); they will be malformed. */
export function parseAsin(value: unknown): AsinParse {
  const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  const v = text.trim().toUpperCase();
  if (v === "") return { status: "missing" };
  return ASIN_RE.test(v) ? { status: "valid", asin: v as Asin } : { status: "malformed" };
}

/** Deterministic JSON: object keys sorted recursively, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (value === undefined) return "null";
    if (typeof value === "number" && !Number.isFinite(value)) return "null";
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const parts = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(",")}}`;
}

function hasContent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.some(hasContent);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some(hasContent);
  return true;
}

export interface IdentityInput {
  readonly marketplace: Marketplace;
  readonly asinField?: unknown; // provider-neutral record ASIN field value, any shape
  readonly url?: unknown; // product URL, any shape (non-strings are ignored)
  readonly content?: Readonly<Record<string, unknown>>; // normalised record fields (raw hash input)
  readonly gtins?: readonly unknown[];
  readonly searchId: string; // for the position-unique unidentified key
  readonly ordinal: number; // 0-based index in provider output
}

export interface IdentityResult {
  readonly identity: ProductIdentity;
  readonly asinMalformed: boolean; // log asin_malformed
  readonly rejectedGtins: number;
}

function key(kind: IdentityKind, m: Marketplace, tail: string): ProductId {
  return `${kind}:${m}:${tail}` as ProductId;
}

export function buildIdentity(input: IdentityInput): IdentityResult {
  const m = input.marketplace;
  const gtins: Gtin14[] = [];
  let rejectedGtins = 0;
  for (const g of input.gtins ?? []) {
    const r = normalizeGtin(g);
    if (!r.ok) rejectedGtins++;
    else if (!gtins.includes(r.gtin)) gtins.push(r.gtin);
  }

  const field = parseAsin(input.asinField);
  const asinMalformed = field.status === "malformed";
  const make = (kind: IdentityKind, confidence: IdentityConfidence, productId: ProductId, asin: Asin | null, asinSource: AsinSource | null): IdentityResult => ({
    identity: { productId, marketplace: m, kind, confidence, asin, asinSource, gtins },
    asinMalformed,
    rejectedGtins,
  });

  if (field.status === "valid") return make("asin", "high", key("asin", m, field.asin), field.asin, "record_field");

  const canon = typeof input.url === "string" ? canonicalizeProductUrl(input.url, m) : ({ kind: "none" } as const);
  if (canon.kind === "asin") return make("asin", "high", key("asin", m, canon.asin), canon.asin, "url_path");
  if (canon.kind === "url") return make("url", "medium", key("url", m, sha256Hex(canon.url)), null, null);

  if (input.content !== undefined && hasContent(input.content)) {
    return make("raw", "low", key("raw", m, sha256Hex(canonicalJson(input.content))), null, null);
  }
  return make("unidentified", "low", key("unidentified", m, `${input.searchId}:${input.ordinal}`), null, null);
}

export interface DuplicateReport {
  readonly productId: ProductId;
  readonly keptIndex: number;
  readonly droppedIndex: number;
}
export interface DedupeResult<T> {
  readonly kept: readonly T[];
  readonly duplicates: readonly DuplicateReport[]; // nothing is merged: dropped rows are only reported
  readonly counts: { readonly input: number; readonly kept: number; readonly duplicates: number };
}

/** First occurrence wins (position order). */
export function dedupeByIdentity<T extends { readonly identity: Pick<ProductIdentity, "productId"> }>(items: readonly T[]): DedupeResult<T> {
  const firstAt = new Map<ProductId, number>();
  const kept: T[] = [];
  const duplicates: DuplicateReport[] = [];
  items.forEach((item, i) => {
    const id = item.identity.productId;
    const first = firstAt.get(id);
    if (first === undefined) {
      firstAt.set(id, i);
      kept.push(item);
    } else duplicates.push({ productId: id, keptIndex: first, droppedIndex: i });
  });
  return { kept, duplicates, counts: { input: items.length, kept: kept.length, duplicates: duplicates.length } };
}
