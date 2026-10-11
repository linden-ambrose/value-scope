// Shared fixtures for the ingest persistence tests (H8/H9/H16). Not a test file.
import type { AmazonProductRecord } from "../../../src/internal/records";
import type { CurrencyCode, EpochMs, Field, Gtin14, Money, ProductId, SearchId, SnapshotId } from "@valuescope/contracts";
import type { Clock } from "../../../src/db/core";
import { builders, db, insert, uid, type Row } from "./schema-helpers";

let asinCounter = 0;
export function freshAsin(): string {
  asinCounter += 1;
  return `B${String(asinCounter).padStart(9, "0")}`;
}

export const T0 = 1_760_000_000_000;

export interface RecOpts {
  readonly ordinal: number;
  readonly asin?: string;
  readonly page?: number | null; // provider page field value (multi-page); ignored shape for single page
  readonly single?: boolean; // adapter-provided single_page_request hint
  readonly pos?: number | null;
  readonly price?: number | null; // minor units
  readonly list?: number | null;
  readonly unit?: { minor: number; value: number; unit: "oz" } | null;
  readonly currency?: string;
  readonly title?: string | null;
  readonly gtins?: string[];
  readonly kind?: "asin" | "url" | "raw";
  readonly urlHash?: string;
  readonly priceState?: "verified" | "unverified";
  readonly availability?: "in_stock" | "out_of_stock" | "limited" | "unknown";
  readonly cues?: number;
}

const prov = { source: "amazon_listing", method: "structured_field", observedAt: T0 as EpochMs, ref: null } as const;
const missing = { state: "missing", reason: "not_provided" } as const;

export function rec(o: RecOpts): AmazonProductRecord {
  const kind = o.kind ?? "asin";
  const asin = o.asin ?? freshAsin();
  const cur = (o.currency ?? "USD") as CurrencyCode;
  const productId = (kind === "asin" ? `asin:US:${asin}` : `${kind}:US:${o.urlHash ?? asin}`) as ProductId;
  const price: Field<Money> = o.price === undefined || o.price === null
    ? missing
    : o.priceState === "unverified"
      ? { state: "unverified", value: { amountMinor: o.price, currency: cur }, provenance: prov, why: "text_parse" }
      : { state: "verified", value: { amountMinor: o.price, currency: cur }, provenance: prov };
  const list = o.list === undefined || o.list === null ? missing : ({ state: "verified", value: { amountMinor: o.list, currency: cur }, provenance: prov } as const);
  const unit = o.unit === undefined || o.unit === null
    ? missing
    : ({ state: "unverified", value: { money: { amountMinor: o.unit.minor, currency: cur }, per: { value: o.unit.value, unit: o.unit.unit } }, provenance: prov, why: "text_parse" } as const);
  return {
    identity: {
      productId, marketplace: "US", kind, confidence: kind === "asin" ? "high" : kind === "url" ? "medium" : "low",
      asin: kind === "asin" ? (asin as never) : null, asinSource: kind === "asin" ? "record_field" : null,
      gtins: (o.gtins ?? []) as Gtin14[],
    },
    ordinal: o.ordinal,
    title: o.title === undefined ? `Title ${o.ordinal}` : o.title,
    brand: "Brand", productUrl: `https://www.amazon.com/dp/${asin}`, imageUrl: null,
    offer: { price, listPrice: list, unitPrice: unit, availability: o.availability ?? "in_stock" },
    packaging: {
      packCount: missing, unitNetQuantity: missing, totalNetQuantity: missing, servingsPerPackage: missing, pieceCount: missing,
      cues: Array.from({ length: o.cues ?? 0 }, () => ({ kind: "pack_count" as const, value: 1, unit: null, text: "x".repeat(200), approximate: false, isRange: false })),
    },
    embeddedNutrition: null,
    pageHint: o.single
      ? { page: 1, positionOnPage: o.pos ?? null, evidence: "single_page_request" }
      : { page: o.page ?? null, positionOnPage: o.pos ?? null, evidence: o.page === undefined || o.page === null ? "none" : "provider_page_field" },
  };
}

export interface Seed {
  readonly searchId: SearchId;
  readonly snapshotId: SnapshotId;
  readonly jobId: string;
  readonly queryKey: string;
}

export interface SeedOpts {
  readonly pages?: number;
  readonly status?: string;
  readonly fetchedAt?: number;
  readonly noFetchedAt?: boolean;
  readonly extra?: Row;
}

/** A search (fetching), a ready snapshot with fetched_at, and a running ingest job. */
export async function seed(o: SeedOpts = {}): Promise<Seed> {
  const pages = o.pages ?? 1;
  const searchId = uid("srch") as SearchId;
  const snapshotId = uid("snap") as SnapshotId;
  const jobId = uid("job");
  const query = uid("q protein");
  await insert("searches", {
    ...builders["searches"]!({ pid: "", sid: searchId, nid: "", period: "" }),
    search_id: searchId, search_key: `US|${query}|${pages}`, query_normalized: query, query_display: query,
    pages_requested: pages, status: "fetching", listing_stage: "running",
  });
  const status = o.status ?? "ready";
  const ready = status === "ready" || status === "ingested";
  await insert("fetch_snapshots", {
    snapshot_id: snapshotId, search_id: searchId, job_id: jobId, provider: "fake", status, pages_requested: pages, requested_at: T0,
    ready_at: ready ? (o.fetchedAt ?? T0) : undefined, fetched_at: ready && !o.noFetchedAt ? (o.fetchedAt ?? T0) : undefined,
    ...(o.extra ?? {}),
  });
  await insert("jobs", {
    job_id: jobId, type: "search_fetch", search_id: searchId, idempotency_key: `search_fetch:${searchId}`, status: "running",
    stage: "ingest", snapshot_id: snapshotId, deadline_at: T0 + 100_000, wake_at: T0, created_at: T0, updated_at: T0,
  });
  return { searchId, snapshotId, jobId, queryKey: `US|${query}` };
}

export function fixedClock(ms: number): Clock {
  return { now: () => ms as EpochMs };
}

export async function row<T = Record<string, unknown>>(sql: string, ...binds: (string | number | null)[]): Promise<T | null> {
  return db.prepare(sql).bind(...binds).first<T>();
}

export async function rows<T = Record<string, unknown>>(sql: string, ...binds: (string | number | null)[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...binds).all<T>()).results;
}

export async function snapshotRow(id: string): Promise<Record<string, unknown>> {
  const r = await row("SELECT * FROM fetch_snapshots WHERE snapshot_id = ?", id);
  if (r === null) throw new Error("no snapshot");
  return r;
}
