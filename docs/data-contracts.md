# ValueScope data contracts

Status: DESIGN ONLY. No TypeScript, SQL or wrangler files exist yet; every code block here is a specification. Owner of this document: Overseer. Companion documents: [architecture.md](architecture.md), [queue-lifecycle.md](queue-lifecycle.md), [nutrition-normalization.md](nutrition-normalization.md), [database-design.md](database-design.md), [implementation-plan.md](implementation-plan.md).

Conventions used in all six documents:

- "verified 2026-10-09" marks a platform fact the Overseer checked against official docs on that date.
- `UNVERIFIED (Un)` marks anything not in that list; `Un` refers to the registry in [architecture.md section 14](architecture.md#14-unverified-registry-and-recommended-checks).
- All type, enum, state, table and column names are defined once (enums in section 15 of this document, tables in database-design.md) and reused verbatim elsewhere.

## 1. Layout, namespaces and the "no provider leakage" rule

Three source groups, enforced by directory and by an import test:

| Group | Location (proposed) | Importable by | Contents |
|---|---|---|---|
| SHARED | `packages/contracts/src/shared/` | worker, web | primitives, ids, enums used on both sides |
| PUBLIC | `packages/contracts/src/public/` | worker, web | request/response types of `/api/*`, `ApiError` |
| INTERNAL | `worker/src/internal/` | worker only | provider interfaces, raw records, queue messages, DB row shapes, job state |

No-provider-leakage rule (testable):

1. PUBLIC and SHARED never import from INTERNAL.
2. No PUBLIC/SHARED identifier, string literal, enum value or fixture contains any of: `brightdata`, `bright_data`, `snapshot_id`, `dataset`, `gd_`, `fdcId`, `foodNutrients`, `nutriments`, `gtinUpc`, `x-marketplace`, `creators`, `page_number`, `rank_on_page`, `bought_past_month`. A contract test serialises every public fixture and greps for these tokens (extend the list when a provider is added).
3. Public provenance uses neutral `DataSource` labels (`amazon_listing`, `listing_embedded`, `usda_fdc`, `open_food_facts`, `system`). Naming USDA/Open Food Facts is data attribution, not provider-shape leakage. The Amazon *search* provider (Bright Data now, Creators API later) never appears: its data is labelled `amazon_listing`.
4. Provider run references (Bright Data `snapshot_id`) exist only in `fetch_snapshots.provider_ref` and in INTERNAL types. The public API uses the internal-neutral `SearchId` only.
5. Provider-native field aliases (`final_price`, `buybox_price`, `nutrition_facts`, ...) are confined to the adapter that parses them (the prototype's alias lists move into `providers/search/brightdata.ts` and are covered by fixtures).

## 2. Primitives (SHARED)

```ts
declare const __brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [__brand]: B };

/** Integer milliseconds since Unix epoch, UTC. Used in D1 and internal types. */
export type EpochMs = Brand<number, 'EpochMs'>;
/** RFC 3339 UTC string with trailing 'Z', e.g. "2026-10-09T12:00:00.000Z". Used only in PUBLIC types. */
export type IsoTimestamp = Brand<string, 'IsoTimestamp'>;
export type DurationMs = Brand<number, 'DurationMs'>;

export type Asin = Brand<string, 'Asin'>;            // ^[A-Z0-9]{10}$ after trim+uppercase
export type Gtin14 = Brand<string, 'Gtin14'>;        // 14 digits, left-padded, GS1 check digit valid
export type CurrencyCode = Brand<string, 'CurrencyCode'>; // ISO 4217 upper-case, e.g. 'USD'

export type ProductId = Brand<string, 'ProductId'>;  // == product_key, see section 3
export type SearchId = Brand<string, 'SearchId'>;    // 'srch_' + 20 chars (time-sortable random)
export type JobId = Brand<string, 'JobId'>;          // 'job_' + 20 chars
export type SnapshotId = Brand<string, 'SnapshotId'>; // INTERNAL id 'snap_' + 20 chars; NOT the provider's id
export type NutritionId = Brand<string, 'NutritionId'>; // '<source>:<sourceRef>', e.g. 'usda_fdc:1234567'
export type IdempotencyKey = Brand<string, 'IdempotencyKey'>;

export interface Money {
  /** Integer minor units (cents). Never a float. Number.isSafeInteger must hold. */
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
}

/** ISO 4217 minor-unit exponent table; v1 only needs USD (2). Unknown currency => unsupported. */
export const MINOR_EXPONENT: Readonly<Record<string, number>> = { USD: 2, EUR: 2, GBP: 2, JPY: 0 };
```

Rules: money is `amountMinor` + `currency` everywhere (API, queue, DB `*_minor` + `currency` columns). Timestamps are `EpochMs` in D1/INTERNAL and `IsoTimestamp` in PUBLIC; conversion happens only in the API serialiser. Nutrient and quantity values are IEEE doubles (grams, ml), never money.

## 3. Product identity and dedupe keys (SHARED + INTERNAL)

```ts
export type Marketplace = 'US'; // v1. Adapter maps to a storefront base URL; the URL never leaves INTERNAL.

export type IdentityKind = 'asin' | 'url' | 'raw' | 'unidentified';
export type IdentityConfidence = 'high' | 'medium' | 'low';
export type AsinSource = 'record_field' | 'url_path';

export interface ProductIdentity {
  readonly productId: ProductId;                 // the dedupe key (product_key), globally unique
  readonly marketplace: Marketplace;
  readonly kind: IdentityKind;
  readonly confidence: IdentityConfidence;
  readonly asin: Asin | null;                    // non-null iff kind === 'asin'
  readonly asinSource: AsinSource | null;        // non-null iff kind === 'asin'
  readonly gtins: readonly Gtin14[];             // zero or more barcodes found on the record
}
```

Key formats and confidence (single definition; `products.product_id`, queue messages and API all use `ProductId`):

| kind | `ProductId` format | confidence | When |
|---|---|---|---|
| `asin` | `asin:<MARKETPLACE>:<ASIN>` e.g. `asin:US:B0ABC12345` | `high` | record has a valid ASIN field, or none but the product URL path contains `/dp/<ASIN>` or `/gp/product/<ASIN>` (`asinSource: 'url_path'`) |
| `url` | `url:<MARKETPLACE>:<sha256hex of canonical URL>` | `medium` | no valid ASIN, and the URL is a stable product-like page (see canonicalisation below) |
| `raw` | `raw:<MARKETPLACE>:<sha256hex of canonical JSON of the normalised record fields>` | `low` | no ASIN, no usable URL identity (canonicalisation rule 6), record has content |
| `unidentified` | `unidentified:<MARKETPLACE>:<searchId>:<ordinal>` | `low` | no ASIN, no usable URL identity, empty record. `ordinal` = 0-based index in the provider output, so such rows never merge (prototype: `unidentified:<query>:<page>:<index>`; page may now be unknown, hence `searchId:ordinal`) |

Rules:

- The bare shared key `asin:` (empty ASIN) is impossible: blank/whitespace ASIN counts as missing and falls through to `url`/`raw`/`unidentified` (prototype behaviour, preserved).
- ASIN is trimmed and upper-cased; `b0abc12345` and `B0ABC12345` are one product (preserved). A value not matching `^[A-Z0-9]{10}$` is treated as missing and logged as `asin_malformed` (change: the prototype accepted any non-blank string, e.g. `123`).
- The marketplace is part of the key (change: the prototype key was `asin:<ASIN>` regardless of storefront).
- Dedupe inside a search: one `search_products` row per `ProductId` (first position wins), enforced by `UNIQUE (search_id, product_id)`. Dedupe across searches/queries: one `products` row and one nutrition lookup per `ProductId`.
- Identity gating: an `unidentified` product is `unrankable` with reason `identity_unreliable`. A `url` or `raw` product may be ranked, but its `IdentityConfidence` (`medium`/`low`) is shown to the client and caps the result at `ranked_unverified` (reason `identity_not_asin`). Only `asin` identities (confidence `high`) can reach `ranked`.

URL canonicalisation (pure function `canonicalizeProductUrl(url): CanonicalUrl`, used for the `url` identity and for `AmazonProductRecord.productUrl`). The prototype hashed the raw URL including `ref=sr_...` tracking, so one product at two positions became two products; stripping the whole query string is also wrong because it can merge distinct products. Rules, in order:

1. Parse with the platform URL parser; only `https` (or `http`, upgraded) on an allow-listed storefront host (`www.amazon.com` for `US`); anything else -> no URL identity. Lower-case the host ONLY; the path keeps its case (ASINs in `/dp/` paths are matched case-insensitively and upper-cased, but a `url:` hash input preserves the path exactly); drop the fragment, drop a trailing `/`.
2. Path suffix `/ref=<anything>` is removed (`/dp/B0ABC12345/ref=sr_1_5` -> `/dp/B0ABC12345`).
3. If the path contains `/dp/<ASIN>` or `/gp/product/<ASIN>` (ASIN `^[A-Z0-9]{10}$`, case-insensitive) the identity is an **ASIN identity** (`asinSource: 'url_path'`), not a `url` identity. The query is irrelevant.
4. Sponsored click links (`/sspa/click`, `/gp/slredirect`): percent-decode the `url` query parameter (up to two times), and apply rule 3 to the decoded path. If no ASIN is found, rule 6 applies. The `ref`/`pd_rd_*` and tracking parameters of the click link are ignored.
5. Remove only these tracking parameters (allow-list, case-insensitive; list lives in config and is tested): `ref`, `ref_`, `pd_rd_r`, `pd_rd_w`, `pd_rd_wg`, `pd_rd_i`, any `pf_rd_*`, `qid`, `sr`, `sprefix`, `crid`, `tag`, `th`, `psc`, `keywords`, `dib`, `dib_tag`, `content-id`, `linkcode`, `linkid`, `camp`, `creative`, `ascsubtag`, `smid`, `ie`, `url` on click paths (handled by rule 4), `utm_*`. All other parameters are kept, sorted by key, and become part of the hashed canonical URL.
6. A `url` identity is created only if, after rules 1 to 5, the path is non-root and is NOT one of the shared listing, redirect or storefront shapes (case-insensitive): `/s`, `/b`, `/gp/browse*`, `/gp/bestsellers/*`, `/gp/slredirect`, `/sspa/click`, `/stores/*`, any path containing `/page/` (Brand-Store pages such as `/Brand-Store/page/<id>`), `/brand/*`, `/shop/*`, `/`. Otherwise the URL gives no identity: the record becomes `raw` (if it has content) or `unidentified`. A shared `url:` key for many products must be impossible.

Test vectors (golden, in `domain/identity.test.ts`):

| Input URL | Result |
|---|---|
| `https://www.amazon.com/dp/B0ABC12345/ref=sr_1_5?crid=X&sprefix=y&qid=1` | `asin:US:B0ABC12345` (`url_path`) |
| `https://www.amazon.com/Some-Title/dp/b0abc12345?th=1&psc=1` | `asin:US:B0ABC12345` |
| `https://www.amazon.com/gp/product/B0ABC12345?tag=aff-20` | `asin:US:B0ABC12345` |
| `https://www.amazon.com/sspa/click?ie=UTF8&spc=abc&url=%2FSome-Title%2Fdp%2FB0ABC12345%2Fref%3Dsspa_dk_detail_0%3Fpsc%3D1` | `asin:US:B0ABC12345` |
| `https://www.amazon.com/sspa/click?ie=UTF8&spc=abc&url=%2Fstores%2Fpage%2F123` | no URL identity -> `raw` or `unidentified` (never `url:`) |
| `https://www.amazon.com/s?k=protein+bars&page=2` | no URL identity |
| `https://www.amazon.com/` | no URL identity |
| `https://www.amazon.com/Brand-Store/page/ABC?lp_asin=B0ZZZ&ref_=x` | no URL identity (storefront shape, rule 6) -> `raw` or `unidentified`; the `lp_asin` query is not an ASIN identity |
| `https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla&ref_=x` | `url:US:<sha256 of "https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla">` (host lower-cased, path case preserved, `ref_` stripped, `variant` kept) |
| `https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=chocolate&ref_=x` | a different `url:` key from the row above |
| `http://evil.example/dp/B0ABC12345` | no identity (host not allow-listed) |
| `/dp/B0ABC12345` (relative) | resolved against the marketplace base, then as row 1 |

GTIN normalisation (replaces `_normalize_barcode`): strip non-digits, accept 8 to 14 digits, left-pad to 14, validate the GS1 mod-10 check digit; failures are dropped (not stored) and logged. The prototype did no check-digit validation and compared a 12-digit UPC-A to a 13-digit EAN as different strings.

## 4. Field state and provenance (SHARED)

`null` must not mean "missing", "unknown", "ambiguous" and "not yet fetched" at once. Every quantity that feeds ranking is a `Field<T>`.

```ts
export type FieldState = 'missing' | 'ambiguous' | 'unverified' | 'verified';

export type DataSource = 'amazon_listing' | 'listing_embedded' | 'usda_fdc' | 'open_food_facts' | 'label_extraction' | 'system';
export type NutritionSource = Extract<DataSource, 'listing_embedded' | 'usda_fdc' | 'open_food_facts' | 'label_extraction'>;   // label_extraction: future, provider-budget.md section 15
export type ExtractionMethod =
  | 'structured_field'   // read from a typed field of the source record
  | 'text_parse'         // parsed from free text (title, bullet, serving string)
  | 'barcode_exact'      // matched by GTIN equality
  | 'fuzzy_match'        // matched by title/brand similarity
  | 'calculated'         // derived by a documented formula from other Fields
  | 'default';           // assumed default (e.g. packCount = 1 with no multipack cue)

export interface Provenance<TS extends EpochMs | IsoTimestamp = EpochMs> {
  readonly source: DataSource;
  readonly method: ExtractionMethod;
  readonly observedAt: TS;
  /** Neutral reference, e.g. 'fdc:1234567', 'off:0123456789012'. Null for amazon_listing. */
  readonly ref: string | null;
}
export type InternalProvenance = Provenance<EpochMs> & { readonly snapshotId: SnapshotId | null };

export interface Candidate<T, TS extends EpochMs | IsoTimestamp = EpochMs> {
  readonly value: T;
  readonly provenance: Provenance<TS>;
}

export type Field<T, TS extends EpochMs | IsoTimestamp = EpochMs> =
  | { readonly state: 'missing'; readonly reason: MissingReason | null }
  | { readonly state: 'ambiguous'; readonly candidates: readonly Candidate<T, TS>[]; readonly reason: AmbiguityReason }
  | { readonly state: 'unverified'; readonly value: T; readonly provenance: Provenance<TS>; readonly why: UnverifiedWhy }
  | { readonly state: 'verified'; readonly value: T; readonly provenance: Provenance<TS> };

/** Public variant: timestamps as ISO strings. INTERNAL code uses Field<T> (EpochMs). */
export type PublicField<T> = Field<T, IsoTimestamp>;

export type MissingReason = 'not_provided' | 'not_looked_up_yet' | 'lookup_failed' | 'unparseable' | 'negative_or_invalid';
export type AmbiguityReason = 'conflicting_sources' | 'multiple_cues' | 'range' | 'basis_mixed';
export type UnverifiedWhy = 'text_parse' | 'low_match_confidence' | 'approximate' | 'assumed_default' | 'unconfirmed_unit_scope' | 'extracted_from_image';
```

State semantics (the rule table the normaliser follows):

| State | Meaning | May feed `ranked`? | May feed `ranked_unverified`? |
|---|---|---|---|
| `missing` | no value obtained | no (-> `unrankable`) | no |
| `ambiguous` | two or more irreconcilable candidates, or a range | no (-> `unrankable`) | no |
| `unverified` | one value, obtained by inference/approximation/low-confidence source | no | yes |
| `verified` | one value from a structured authoritative source with adequate match confidence, or cross-validated | yes | yes |

`PublicField<T>` is defined above (`Field<T, IsoTimestamp>`). INTERNAL code uses `Field<T>` (EpochMs). Helper (INTERNAL, pure): `weakest(fields): FieldState` with order `missing < ambiguous < unverified < verified`.

## 5. Normalised listing record vs provider raw record (INTERNAL)

```ts
/** Opaque provider output. Never leaves the search adapter except into optional debug storage. */
export interface ProviderRawRecord {
  readonly provider: SearchProviderId;
  readonly ordinal: number;                       // 0-based index in the provider output
  readonly body: unknown;                         // provider JSON, untyped on purpose
}

export type SearchProviderId = 'brightdata' | 'creators_api' | 'fake';
export type Unit = 'mg' | 'g' | 'kg' | 'oz' | 'lb' | 'ml' | 'l' | 'fl_oz' | 'cup' | 'tbsp' | 'tsp' | 'pt' | 'qt' | 'gal' | 'piece';
export type MassUnit = Extract<Unit, 'mg' | 'g' | 'kg' | 'oz' | 'lb'>;
export type VolumeUnit = Extract<Unit, 'ml' | 'l' | 'fl_oz' | 'cup' | 'tbsp' | 'tsp' | 'pt' | 'qt' | 'gal'>;
export interface Quantity { readonly value: number; readonly unit: Unit } // value finite and > 0

export interface PageHint {
  readonly page: number | null;                  // 1-based, from the provider's explicit page field; null if absent or out of range
  readonly positionOnPage: number | null;        // provider's rank within the page, informational
  readonly evidence: PageEvidenceKind;           // 'provider_page_field' iff page !== null, else 'none' (single_page_request is assigned by ingest, not by the adapter)
}

export type AvailabilityState = 'in_stock' | 'out_of_stock' | 'limited' | 'unknown';

export interface ObservedOffer {
  readonly price: Field<Money>;                  // price a buyer pays for the whole offer (all packs)
  readonly listPrice: Field<Money>;              // strike-through price if present
  readonly unitPrice: Field<{ money: Money; per: Quantity }>; // listing-stated unit price, informational only
  readonly availability: AvailabilityState;
}

export interface QuantityCue {
  readonly kind: 'pack_count' | 'unit_net' | 'total_net' | 'servings' | 'piece_count';
  readonly value: number;
  readonly unit: Unit | null;
  readonly text: string;                         // the matched fragment, for audit
  readonly approximate: boolean;                 // "approx", "ca.", "about", "~"
  readonly isRange: boolean;                     // "400-500 g"
}

export interface PackagingFacts {
  readonly packCount: Field<number>;             // retail units in the offer, integer >= 1
  readonly unitNetQuantity: Field<Quantity>;     // net content of ONE retail unit
  readonly totalNetQuantity: Field<Quantity>;    // net content of the WHOLE offer when the listing states it as a total
  readonly servingsPerPackage: Field<number>;    // servings in ONE retail unit
  readonly pieceCount: Field<number>;            // individually wrapped pieces (bars, packets) in ONE retail unit
  readonly cues: readonly QuantityCue[];         // every cue found, for ambiguity detection
}

/** Provider-neutral listing. Produced by SearchProvider adapters; consumed by ingest. */
export interface AmazonProductRecord {
  readonly identity: ProductIdentity;
  readonly ordinal: number;
  readonly title: string | null;
  readonly brand: string | null;
  readonly productUrl: string | null;            // canonical https storefront URL
  readonly imageUrl: string | null;
  readonly offer: ObservedOffer;
  readonly packaging: PackagingFacts;
  readonly embeddedNutrition: NutritionFacts | null; // parsed listing nutrition panel (prototype _extract_brightdata_nutrition)
  readonly pageHint: PageHint;
}
```

Provider fields observed in the prototype cache (reported by the Overseer from a read-only look at the cached Bright Data keyword records on 2026-10-09; I did not inspect `.cache/` myself, and field semantics beyond the names remain UNVERIFIED, U17): `page_number`, `rank_on_page`, `sponsored`, `total_results`, `keyword`, `timestamp`, `input`, `domain`, `final_price`, `initial_price`, `currency`, `url`, `asin`, `name`, `brand`, `image`, `rating`, `num_ratings`, `bought_past_month`, `is_prime`, `is_subscribe_and_save`, `is_coupon`, `variations`, `delivery`, `badge`, `sold`, `is_amazon_fresh`, `is_banner_product`, `business_type`, `sponsored_video`. The adapter maps these (and nothing else) into the types above; they never appear in INTERNAL types outside `providers/search/`. Observed in the same cache: one 3-page scrape yielded 69 records for page 1 and 62 each for pages 2 and 3 (193 records), so the design budget uses ~170 unique products for 3 pages (duplicate rate UNVERIFIED).

## 6. Price observations and history (INTERNAL, projected to PUBLIC)

```ts
export interface PriceObservation {
  readonly productId: ProductId;
  readonly observedAt: EpochMs;                  // == FetchSnapshot.fetchedAt: deterministic per snapshot, so replays are idempotent
  readonly snapshotId: SnapshotId;               // internal snapshot, provenance
  readonly price: Money | null;                  // null when no price (unavailable / unparseable); then currency may be unknown
  readonly listPrice: Money | null;
  readonly unitPrice: { readonly money: Money; readonly per: Quantity } | null;
  readonly availability: AvailabilityState;
  readonly priceState: Extract<FieldState, 'missing' | 'unverified' | 'verified'>;
}
```

- Price history is the append-only set of `PriceObservation` rows (`price_observations`); the newest is denormalised onto `products.latest_*` (monotonic: an older observation never overwrites a newer one).
- `price` is the total the buyer pays for the offer. Shipping, taxes, coupons, Subscribe & Save and cart-only discounts are never included unless the listing labels them as the displayed price and the adapter records that in `priceState: 'unverified'` (v1: ignore them).
- Idempotency: primary key `(product_id, observed_at, snapshot_id)`; replays use `INSERT OR IGNORE`.

## 7. Fetch status and pagination evidence (INTERNAL, summarised in PUBLIC)

Normalised provider run status (Bright Data `starting|running|ready|failed|canceled`, verified 2026-10-09, map as shown):

```ts
export type FetchStatus = 'pending' | 'running' | 'ready' | 'failed' | 'canceled';
// 'starting' -> 'pending'; 'running' -> 'running'; 'ready' -> 'ready'; 'failed' -> 'failed'; 'canceled' -> 'canceled'.
// Any other string => treated as transient/unknown: counts as 'running' at most N times (queue-lifecycle.md section 4).

export type SnapshotStatus = 'requested' | 'triggered' | 'ready' | 'ingested' | 'failed' | 'canceled';
```

`SnapshotStatus` is the persisted state of `fetch_snapshots`: `requested` (row written BEFORE the provider call; no provider ref yet), `triggered` (provider ref stored), `ready` (provider says ready), `ingested` (all parts persisted and page states written atomically), `failed`, `canceled`.

Pagination (these names are used verbatim in queue-lifecycle.md and database-design.md):

```ts
export type PageState =
  | 'never_fetched'          // no snapshot has covered this page
  | 'fetched_with_results'   // snapshot succeeded AND >= 1 record is attributed to this page by positive evidence
  | 'fetched_empty'          // snapshot succeeded AND emptiness is positively proven (single-page request, or an explicit provider per-page signal)
  | 'failed'                 // the covering fetch failed or was canceled
  | 'incomplete'             // snapshot succeeded or partially ingested, but nothing proves this page was fetched/empty
  | 'attribution_unknown';   // snapshot succeeded, records exist that cannot be attributed, so this page cannot be claimed

/**
 * Positive page evidence.
 *  - 'provider_page_field': the record carries an explicit page number from the provider (field name in the prose below; U17/U20).
 *  - 'single_page_request': the request asked for exactly one page, so every record belongs to page 1.
 *  - 'none': no evidence.
 * The Amazon URL marker `ref=sr_<a>_<b>` is NOT evidence and has no enum value: in the prototype cache `a` was always 1 and
 * `b` a running index across all pages (observed by the Overseer, 2026-10-09). It may be logged but never decides page membership or freshness.
 */
export type PageEvidenceKind = 'provider_page_field' | 'single_page_request' | 'none';

/** Rolled-up page coverage of one search; definition below. */
export type PageCoverage = 'full' | 'partial' | 'unattributed';

export interface PaginationEvidence {
  readonly pagesRequested: number;               // 1..5
  readonly pagesAttributable: number;            // count of pages with state fetched_with_results | fetched_empty
  readonly evidenceKind: PageEvidenceKind;       // strongest kind observed across records ('none' if no record attributed)
  readonly unattributedRecordCount: number;      // search_products rows with page NULL (post-dedupe)
  readonly perPageRecordCounts: readonly number[]; // length === pagesRequested; index 0 = page 1; attributed rows, POST-dedupe (first position wins)
  readonly fetchedAt: EpochMs;
  readonly snapshotRef: SnapshotId;
}

export interface PageFetchState {
  readonly searchId: SearchId;
  readonly page: number;
  readonly state: PageState;
  readonly recordCount: number;                  // post-dedupe attributed rows for this page
  readonly evidenceKind: PageEvidenceKind;
  readonly fetchedAt: EpochMs | null;            // null unless state is fetched_with_results | fetched_empty
  readonly expiresAt: EpochMs | null;            // fetchedAt + searchList.freshMs, or + emptyPageFreshMs for fetched_empty
  readonly snapshotRef: SnapshotId | null;
}
```

Counting convention: every stored count is POST-dedupe, i.e. a count of `search_products` rows (first position wins): `perPageRecordCounts`, `page_fetch_state.record_count`, `fetch_snapshots.record_count`, `unattributed_count` and `searches.products_total`. They are recomputed at finalize from `search_products` (`SELECT page, COUNT(*) ... GROUP BY page`), so no cross-part counters exist and a replayed finalize yields identical numbers. The provider's raw record count (pre-dedupe) and the number of dropped non-object entries are logged per part (`ingest_part` event) and not stored. Provider-proven empty pages (rule R6) are reported by the adapter on the final part (`hasMore = false`) and stored in `fetch_snapshots.proven_empty_pages` (idempotent overwrite).

`PageCoverage` rule (computed once at finalize, stored in `searches.page_coverage`):

| Value | Condition |
|---|---|
| `full` | every page 1..`pagesRequested` is `fetched_with_results` or `fetched_empty` |
| `unattributed` | every page is `attribution_unknown` (no record could be attributed) |
| `partial` | anything else (at least one page `incomplete`, `failed` or `attribution_unknown`, or a mix) |

Derivation rules (pure function `derivePageStates(input): { pages: PageFetchState[]; evidence: PaginationEvidence | null; coverage: PageCoverage }`). `evidence` is `null` exactly for R7 and R8: `PaginationEvidence` is per completed snapshot fetch (it carries a non-null `fetchedAt` and `snapshotRef`) and R7/R8 prove nothing, so no evidence is invented; persistence writes the page rows with `evidence_kind = 'none'` (H9) and `fetch_snapshots.evidence_kind` NULL/`none`. R8 pages keep their persisted row counts in `PageFetchState.recordCount` (they may be > 0) but are `incomplete` and never fresh or attributable:

| # | Situation | Resulting page states |
|---|---|---|
| R1 | `pagesRequested = 1`, snapshot `ready`, >= 1 record | page 1 `fetched_with_results`, evidence `single_page_request`, all records attributed to page 1 (the provider page field is ignored) |
| R2 | `pagesRequested = 1`, snapshot `ready`, 0 records | page 1 `fetched_empty`, evidence `single_page_request`, expires after `emptyPageFreshMs` |
| R3 | `pagesRequested = N > 1`, every stored record has `page` in 1..N from the provider page field | pages with >= 1 attributed row: `fetched_with_results`. A page with 0 rows and `unattributedRecordCount = 0`: `incomplete` (absence of records proves nothing about whether the page was fetched or is empty) |
| R4 | N > 1, some rows attributed, some not (`page` missing or outside 1..N) | attributed pages as R3; unattributed rows stored with `page = NULL, attribution = 'none'`; every page with 0 attributed rows is `attribution_unknown` (the missing rows may be among the unattributed) |
| R5 | N > 1, no row attributable | ALL pages `attribution_unknown`; coverage `unattributed` |
| R6 | the provider supplies an explicit per-page or total-results signal proving a page empty (whether any such signal exists is UNVERIFIED, U20); the adapter lists it in `emptyPages` | that page `fetched_empty`, evidence `provider_page_field`; without such a signal R6 never fires |
| R7 | job failed/canceled/deadline before ingest began | all pages `failed` |
| R8 | job failed after >= 1 ingest part persisted but before finalize | all pages `incomplete` |
| R9 | no search/snapshot yet | `never_fetched` (synthesised by the API; no rows) |

Empty multi-page snapshots and emptiness proof: an empty page produces no records, so with `pagesRequested > 1` and no per-page signal, pages with no rows are NEVER `fetched_empty`; they are `incomplete` (all rows attributed) or `attribution_unknown` (some rows unattributed). `fetched_empty` arises only from a single-page request (R2) or an explicit provider signal (R6). A multi-page snapshot with zero rows therefore has pages `incomplete`, coverage `partial`, `products_total = 0`, status `partial`, and is cached only for the short negative-cache window (section 12, rule SX).

Invariants:

- A page is *fresh* only if `state IN ('fetched_with_results','fetched_empty')` AND `now < expiresAt`. `attribution_unknown`, `incomplete`, `failed`, `never_fetched` are never fresh.
- A multi-page request being submitted never proves a page was fetched.
- Deliberate improvement over the prototype: `_save_snapshot` folded un-attributable records onto page 1 and `_page_fetched_at` treated any snapshot with `pages_to_search >= p` as proving freshness of page p, so pages 2..N looked fresh and empty. Here unattributed records are stored with `page = NULL` and can never make pages 2..N fresh or "empty". Preserved from the prototype: a failed or rolled-back fetch leaves pages stale; a successful empty single-page fetch is fresh (with a shorter TTL); a forced refresh is always possible (admin only in the public deployment).
- Serving rule (avoids repeat scrapes when attribution is unavailable): a finished search for `searchKey = (marketplace, normalizedQuery, pagesRequested)` is returned from cache while its list is `fresh` (effective window, section 12 rule SX) regardless of `PageCoverage`; coverage is *disclosed* (`SearchSummary.pageCoverage`, `pages[]`), not used to force a re-scrape. v1 does not implement superset reuse (see open decisions).
- `PaginationEvidence` is derived and persisted once per snapshot (`fetch_snapshots.evidence_kind`, `record_count`, `unattributed_count`, plus `page_fetch_state` rows).

Attribution extraction (adapter-side, replaces `_infer_page`): the provider page field only. Observed record field: `page_number` (U20: whether it is always present is unverified). The prototype also accepted `page`, `page_num`, `search_page`; the adapter keeps those aliases as additional provider page fields (integer >= 1, `provider_page_field`) but nothing else. `rank_on_page` fills `positionOnPage`. A page greater than `pagesRequested` is unattributed. A single-page request attributes every record to page 1 with `single_page_request`. The prototype's URL-marker fallback (`ref=sr_<page>_<pos>`) is dropped: it never carried a page number (prototype defect PD15, architecture.md section 13.1), so in the prototype every record without an explicit page field was attributed to page 1 or folded there.

## 8. Nutrition facts and matches (SHARED shapes, INTERNAL persistence)

Full semantics, formulas and rules: [nutrition-normalization.md](nutrition-normalization.md).

```ts
export type NutrientBasisKind = 'per_serving' | 'per_100g' | 'per_100ml' | 'per_package';

export interface ServingSize {
  readonly quantity: Quantity | null;            // mass or volume of one serving; null if the source gives only household text
  readonly householdText: string | null;         // e.g. "1 scoop (31 g)", "1 bar"
  readonly piecesPerServing: number | null;      // e.g. 1 for "1 bar"
}

export type NutrientBasis =
  | { readonly kind: 'per_100g' }
  | { readonly kind: 'per_100ml' }
  | { readonly kind: 'per_serving'; readonly serving: ServingSize }
  | { readonly kind: 'per_package' };            // ONE retail unit (not the whole multipack)

export interface NutrientAmounts {
  readonly proteinG: number | null;              // null = missing (never 0 for missing)
  readonly caloriesKcal: number | null;
  readonly fatG: number | null;
  readonly carbsG: number | null;
  readonly fiberG: number | null;
  readonly sugarG: number | null;
  readonly sodiumMg: number | null;
}

/** All amounts in one NutritionFacts share ONE basis. A source with mixed bases is split or rejected (never merged). */
export interface NutritionFacts {
  readonly nutritionId: NutritionId;
  readonly source: NutritionSource;
  readonly sourceRef: string;                    // 'fdcId' string, OFF barcode, or productId for listing_embedded
  readonly basisIssue: 'mixed' | 'unknown' | null; // non-null => basis is null
  readonly basis: NutrientBasis | null;
  readonly amounts: NutrientAmounts;
  readonly servingsPerPackage: number | null;    // only when the source states it (listing panels); USDA/OFF do not
  readonly name: string | null;
  readonly brand: string | null;
  readonly gtin: Gtin14 | null;
  readonly fetchedAt: EpochMs;
  readonly expiresAt: EpochMs;
}

export type MatchMethod = 'listing_embedded' | 'barcode_exact' | 'fuzzy_title_brand' | 'label_extraction';
export type MatchConfidence = 'verified' | 'high' | 'medium' | 'low';

export interface ProductNutritionMatch {
  readonly productId: ProductId;
  readonly nutritionId: NutritionId;
  readonly source: NutritionSource;
  readonly method: MatchMethod;
  readonly score: number;                        // 0..100, prototype _candidate_score scale; 100 for barcode_exact and listing_embedded
  readonly confidence: MatchConfidence;
  readonly verified: boolean;                    // === (confidence === 'verified')
  readonly matchedName: string | null;
  readonly matchedBrand: string | null;
  readonly matcherVersion: string;               // bump when scoring changes; forces re-evaluation
  readonly matchedAt: EpochMs;
  readonly expiresAt: EpochMs;
}

export type NutritionLookupStatus = 'in_progress' | 'retry_wait' | 'matched' | 'no_match' | 'failed';
```

`NutritionLookupStatus` replaces the prototype's `matched|no_match|error`. A product with no `nutrition_lookups` row is "not yet claimed" (pending); rows are created when a consumer claims the product, so there is no `queued` value. `failed`: `failed` is the terminal-for-now error state after bounded retries; `no_match` and `failed` are re-tried later by schedule (`nutrition_lookups.next_attempt_at`), never "permanent" as in the prototype's `already_processed`.

Confidence tiers (thresholds are initial values to be calibrated on the labelled fixture set in milestone M2; UNVERIFIED tuning). The mapping is total: every input combination yields exactly one tier.

| Tier | Rule |
|---|---|
| `verified` | `barcode_exact` only: the product's normalised GTIN-14 equals the candidate's. Nothing else is ever `verified` (a `label_extraction` is never `verified`; its fields become `verified` only through human or barcode-bound confirmation) |
| `high` | (a) `fuzzy_title_brand` with score >= 90 AND brand present on both sides with brand similarity >= 85 AND no pack-size conflict AND no unresolved size-range ambiguity (a stated size range such as '3-5 lb' on one side while the other side states a different size or range: caps at `medium`, recorded as `cappedBySizeAmbiguity`); or (b) `listing_embedded` with an identified basis whose record does not list variations; or (c) `label_extraction` with `extractionConfidence >= 0.9`, a stated basis, an image belonging to the same listing and no field confidence below 0.8 (provider-budget.md section 15) |
| `medium` | (a) `fuzzy_title_brand` with score >= 80 that is not `high` (this includes score >= 90 with brand similarity < 85, a missing brand on one side, or a pack-size conflict; e.g. title 100 and brand 60 give 0.82 x 100 + 0.18 x 60 = 92.8 -> `medium`); or (b) `listing_embedded` when the record lists variations (observed field `variations`); or (c) `label_extraction` below the `high` thresholds but with extraction confidence >= 0.7 |
| `low` | `fuzzy_title_brand` with 72 <= score < 80 (72 = prototype `min_match_score`), regardless of brand or pack conflicts; or `label_extraction` with extraction confidence < 0.7 |
| none | score < 72: no match stored, lookup ends `no_match` |

Why `listing_embedded` is not `verified`: the panel is the seller's own label text, it may belong to another variant of a multi-variant listing, and the prototype's automatic 100/"matched" treated it as ground truth. It is at most `high` (so it can still reach `ranked` when every other gating input is verified) and `medium` when the record lists variations.

## 9. Jobs, search lifecycle, stages (INTERNAL + PUBLIC)

```ts
// INTERNAL (jobs table)
export type JobType = 'search_fetch';
export type JobStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled';
export type JobStage = 'trigger' | 'poll' | 'ingest' | 'finalize';

export type JobFailureCode =
  | 'trigger_rejected'            // provider 4xx (auth, validation): permanent
  | 'trigger_retries_exhausted'   // HTTP 429 (provably not accepted) after maxTriggerAttempts
  | 'trigger_outcome_unknown'     // timeout, network error, 5xx, or crash between the provider call and storing the provider ref
  | 'snapshot_failed'
  | 'snapshot_canceled'
  | 'snapshot_deadline_exceeded'
  | 'download_failed'
  | 'payload_invalid'
  | 'ingest_failed'
  | 'search_capacity_reached'     // ledger refused the reservation, scraping disabled/tripped, or period-boundary guard (provider-budget.md)
  | 'provider_disabled'           // F1 hold, live gate closed while a started run holds its snapshot ref and reservation (operational, not a failure of the provider), added by migration 0002
  | 'canceled_by_admin'
  | 'internal_error';

export interface SearchJob {
  readonly jobId: JobId;
  readonly type: JobType;
  readonly searchId: SearchId;
  readonly idempotencyKey: IdempotencyKey;       // 'search_fetch:<searchId>' (UNIQUE)
  readonly status: JobStatus;
  readonly stage: JobStage;
  readonly attempts: number;                     // total consumer executions (lease claims)
  readonly maxAttempts: number;                  // 60; arithmetic in queue-lifecycle.md section 4.3
  readonly stageAttempts: number;                // consecutive failures in the current stage
  readonly resendCount: number;                  // sweeper re-sends; > 5 fails the job
  readonly triggerAttempts: number;              // trigger tries (HTTP 429 retries), <= maxTriggerAttempts
  readonly pollCount: number;
  readonly snapshotId: SnapshotId | null;
  readonly leaseUntil: EpochMs | null;
  readonly nextAttemptAt: EpochMs | null;
  readonly wakeAt: EpochMs | null;               // sweeper index: running = leaseUntil; waiting = nextAttemptAt + SWEEP_GRACE_MS (120 s); queued = createdAt/enqueue time + SWEEP_GRACE_MS; terminal = null
  readonly deadlineAt: EpochMs;
  readonly enqueuedAt: EpochMs | null;           // last successful queue send (null until sent)
  readonly lastError: { readonly code: JobFailureCode; readonly message: string; readonly at: EpochMs } | null; // message sanitised, <= 300 chars
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly finishedAt: EpochMs | null;
}
```

Job state machine (transitions are compare-and-set updates, see queue-lifecycle.md section 12):

```
              claim                    schedule next poll / part
 queued ───────────────► running ──────────────────────────────► waiting
   ▲                        │  ▲                                    │
   │ sweeper re-enqueue     │  └────────── claim (message due) ─────┘
   │ (lease expired)        │
   └────────────────────────┤
                            ├── stage finalize ok ───────► succeeded
                            ├── permanent error / attempts or deadline exhausted ──► failed
                            └── admin cancel / provider canceled ──────────────────► canceled
```

```ts
// PUBLIC
export type SearchStatus = 'queued' | 'fetching' | 'enriching' | 'complete' | 'partial' | 'failed';
export type StageStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
export type SearchFailureCode = 'upstream_failed' | 'upstream_timeout' | 'search_capacity_reached' | 'canceled' | 'internal_error';

// Provider budget enums (SHARED values; authoritative rules in provider-budget.md)
export type CapacityReason = 'allowance_exhausted' | 'headroom_reserved' | 'scraping_disabled' | 'period_boundary' | 'low_demand';
export type UsageUnit = 'delivered_record' | 'request';
export type BudgetPeriodKind = 'month' | 'day';
export type LedgerEntryKind = 'reservation' | 'seed' | 'manual_adjustment' | 'boundary_shadow';
export type RuntimeFlagName = 'scraping_enabled' | 'external_trip';   // runtime_flags.flag; external_trip survives period rollover
export type LedgerEntryState = 'reserved' | 'reconciled' | 'released' | 'uncertain_held' | 'expired_unresolved';
// 'low_demand' is used only as a stale-serve reason: a stale list was served because its demand threshold was not met (provider-budget.md section 8.3).
```

`SearchStatus` derivation. This section is the single definition; database-design.md (H9, H14 `CASE` expressions) and queue-lifecycle.md (sections 6 to 8) apply it verbatim.

Definitions: a product is *nutrition-pending* when it has no `nutrition_lookups` row, or its row is `in_progress` or `retry_wait`; otherwise (`matched`, `no_match`, `failed`) it is *nutrition-settled* (`failed` is settled-for-now and is retried by schedule). `pending` = number of nutrition-pending products of the search. `page_coverage` is defined in section 7.

| `SearchStatus` | Written when | Terminal | Results visible |
|---|---|---|---|
| `queued` | search + job created, trigger not yet confirmed | no | only `previous_search` results if any |
| `fetching` | trigger accepted (provider ref stored); job in `poll`/`ingest` | no | only `previous_search` results if any |
| `enriching` | `finalize` done and `products_total > 0` and `pending > 0` | no | yes: listing + partial rankings (`nutrition_pending` for unsettled) |
| `complete` | job `succeeded` AND `pending = 0` AND `page_coverage = 'full'` | yes (may still re-materialise) | yes |
| `partial` | job `succeeded` AND either (a) `pending = 0` but `page_coverage <> 'full'` (some requested page is `incomplete`, `attribution_unknown` or `failed`), or (b) the nutrition deadline passed with `pending > 0` | yes | yes |
| `failed` | job `failed`/`canceled` and no usable listing was persisted | yes | none of its own, and NO `previous_search` blob (the previous list is attached only while `queued`/`fetching`, section 14 GET semantics and database-design.md H5); a client that wants the older list reads the cached key through `POST /api/searches` (cooldown serves the previous finished search with its own freshness labels) |

Transition rules:

1. `finalize` sets `enriching` when `products_total > 0`. If `products_total = 0`, it sets `complete` when `page_coverage = 'full'` (single-page empty, rule R2) else `partial`; `nutrition_stage = 'skipped'`.
2. Each nutrition consumer step re-evaluates: `pending = 0` -> `complete` if `page_coverage = 'full'` else `partial`.
3. The sweeper sets `partial` when `nutrition_deadline_at < now` and `pending > 0`.
4. A `partial` search upgrades to `complete` only when `pending` reaches 0 AND `page_coverage = 'full'`. Coverage is fixed at finalize, so a search that is `partial` because of page coverage never upgrades: it is final, the ledger gate and freshness window govern any refresh.
5. `failed` is never overwritten by later events.

Stage status exposed to the frontend: `progress.listing: StageStatus` (`pending` while `queued`, `running` while `fetching`, `done` at `enriching`+, `failed` on `failed`) and `progress.nutrition: StageStatus` (`pending` until finalize, `running` while `enriching`, `done` when `pending = 0` (statuses `complete` and `partial`-by-coverage), `running` for `partial`-by-deadline until late lookups finish, `failed` never (it degrades to `partial`), `skipped` when `productsTotal = 0`).

## 10. Queue messages (INTERNAL)

Messages carry ids and keys only, never payloads (128 KB message limit, verified 2026-10-09; see queue-lifecycle.md).

```ts
export type QueueMessageType = 'search.advance' | 'nutrition.lookup';

export interface MessageBase {
  readonly v: 1;
  readonly messageId: string;                    // random, for log correlation
  readonly idempotencyKey: IdempotencyKey;       // validated on receipt (must equal the format below, else poison) and logged; state in D1 is authoritative
  readonly enqueuedAt: EpochMs;
  readonly origin: 'api' | 'consumer' | 'sweeper';
  readonly traceId: string;
  readonly resend: number;                       // jobs.resend_count at send time (search.advance); 0 for nutrition; bounded
}

/**
 * SEARCH_QUEUE. ONE logical message per job. It is re-delivered with message.retry({ delaySeconds }) for every
 * poll and every ingest part, so its body never changes. `stage` records the stage at enqueue time for diagnostics only;
 * the authority for "what to do now" is the jobs row returned by the lease claim (queue-lifecycle.md section 12).
 */
export interface SearchAdvanceMessage extends MessageBase {
  readonly type: 'search.advance';
  readonly jobId: JobId;
  readonly searchId: SearchId;
  readonly stage: JobStage;
}

/** NUTRITION_QUEUE. 1..NUTRITION_BATCH_SIZE products per message (default 5). */
export interface NutritionLookupMessage extends MessageBase {
  readonly type: 'nutrition.lookup';
  readonly searchId: SearchId | null;            // originating search (for progress); null when sent by the sweeper
  readonly productIds: readonly ProductId[];     // 1..5, unique
  readonly round: number;                        // nutrition_lookups.round the sender observed
}

export type QueueMessage = SearchAdvanceMessage | NutritionLookupMessage;

/** Consumer-side delivery metadata (not in the body). */
export interface DeliveryContext {
  readonly deliveryAttempt: number;              // from the queue runtime (message.attempts); UNVERIFIED property name (U9)
  readonly maxDeliveries: number;                // consumer max_retries + 1 as configured
  readonly now: EpochMs;
}
```

Idempotency keys (string formats; the authoritative "already done" check is the D1 state, never the key alone):

| Message | `idempotencyKey` | Recorded in | "Already done" detection |
|---|---|---|---|
| `search.advance` | `search.advance:<jobId>` (the sweeper's re-send reuses it; `resend` counts re-sends) | `jobs.status`, `jobs.stage`, `jobs.lease_until`, `jobs.next_attempt_at`, `fetch_snapshots.records_ingested` | the lease claim (queue-lifecycle.md section 12, SQL H6 in database-design.md) returns no row: job terminal, lease held by another consumer, not yet due, or past its deadline. Ingest progress is a RECORD OFFSET, guarded by `UPDATE fetch_snapshots SET records_ingested = records_ingested + ?n ... WHERE records_ingested = ?expected` (not a part index, so a changed part size cannot corrupt it) |
| `nutrition.lookup` | `nutrition.lookup:<searchId or 'sweep'>:<batchIndex>:<round>` | `nutrition_lookups` row per product (`status`, `round`, `lease_until`, `next_attempt_at`) | per product: the claim statement (H11) does not return it: status `matched`/`no_match`/`failed` and not due, `retry_wait` not yet due, or another lease active |

## 11. Ranking types (PUBLIC)

```ts
export type RankStatus = 'ranked' | 'ranked_unverified' | 'unrankable';

export type UnrankableReason =
  | 'price_missing' | 'price_invalid' | 'price_expired' | 'currency_mismatch' | 'unavailable'
  | 'identity_unreliable'
  | 'nutrition_pending' | 'nutrition_not_found' | 'nutrition_lookup_failed' | 'low_confidence_match'
  | 'protein_missing' | 'protein_zero'
  | 'basis_unknown' | 'basis_mixed'
  | 'serving_size_missing' | 'servings_per_package_missing' | 'servings_count_conflict'
  | 'net_quantity_missing' | 'net_quantity_ambiguous' | 'unit_unsupported' | 'volume_density_required'
  | 'multipack_ambiguous' | 'implausible_value';

export type UnverifiedReason =
  | 'match_confidence_medium' | 'quantity_inferred' | 'quantity_approximate' | 'pack_count_inferred'
  | 'servings_inferred' | 'currency_assumed' | 'price_unverified' | 'identity_not_asin' | 'unit_scope_unconfirmed' | 'label_extracted';

// Mapping from Field `UnverifiedWhy` to the public reason (total; ranked_unverified never has an empty reason list):
//   text_parse (net quantity)        -> quantity_inferred
//   text_parse (pack count)          -> pack_count_inferred
//   text_parse / derived (servings)  -> servings_inferred
//   approximate                      -> quantity_approximate
//   low_match_confidence             -> match_confidence_medium
//   assumed_default (currency)       -> currency_assumed        (assumed_default for packCount = 1 is exempt, nutrition-normalization.md M5)
//   unconfirmed_unit_scope           -> unit_scope_unconfirmed  (item-weight Q2, USDA label cross-check disagreement)
//   extracted_from_image             -> label_extracted         (future label_extraction without human/barcode confirmation)
// plus: price state 'unverified' -> price_unverified; identity kind url|raw -> identity_not_asin.

export type RankWarning = 'price_stale' | 'nutrition_stale' | 'page_attribution_unknown';

export interface UnrankableReasonDetail {
  readonly code: UnrankableReason;
  readonly message: string;                      // human text, English, no provider terms
}

export interface ProductSummary {
  readonly productId: ProductId;
  readonly marketplace: Marketplace;
  readonly asin: Asin | null;
  readonly identityConfidence: IdentityConfidence;
  readonly title: string | null;
  readonly brand: string | null;
  readonly imageUrl: string | null;
  readonly productUrl: string | null;
  readonly page: number | null;                  // null when attribution unknown
  readonly position: number;                     // 1-based position in the search listing
}

export interface PriceView {
  readonly amountMinor: number | null;
  readonly currency: CurrencyCode | null;
  readonly listPriceMinor: number | null;
  readonly availability: AvailabilityState;
  readonly state: Extract<FieldState, 'missing' | 'unverified' | 'verified'>;
  readonly observedAt: IsoTimestamp | null;
  readonly freshness: FreshnessState | null;
}

export interface NutritionView {
  readonly source: NutritionSource;
  readonly sourceRef: string | null;
  readonly method: MatchMethod;
  readonly matchConfidence: MatchConfidence;
  readonly matchScore: number;
  readonly verified: boolean;                    // only true for matchConfidence === 'verified'
  readonly matchedName: string | null;
  readonly basis: NutrientBasisKind | null;
  readonly proteinGPerBasis: number | null;
  readonly servingSizeText: string | null;
  readonly freshness: FreshnessState;
}

export type ComputationFormula =
  | 'per_100g_x_net_mass' | 'per_100ml_x_net_volume' | 'per_serving_x_servings' | 'per_package_x_units';

export interface ProteinComputationView {
  readonly formula: ComputationFormula;
  readonly proteinGPerBasis: number;
  readonly netQuantityG: number | null;          // total net mass used (formula per_100g_x_net_mass)
  readonly netQuantityMl: number | null;         // total net volume used (formula per_100ml_x_net_volume)
  readonly servingsTotal: number | null;         // servings per package x pack count
  readonly packCount: number;
  readonly packCountState: FieldState;
  readonly quantityState: FieldState;            // weakest of the quantity inputs
  readonly notes: readonly string[];             // e.g. "servings cross-checked against net weight (29.26 vs 29)"
}

export interface ProteinMetrics {
  readonly totalProteinG: number;                // round to 1 decimal for display only
  readonly proteinPerDollar: number;             // totalProteinG / (price major units); API rounds to 3 decimals
  readonly costPerGramProteinMinor: number;      // minor units per gram of protein; a rate, NOT a Money value (may be fractional)
  readonly productGramsPerDollar: number | null; // net product grams per dollar; null if no net mass
}

// Verification labels, computed by the serialiser (never by the client). They say what is verified about the inputs;
// they are NOT a verified ranking on their own. Derivation:
//   nutrition:   NutritionView.verified (false when nutrition is null)
//   quantities:  computation.quantityState === 'verified' AND computation.packCountState === 'verified'
//                (quantityState is the weakest quantity input: serving size, servings per package, net quantity); false when there is no computation
//   price:       PriceView.state === 'verified'
//   ranking:     rankStatus === 'ranked'
//   allVerified: nutrition && quantities && price && ranking && product.asin !== null
// Invariants: allVerified === true implies the other four are true and rankStatus === 'ranked';
// ranked_unverified and unrankable items always have ranking === false and allVerified === false;
// nutrition may be true while ranking is false.
export interface ItemVerification {
  readonly nutrition: boolean;   // === NutritionView.verified (match confidence 'verified'); says nothing about the ranking
  readonly quantities: boolean;  // serving size, servings per package and net package quantity all have state 'verified' (none inferred from a title)
  readonly price: boolean;       // the price observation used is verified (not missing, ambiguous or unverified)
  readonly ranking: boolean;     // === (rankStatus === 'ranked'): every gating input met the ranked bar (a 'high' match counts)
  readonly allVerified: boolean; // nutrition && quantities && price && ranking && identity is an ASIN
}

export interface RankedItemBase {
  readonly productId: ProductId;
  readonly product: ProductSummary;
  readonly price: PriceView;
  readonly nutrition: NutritionView | null;
  readonly warnings: readonly RankWarning[];
  readonly verification: ItemVerification;      // see ItemVerification; frontend labels in nutrition-normalization.md section 9.1
}
export interface RankedItem extends RankedItemBase {
  readonly rankStatus: 'ranked';
  readonly rank: number;                         // 1-based, dense within `ranked`
  readonly metrics: ProteinMetrics;
  readonly computation: ProteinComputationView;
}
export interface RankedUnverifiedItem extends RankedItemBase {
  readonly rankStatus: 'ranked_unverified';
  readonly rank: number;                         // 1-based within `rankedUnverified` ONLY; never comparable with `ranked`
  readonly metrics: ProteinMetrics;
  readonly computation: ProteinComputationView;
  readonly unverifiedReasons: readonly UnverifiedReason[]; // non-empty
}
export interface UnrankableItem extends RankedItemBase {
  readonly rankStatus: 'unrankable';
  readonly reasons: readonly UnrankableReasonDetail[];    // non-empty, ordered by priority (see nutrition-normalization.md section 9)
}
export type AnyRankedItem = RankedItem | RankedUnverifiedItem | UnrankableItem;

export interface RankedSearchResult {
  readonly searchId: SearchId;                   // the search these results belong to
  readonly sourceSearchId: SearchId;             // equals searchId unless servedFrom === 'previous_search'
  readonly servedFrom: 'this_search' | 'previous_search';
  readonly staleReason: CapacityReason | null;     // why a stale/expired list was served instead of refreshed (allowance_exhausted, headroom_reserved, scraping_disabled, low_demand); null when none
  readonly rankingVersion: string;               // e.g. 'r1'; bump when formulas change
  readonly computedAt: IsoTimestamp;
  readonly asOf: IsoTimestamp;                   // snapshot time of the listing
  readonly freshness: FreshnessInfo;
  readonly counts: { readonly ranked: number; readonly rankedUnverified: number; readonly unrankable: number; readonly total: number };
  readonly ranked: readonly RankedItem[];
  readonly rankedUnverified: readonly RankedUnverifiedItem[];
  readonly unrankable: readonly UnrankableItem[];
}
```

Ordering: `ranked` and `rankedUnverified` sorted by `proteinPerDollar` desc, then `price.amountMinor` asc, then `totalProteinG` desc, then `productId` asc (deterministic; the prototype's sort had no tie-break). `unrankable` is ordered by listing `position`. Clients must present `rankedUnverified` visibly separate from `ranked` and must not call its items "verified".

Internal ranking function (pure; no I/O):

```ts
// INTERNAL: domain/ranking.ts
/** Decoded row of `products` (database-design.md section 3.1); packaging_json is parsed into PackagingFacts. */
export interface StoredProduct {
  readonly identity: ProductIdentity;
  readonly title: string | null;
  readonly brand: string | null;
  readonly productUrl: string | null;
  readonly imageUrl: string | null;
  readonly metadataFetchedAt: EpochMs;
}
export interface RankingInputItem {
  readonly product: StoredProduct;               // row shape from database-design.md
  readonly membership: { readonly position: number; readonly page: number | null; readonly attribution: PageEvidenceKind };
  readonly packaging: PackagingFacts;
  readonly price: Field<Money>;
  readonly availability: AvailabilityState;
  readonly priceObservedAt: EpochMs | null;
  readonly match: ProductNutritionMatch | null;
  readonly facts: NutritionFacts | null;
  readonly lookup: NutritionLookupStatus | null;
}
export function rankSearch(items: readonly RankingInputItem[], ctx: { now: EpochMs; policy: FreshnessPolicy; expectedCurrency: CurrencyCode; rankingVersion: string; asOf: EpochMs }): MaterialisedResult;
```

### 11.1 Materialised result and read-time freshness

The blob stored in `search_results.payload_json` must not freeze time-dependent judgements (a result computed at hour 0 and read at hour 60 must not say "fresh"). So the blob is INTERNAL, uses epoch milliseconds, and carries the observation times needed to classify freshness at read time. The API serialiser applies `now`.

```ts
// INTERNAL: stored form. No FreshnessState, no IsoTimestamp, no price_stale / nutrition_stale warnings.
export type RankOutcome =
  | { readonly rankStatus: 'ranked'; readonly metrics: ProteinMetrics; readonly computation: ProteinComputationView }
  | { readonly rankStatus: 'ranked_unverified'; readonly metrics: ProteinMetrics; readonly computation: ProteinComputationView; readonly unverifiedReasons: readonly UnverifiedReason[] }
  | { readonly rankStatus: 'unrankable'; readonly reasons: readonly UnrankableReasonDetail[] };

export interface MaterialisedItem {
  readonly productId: ProductId;
  readonly product: ProductSummary;
  readonly price: Omit<PriceView, 'observedAt' | 'freshness'> & { readonly observedAt: EpochMs | null };
  readonly nutrition: (Omit<NutritionView, 'freshness'> & { readonly matchedAt: EpochMs; readonly expiresAt: EpochMs }) | null;
  readonly outcome: RankOutcome;               // computed with the inputs at computedAt
  readonly pageAttributionUnknown: boolean;
}

export interface MaterialisedResult {
  readonly rankingVersion: string;
  readonly computedAt: EpochMs;
  readonly asOf: EpochMs;                      // snapshot fetchedAt of the listing (== searches.as_of)
  readonly items: readonly MaterialisedItem[]; // listing order; sections and ranks are rebuilt at read time
}

/**
 * Pure serialiser in the API layer. Steps, in order:
 *  1. classify price freshness per item from price.observedAt against policy.offerPrice;
 *  2. an item whose price is `expired` and whose outcome is ranked / ranked_unverified is demoted to
 *     unrankable (reason price_expired) -- the same rule the ranker applies, so write-time and read-time agree;
 *  3. attach warnings: price_stale (price stale), nutrition_stale (now > matchedAt + nutritionMatched.freshMs),
 *     page_attribution_unknown;
 *  4. classify nutrition freshness from matchedAt/expiresAt against policy.nutritionMatched;
 *  5. rebuild sections, sort on UNROUNDED metrics (ordering below), renumber `rank`, recompute counts, then apply the display
 *     rounding of nutrition-normalization.md section 8 to `metrics` (`rank` is authoritative: clients never re-sort on displayed numbers);
 *  6. compute search-level `freshness` from `asOf` with the effective window of rule SX (section 12);
 *  7. convert every EpochMs to IsoTimestamp.
 */
export function toPublicResult(m: MaterialisedResult, ctx: {
  now: EpochMs; policy: FreshnessPolicy; searchId: SearchId; sourceSearchId: SearchId;
  servedFrom: 'this_search' | 'previous_search'; effectiveSearchWindow: FreshnessWindow;
  staleReason?: CapacityReason | null;   // why no refresh happened (decideRefresh); default null; independent of freshness.state
}): RankedSearchResult;
```

Consistency rule: search-level and item-level freshness are derived by the same `classifyFreshness` on observation times with the policy windows (`offerPrice` and `searchList` are both 7 d / 90 d by default, section 12 table); because the search `asOf` is the snapshot time and an item's `priceObservedAt` is never older than the snapshot that listed it, an item can be fresher than the list (shared product refreshed elsewhere) but never staler, except when the product was listed without a price (then it is `unrankable: price_missing` regardless). `RankedSearchResult.computedAt` is the materialisation time, informational only.

## 12. Freshness and expiry policy (SHARED types, INTERNAL policy values)

```ts
export type FreshnessState = 'fresh' | 'stale' | 'expired';

export interface FreshnessWindow {
  readonly freshMs: number;                      // age <= freshMs  => 'fresh'
  readonly staleMs: number;                      // age <= staleMs  => 'stale'; otherwise 'expired'
}
export interface NegativeLookupPolicy {
  readonly baseRetryMs: number;                  // first retry delay after no_match
  readonly backoffFactor: number;
  readonly maxRetryMs: number;
}
export interface FreshnessPolicy {
  readonly searchList: FreshnessWindow;
  readonly offerPrice: FreshnessWindow;
  readonly productMetadata: FreshnessWindow;
  readonly nutritionMatched: FreshnessWindow;
  readonly nutritionNoMatch: NegativeLookupPolicy;
  readonly nutritionFailedRetryMs: number;
  readonly maxLookupRounds: number;              // failed rounds before a product is treated like no_match (28-day cadence)
  readonly emptyPageFreshMs: number;             // fresh window for a fetched_empty page and for an empty search (rule SX)
}

export interface FreshnessInfo {                 // PUBLIC
  readonly state: FreshnessState;
  readonly asOf: IsoTimestamp;                   // when the data was observed
  readonly staleAt: IsoTimestamp;                // asOf + freshMs
  readonly expiresAt: IsoTimestamp;              // asOf + staleMs
}

const H = 3_600_000, D = 86_400_000;
export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = {
  searchList:       { freshMs: 7 * D,  staleMs: 90 * D },    // aggressive caching: a scrape spends ~69 of 4,500 usable records (provider-budget.md)
  offerPrice:       { freshMs: 7 * D,  staleMs: 90 * D },
  productMetadata:  { freshMs: 30 * D, staleMs: 180 * D },
  nutritionMatched: { freshMs: 90 * D, staleMs: 180 * D },
  nutritionNoMatch: { baseRetryMs: 7 * D, backoffFactor: 2, maxRetryMs: 28 * D },
  nutritionFailedRetryMs: 24 * H,
  maxLookupRounds: 5,
  emptyPageFreshMs: 24 * H,
};

/** Rule SX: effective search window. Empty results are cached shortly. */
export function effectiveSearchWindow(p: FreshnessPolicy, search: { productsTotal: number; anyPageFetchedEmpty: boolean }): FreshnessWindow {
  return search.productsTotal === 0 || search.anyPageFetchedEmpty
    ? { freshMs: Math.min(p.searchList.freshMs, p.emptyPageFreshMs), staleMs: Math.min(p.searchList.staleMs, 2 * p.emptyPageFreshMs) }
    : p.searchList;
}
export function classifyFreshness(asOf: EpochMs, now: EpochMs, w: FreshnessWindow): FreshnessState;
```

| Data | fresh | stale (served, revalidated) | expired | Rationale |
|---|---|---|---|---|
| Search result list (membership and order) | <= 7 d | 7 d to 90 d | > 90 d | MVP budget: 5,000 delivered records per month (~65 cold 1-page searches), so results live for days. 168 h equals the prototype default (`ttl_hours=168.0`). Stale lists are served labelled and refreshed only under the demand/headroom rule of provider-budget.md section 8.3; expired lists (> 90 d) are still served, labelled `expired`, when the allowance is exhausted. |
| Offer price and availability | <= 7 d | 7 d to 90 d | > 90 d | Price comes only with a scrape (no price-only refresh exists, provider-budget.md section 8.2), so price windows equal list windows. Beyond 90 d an item becomes `unrankable: price_expired`; between 7 d and 90 d it ranks with warning `price_stale`. |
| Product metadata (title, brand, image, packaging) | <= 30 d | 30 d to 180 d | > 180 d | Only refreshed by scraping. |
| Nutrition match (verified/high/medium/low) | <= 90 d | 90 d to 180 d | > 180 d | Labels change on reformulation. Expired data is NOT hidden: it stays usable with `nutrition_stale` warning until a re-lookup replaces it, so a transient provider outage cannot erase good data. |
| Nutrition `no_match` | retry after 7 d, then x2 each round, cap 28 d | | | Negative results retried rarely: the database may gain the product, but the lookup costs rate-limited calls. |
| Nutrition `failed` (errors exhausted) | retry after `nutritionFailedRetryMs` (24 h) for up to `maxLookupRounds` (5) rounds, then treated like `no_match` (28-day cadence) | | | Transient errors should heal quickly. |
| Page state `fetched_empty`, and any search with `products_total = 0` or a `fetched_empty` page (rule SX) | <= 24 h | 24 h to 48 h | > 48 h | An empty result may be a transient block or a typo; the whole search list uses `effectiveSearchWindow` = min(searchList, emptyPageFreshMs). Multi-page snapshots with zero rows (pages `incomplete`, status `partial`) get the same short window. Whether an empty delivery costs credits is UNVERIFIED (U23); the ledger and share limits apply to every re-scrape, so a flood of empty queries cannot bypass them. |

Stale-while-revalidate behaviour (API):

- List `fresh`: `POST /api/searches` returns `200` with the cached `complete` or `partial` search; no job, no reservation, no ledger use.
- List `stale` or `expired` with a previous search: the decision is `decideRefresh` (provider-budget.md section 8.3), based on headroom tier, requests since the last scrape and the curated flag. Default is to SERVE the previous search (`200`, `poll: null`, `freshness.state` `stale`/`expired`, `results.staleReason` and `SearchSummary.capacity` naming why no refresh was started). When a refresh is allowed, `POST` returns `202` with a NEW search (status `queued`) whose `results` are the previous search's results (`servedFrom: 'previous_search'`). Serving stale data is not a failure (`search.failure` stays null).
- No previous search (new query): the budget gate of provider-budget.md section 6 applies; refusal is `429 search_capacity_reached`.
- When the allowance is exhausted, scraping is disabled or tripped, or the period-boundary guard is active, every cached search is still served whatever its age (labelled); only uncached queries are refused.
- Item price older than the price `stale` window (90 d): item becomes `unrankable: price_expired`; stale-but-not-expired (7 d to 90 d): `ranked`/`ranked_unverified` with warning `price_stale`.
- Reported freshness: `SearchSummary.freshness` = classification of `asOf` (snapshot `fetchedAt`) against `effectiveSearchWindow(...)` at READ time. Each `PriceView.freshness` and `NutritionView.freshness` classify their own timestamps at read time (section 11.1). The cache-hit decision in `POST /api/searches` uses the same function, so the API never says `fresh` while treating the list as stale or vice versa.

## 13. Provider interfaces (INTERNAL)

```ts
export type ProviderErrorKind = 'transient' | 'permanent' | 'rate_limited' | 'outcome_unknown' | 'invalid_payload';
export interface ProviderError {
  readonly kind: ProviderErrorKind;
  readonly code: string;                          // short stable code, no secrets, no URLs
  readonly retryAfterMs: number | null;           // from Retry-After when present
  readonly httpStatus: number | null;
}
export type ProviderResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ProviderError };

// ----- Search providers: Bright Data now, Creators API later -----
export interface ProviderRunRef { readonly provider: SearchProviderId; readonly ref: string } // ref stored in fetch_snapshots.provider_ref

export interface SearchRunRequest {
  readonly marketplace: Marketplace;
  readonly query: string;                         // normalised
  readonly pagesRequested: number;                // 1..5
  readonly idempotencyKey: IdempotencyKey;        // passed through if the provider supports it (U6), else ignored
}

export type StartResult =
  | { readonly kind: 'async'; readonly run: ProviderRunRef }
  | { readonly kind: 'sync'; readonly records: readonly AmazonProductRecord[]; readonly evidence: Omit<PaginationEvidence, 'snapshotRef' | 'fetchedAt'> };

export interface PollResult { readonly status: FetchStatus; readonly providerMessage: string | null /* sanitised, logs only */ }

export interface FetchPartRequest { readonly run: ProviderRunRef; readonly offset: number /* array entries already consumed (fetch_snapshots.records_ingested) */; readonly limit: number | null /* null = rest of the snapshot */ }
export interface FetchPartResult {
  readonly records: readonly AmazonProductRecord[];
  readonly rawCount: number;                      // ALL array entries returned (the provider's billing unit); non-object entries are dropped from ingestion but still counted here
  readonly dropped: number;                       // non-object / unusable entries
  readonly hasMore: boolean;
  readonly emptyPages: readonly number[];         // pages the provider PROVES empty (only if such a signal exists, U20); reported on the final part (hasMore = false); else []
}

// UsageUnit and BudgetPeriodKind are defined in section 9.
export interface ProviderBudgetPolicy {
  readonly unit: UsageUnit;                       // Bright Data: delivered_record. A request-quota API: request
  readonly periodKind: BudgetPeriodKind;          // Bright Data: month
  readonly allowance: number | null;              // null = no quota known; the ledger then only counts
  readonly enforcement: 'ledger_hard_stop' | 'rate_limit_only';
  readonly estimate: (req: SearchRunRequest) => number;   // units to reserve for one run
  readonly maxRequestsPerSecond: number | null;
}
export interface ProviderCapabilities {
  readonly providerId: SearchProviderId;
  readonly mode: 'async_snapshot' | 'synchronous';
  readonly pagination: 'page_count_prefix' | 'page_parameter' | 'cursor' | 'none';   // Bright Data keyword scraper: page_count_prefix (pages_to_search only)
  readonly pageEvidence: readonly PageEvidenceKind[];
  readonly supplies: {
    readonly price: 'yes' | 'no' | 'unknown';
    readonly availability: 'yes' | 'no' | 'unknown';
    readonly images: 'yes' | 'no' | 'unknown';
    readonly gtin: 'yes' | 'no' | 'unknown';
    readonly nutritionLabels: 'yes' | 'no' | 'unknown';   // never assumed 'yes'
  };
  readonly budget: ProviderBudgetPolicy;
}

export interface SearchProvider {
  readonly id: SearchProviderId;
  readonly capabilities: ProviderCapabilities;
  start(req: SearchRunRequest, signal: AbortSignal): Promise<ProviderResult<StartResult>>;
  poll(run: ProviderRunRef, signal: AbortSignal): Promise<ProviderResult<PollResult>>;
  fetchPart(req: FetchPartRequest, signal: AbortSignal): Promise<ProviderResult<FetchPartResult>>;
}

// ----- Nutrition providers: USDA FDC, Open Food Facts, listing_embedded -----
export interface NutritionQuery {
  readonly productId: ProductId;
  readonly title: string | null;
  readonly brand: string | null;
  readonly gtins: readonly Gtin14[];
}
export interface NutritionCandidate {
  readonly facts: NutritionFacts;                 // already basis-normalised by the adapter
  readonly candidateName: string | null;
  readonly candidateBrand: string | null;
  readonly gtinMatch: boolean;                    // candidate GTIN equals a query GTIN
}
export interface NutritionProvider {
  readonly source: NutritionSource;
  /** One logical lookup; the provider may issue several HTTP calls. Candidates are unscored; scoring/confidence is domain logic. */
  lookup(query: NutritionQuery, budget: CallBudget, signal: AbortSignal): Promise<ProviderResult<readonly NutritionCandidate[]>>;
}
export interface CallBudget { readonly maxCalls: number; reserve(n: number): Promise<boolean> /* D1 counter, queue-lifecycle.md section 9 */ }
```

`NutritionLabelProvider` (future, label images/text/manual curation) is specified in provider-budget.md section 15; it plugs into the same lookup orchestrator as an additional `NutritionSource` value `label_extraction`.

`listing_embedded` is a `NutritionProvider` whose `lookup` reads the `nutrition_records` row written at ingest from `AmazonProductRecord.embeddedNutrition` (no network, no budget). Order in the orchestrator: `listing_embedded` -> exact-GTIN `usda_fdc`/`open_food_facts` -> `label_extraction` (when enabled) -> fuzzy `usda_fdc` -> fuzzy `open_food_facts` (the prototype `process_item` order extended; provider-budget.md section 15).

## 14. Public API (PUBLIC)

Base path `/api`, JSON only, UTF-8. All times `IsoTimestamp`. All responses carry `X-Request-Id`. Errors use `ApiError` (below). No cookies, no auth for public endpoints. Provider-agnostic: nothing here names Bright Data or exposes a provider id.

| Method and path | Purpose | Success |
|---|---|---|
| `POST /api/searches` | Start or reuse a search | `200` cached/complete, `202` accepted |
| `GET /api/searches/{searchId}` | Poll status and fetch results | `200`, `304` with `If-None-Match` |
| `GET /api/products/{productId}` | Product detail with nutrition and price history | `200` |
| `GET /api/recent-queries` | Recently/most requested queries (suggestions) | `200` |
| `GET /api/health` | Liveness (no D1 access) | `200` |
| `POST /api/admin/searches/{searchId}/cancel` | Admin: cancel an active search | `200` (bearer auth, section "Admin") |
| `GET /api/admin/stats` | Admin: counters, USDA budget, searches/lookups by status | `200` (bearer auth) |
| `GET /api/admin/budget` | Admin: provider-record ledger summary (`AdminBudgetSummary`) | `200` (bearer auth) |
| `POST /api/admin/budget/seed`, `/reconcile`, `/resolve`, `/trip`, `/untrip` | Admin: opening balance, authoritative figure, resolve an uncertain entry, trip/untrip (provider-budget.md section 17) | `200` (bearer auth, idempotent) |
| `POST /api/admin/scraping` | Admin: runtime scraping flag `{ enabled }` (response `{enabled, changed, effective, blockedBy}`; enabling is refused `400` with `readiness_blocked:<blocker>` while IP_HASH_SALT/ADMIN_TOKEN are unset) | `200` (bearer auth) |
| `POST /api/admin/queries/seed` | Admin: mark a query curated, optionally run it through the gate | `200`/`202` (bearer auth) |

```ts
export type PagesRequested = 1 | 2 | 3 | 4 | 5;

export interface CreateSearchRequest {
  query: string;                    // 2..100 chars after normalisation; see queue-lifecycle.md section 2
  marketplace?: Marketplace;        // default 'US'
  pages?: PagesRequested;           // default 1; at most MAX_PAGES (config, MVP recommendation 3); for a NEW query from the public only 1 is accepted (provider-budget.md section 3), more is allowed for curated queries and refreshes of an existing key
}

export interface PollHint {
  intervalMs: number;               // recommended delay before next GET
  nextPollAfter: IsoTimestamp;
  giveUpAfter: IsoTimestamp;        // the search deadline; after this the status will be terminal
}

export interface PageSummary {
  page: number;
  state: PageState;
  recordCount: number;
  evidence: PageEvidenceKind;
  fetchedAt: IsoTimestamp | null;
  freshness: FreshnessState | null;
}

export interface SearchProgress {
  listing: StageStatus;
  nutrition: StageStatus;
  productsTotal: number;
  nutritionResolved: number;        // products whose lookup is matched or no_match (or failed-for-now)
}

export interface RetryMetadata {
  attempt: number;                  // 1-based attempt currently running or last run
  maxAttempts: number;
  nextRetryAt: IsoTimestamp | null; // null when no retry is scheduled
  lastError: { code: string; message: string; at: IsoTimestamp } | null; // sanitised
}

export interface SearchFailure {
  code: SearchFailureCode;
  capacityReason: CapacityReason | null;   // set when code === 'search_capacity_reached'
  message: string;
  retryable: boolean;               // whether a NEW POST /api/searches may succeed later
  retryAfter: IsoTimestamp | null;
}

// Notices separate "some pages are missing" from "page numbers are unavailable" so the UI never conflates them.
export type SearchNoticeCode = 'pages_incomplete' | 'pages_unattributed' | 'nutrition_deadline_passed' | 'results_refreshing';
export interface SearchNotice {
  code: SearchNoticeCode;
  message: string;
}
// Emission rules (computed by the serialiser from page_coverage, status and the nutrition deadline):
//   pageCoverage 'partial'      -> pages_incomplete:       "Some result pages could not be confirmed, so the list may be missing products."
//   pageCoverage 'unattributed' -> pages_unattributed:     "Page numbers are unavailable for this search. Products are shown as returned, without per-page grouping."
//   status 'partial' by deadline -> nutrition_deadline_passed: "Nutrition data for some products is still being looked up."
//   status 'queued' or 'fetching' AND results.servedFrom 'previous_search' -> results_refreshing: "Showing earlier results while this search refreshes."
//     Disappears once status is enriching/complete/partial. For status 'failed' emit nothing new (the failure block carries the message).
//     NOT emitted when a stale list is served because refresh was refused: that case is SearchSummary.capacity plus freshness labels only.
export interface SearchSummary {
  searchId: SearchId;
  query: string;                    // normalised, as searched
  marketplace: Marketplace;
  pagesRequested: PagesRequested;
  status: SearchStatus;
  progress: SearchProgress;
  failure: SearchFailure | null;    // non-null only when status === 'failed'
  retry: RetryMetadata | null;      // non-null while a retry is pending or after transient errors
  pageCoverage: PageCoverage | null;
  notices: SearchNotice[];          // user-facing notes keyed to coverage and deadlines; empty when none
  pages: PageSummary[];             // empty until the listing is persisted
  asOf: IsoTimestamp | null;
  freshness: FreshnessInfo | null;
  capacity: CapacityNotice | null;  // set by the serialiser at READ time ONLY when a stale or expired list is served instead of being refreshed for a BUDGET reason (allowance_exhausted, headroom_reserved, scraping_disabled, period_boundary); a demand-only stale serve (low_demand) sets `results.staleReason` but no notice; a stale list served because an ADMITTED refresh was refused by the failure cooldown or the per-client limit (H1) carries `results.staleReason = null` and no notice (no CapacityReason fits those refusals); null whenever results are fresh; no provider detail; same shape as ApiError.error.capacity (which is used only for refused uncached queries with search_capacity_reached)
  requestedAt: IsoTimestamp;
  completedAt: IsoTimestamp | null;
  version: number;                  // increments on every change; used for ETag
}

export interface CreateSearchResponse {
  search: SearchSummary;
  results: RankedSearchResult | null;  // best available: this search's, or a stale previous search's, or null
  poll: PollHint | null;               // null when the search is terminal
}

export interface CapacityNotice {
  reason: CapacityReason;
  resetsAt: IsoTimestamp | null;       // allowance_exhausted: start of the next budget period; period_boundary: the end of the boundary guard (boundary + guard), null when unknowable; other reasons: null (derived at read time by deriveCapacityResetsAt, never persisted)
  suggestions: RecentQuery[];          // up to 10 completed searches, newest/most requested first
}

export interface GetSearchQuery {
  limit?: number;                   // per section, default 25, max 100
  section?: 'ranked' | 'rankedUnverified' | 'unrankable'; // omit = top `limit` of each
  cursor?: string;                  // opaque, valid only together with `section`
}
// GET semantics: while a search is `queued`/`fetching` and `searches.previous_search_id` is set, `results` carries the
// previous search's stored blob with servedFrom: 'previous_search'; otherwise this search's blob.
export interface GetSearchResponse {
  search: SearchSummary;
  results: RankedSearchResult | null;
  nextCursor: string | null;
  poll: PollHint | null;
}
// Headers: ETag: "<searchId>-v<version>-<limit>-<section>-<F>-<C>" where <section> = `<section|all>` plus `@o<offset>` when a cursor is present (e.g. `ranked@o2`: the cursor offset is part of the section token), F = `fresh|stale|expired`, or `none` while `asOf` is null (queued/fetching with no results yet; then C = `0`) (the freshness class, derived at read time
// from `asOf` and the freshness windows: one row for a single-page or empty search; a multi-page search with products also runs the empty-page probe (two statements)) and C = the CapacityNotice reason or `0` (suffixed `@<resetEpochSeconds>` when the notice carries a `resetsAt`, so a changed reset time changes the ETag; suffixed `~ld` when `results.staleReason` is `low_demand`, which has no notice but a different body) (C is non-zero only when F is not `fresh`;
// when F is not `fresh` the handler reads `budget_periods` + `runtime_flags`, two small rows), plus an optional last segment R: `-rf<epochSeconds>` (or `-rf0`) of `failure.retryAfter` for a failed search and `-r<hex8>` (digest of the sanitised `retry` block) for a non-terminal search with retry state, omitted for complete/partial (failed/non-terminal pay one extra jobs PK read; a terminal fresh 304 stays one statement). `If-None-Match` is compared AFTER F, C and R are
// computed, so a search that ages from fresh to stale, or gains a CapacityNotice, gets a new ETag and a `200`. Cache-Control: no-store while
// non-terminal; "public, max-age=60" only for a terminal response with F = `fresh` (so never with a CapacityNotice), otherwise no-store; Retry-After (seconds) while non-terminal (equals poll.intervalMs/1000, rounded up).

export interface PriceHistoryPoint {
  observedAt: IsoTimestamp;
  amountMinor: number | null;
  currency: CurrencyCode | null;
  availability: AvailabilityState;
}
export interface GetProductResponse {
  product: ProductSummary;
  price: PriceView;
  nutrition: NutritionView | null;
  nutritionFacts: {
    basis: NutrientBasisKind | null;
    serving: ServingSize | null;
    proteinG: PublicField<number>;
    caloriesKcal: PublicField<number>;
    fatG: PublicField<number>;
    carbsG: PublicField<number>;
    fiberG: PublicField<number>;
    sugarG: PublicField<number>;
    sodiumMg: PublicField<number>;
  } | null;
  priceHistory: PriceHistoryPoint[];     // newest first, max 30
}

export interface RecentQuery { query: string; marketplace: Marketplace; lastRequestedAt: IsoTimestamp; requestCount: number } // only queries with >= 1 completed search (recent_queries.last_completed_at is set)
export interface RecentQueriesResponse { queries: RecentQuery[] }  // max 20
export interface HealthResponse { ok: true; time: IsoTimestamp; version: string }

// Admin
export interface CancelSearchResponse { search: SearchSummary }
export interface AdminBudgetSummary {
  periodKey: string; unit: UsageUnit; allowance: number; ceiling: number;
  reserved: number; consumed: number; uncertain: number; adjust: number; used: number; usedFraction: number;
  tripped: boolean; externalTrip: boolean; scrapingEnabled: boolean; proposedRecordsPerPageEstimate: number | null;
}
export interface AdminStatsResponse {
  day: string;                              // YYYY-MM-DD UTC
  budget: AdminBudgetSummary;               // provider-budget.md section 17; admin-only, never public
  searchesByStatus: Record<SearchStatus, number>;
  nutritionLookupsByStatus: Record<NutritionLookupStatus, number>;
  usdaCallsThisHour: number; usdaHourlyBudget: number;
}
```

Error model:

```ts
export type ApiErrorCode =
  | 'invalid_request' | 'invalid_query' | 'unsupported_marketplace' | 'not_found'
  | 'rate_limited' | 'search_capacity_reached'
  | 'unauthorized' | 'forbidden' | 'method_not_allowed' | 'payload_too_large'
  | 'internal_error' | 'service_unavailable';

export interface ApiError {
  error: {
    code: ApiErrorCode;
    message: string;                // human, no provider names, no secrets, no stack traces
    retryable: boolean;
    requestId: string;
    retry: RetryMetadata | null;    // set for rate_limited / search_capacity_reached / service_unavailable
    capacity?: CapacityNotice;      // set for search_capacity_reached
    details?: { field: string; problem: string }[]; // validation errors only
  };
}
```

| `ApiErrorCode` | HTTP | `retryable` | Headers / notes |
|---|---|---|---|
| `invalid_request` | 400 | false | `details[]` lists fields |
| `invalid_query` | 400 | false | length, charset, empty after normalisation |
| `unsupported_marketplace` | 400 | false | |
| `not_found` | 404 | false | unknown searchId/productId; also for ids of the wrong shape |
| `method_not_allowed` | 405 | false | `Allow` header |
| `payload_too_large` | 413 | false | body > 2 KB |
| `rate_limited` | 429 | true | `Retry-After`; `retry.nextRetryAt` |
| `search_capacity_reached` | 429 | true | monthly provider allowance exhausted, headroom reserved for repeat/curated queries, scraping disabled/tripped, or period-boundary guard; `Retry-After` and `retry.nextRetryAt` = next period start where applicable; `capacity.suggestions` lists completed searches; cached results are still served |
| `unauthorized` | 401 | false | admin only |
| `forbidden` | 403 | false | admin only |
| `service_unavailable` | 503 | true | D1 failure; an enqueue failure after the job is stored still returns 202, queue-lifecycle.md section 3; `Retry-After: 5` |
| `internal_error` | 500 | true | generic; details only in logs |

Mapping of internal failure to public (single table, used by the API serialiser):

| `JobFailureCode` | `SearchFailureCode` | `SearchFailure.retryable` |
|---|---|---|
| `trigger_rejected`, `trigger_retries_exhausted`, `snapshot_failed`, `download_failed`, `payload_invalid`, `ingest_failed`, `trigger_outcome_unknown` | `upstream_failed` | true (after cooldown; `trigger_outcome_unknown` cooldown 10 min) |
| `snapshot_deadline_exceeded` | `upstream_timeout` | true |
| `search_capacity_reached` | `search_capacity_reached` | true (after the next period start or when headroom returns) |
| `snapshot_canceled`, `canceled_by_admin` | `canceled` | true |
| `provider_disabled` | `internal_error` (stored on the listing today; the F1 hold is an operational state, the job keeps the distinct code and the reservation stays `uncertain_held`; M6 may surface it as a capacity notice without changing the stored job code) | true (only after an authorised re-enable and the fenced late-ingest) |
| `internal_error` | `internal_error` | true |

Admin auth: `Authorization: Bearer <ADMIN_TOKEN>` compared in constant time against the Worker secret `ADMIN_TOKEN`; admin routes return `404` when the secret is unset. Admin routes live under `/api/admin/*`. Failed attempts (401 missing/malformed, 403 wrong token) are counted per client bucket and hour (`admin_fail:<bucket>:<yyyymmddhh>`, bucket = HMAC with `IP_HASH_SALT`; without the salt an unsalted SHA-256 of the client address plus an `ip_hash_salt_missing` alert; `unknown` only when no address exists); after 5 the client gets `429`. The 5/hour bound is per SEQUENTIAL attempt: parallel guesses may each be evaluated before the counter lands. `POST /api/admin/budget/seed` and `/reconcile` require an `opId` (1-64 of `[A-Za-z0-9_-]`) and are idempotent per `opId` within the period (ledger entries `seed:<opId>` / `adj:<opId>`); a replay returns `changed: false`, and a reused `opId` with a different body is ignored (first body wins). Every admin response is `Cache-Control: no-store` with `Vary: Authorization`.

## 15. Enum registry (single definition per name)

| Enum / alias | Values | Defined in | Used by |
|---|---|---|---|
| `Marketplace` | `US` | 3 | `products.marketplace`, `searches.marketplace`, request |
| `IdentityKind` | `asin`, `url`, `raw`, `unidentified` | 3 | `products.identity_kind` |
| `IdentityConfidence` | `high`, `medium`, `low` | 3 | `products.identity_confidence` |
| `AsinSource` | `record_field`, `url_path` | 3 | `products.asin_source` |
| `FieldState` | `missing`, `ambiguous`, `unverified`, `verified` | 4 | `price_observations.price_state` (subset) |
| `DataSource` / `NutritionSource` | `amazon_listing`, `listing_embedded`, `usda_fdc`, `open_food_facts`, `label_extraction`, `system` / the four nutrition ones (`label_extraction` is future) | 4 | `nutrition_records.source`, `nutrition_matches.source` |
| `Unit` | `mg g kg oz lb ml l fl_oz cup tbsp tsp pt qt gal piece` | 5 | `nutrition_records.serving_unit` |
| `AvailabilityState` | `in_stock`, `out_of_stock`, `limited`, `unknown` | 5 | `price_observations.availability`, `products.latest_availability` |
| `SearchProviderId` | `brightdata`, `creators_api`, `fake` | 5 | `fetch_snapshots.provider` |
| `FetchStatus` | `pending`, `running`, `ready`, `failed`, `canceled` | 7 | provider poll result (not persisted) |
| `SnapshotStatus` | `requested`, `triggered`, `ready`, `ingested`, `failed`, `canceled` | 7 | `fetch_snapshots.status` |
| `PageState` | `never_fetched`, `fetched_with_results`, `fetched_empty`, `failed`, `incomplete`, `attribution_unknown` | 7 | `page_fetch_state.state` |
| `PageEvidenceKind` | `provider_page_field`, `single_page_request`, `none` | 7 | `search_products.attribution`, `page_fetch_state.evidence_kind`, `fetch_snapshots.evidence_kind` |
| `PageCoverage` | `full`, `partial`, `unattributed` | 7 | `searches.page_coverage` |
| `NutrientBasisKind` | `per_serving`, `per_100g`, `per_100ml`, `per_package` | 8 | `nutrition_records.basis_kind` |
| `MatchMethod` | `listing_embedded`, `barcode_exact`, `fuzzy_title_brand`, `label_extraction` | 8 | `nutrition_matches.method` |
| `MatchConfidence` | `verified`, `high`, `medium`, `low` | 8 | `nutrition_matches.confidence` |
| `NutritionLookupStatus` | `in_progress`, `retry_wait`, `matched`, `no_match`, `failed` | 8 | `nutrition_lookups.status` |
| `JobType` | `search_fetch` | 9 | `jobs.type` |
| `JobStatus` | `queued`, `running`, `waiting`, `succeeded`, `failed`, `canceled` | 9 | `jobs.status` |
| `JobStage` | `trigger`, `poll`, `ingest`, `finalize` | 9 | `jobs.stage`, `SearchAdvanceMessage.stage` |
| `JobFailureCode` | see section 9 | 9 | `jobs.last_error_code` |
| `SearchStatus` | `queued`, `fetching`, `enriching`, `complete`, `partial`, `failed` | 9 | `searches.status` |
| `StageStatus` | `pending`, `running`, `done`, `failed`, `skipped` | 9 | `searches.listing_stage`, `searches.nutrition_stage` |
| `SearchFailureCode` | `upstream_failed`, `upstream_timeout`, `search_capacity_reached`, `canceled`, `internal_error` | 9 | `searches.failure_code` |
| `QueueMessageType` | `search.advance`, `nutrition.lookup` | 10 | message `type` |
| `RankStatus` | `ranked`, `ranked_unverified`, `unrankable` | 11 | result sections |
| `CapacityReason` | `allowance_exhausted`, `headroom_reserved`, `scraping_disabled`, `period_boundary`, `low_demand` | 9 | `searches.capacity_reason`, `CapacityNotice.reason` (budget reasons only: never `low_demand`), `RankedSearchResult.staleReason` (all values) |
| `UsageUnit` | `delivered_record`, `request` | 9 | `budget_periods.unit` |
| `BudgetPeriodKind` | `month`, `day` | 9 | `budget_periods.period_kind` |
| `RuntimeFlagName` | `scraping_enabled`, `external_trip` | 9 | `runtime_flags.flag` |
| `LedgerEntryKind` | `reservation`, `seed`, `manual_adjustment`, `boundary_shadow` | 9 | `budget_ledger.kind` |
| `LedgerEntryState` | `reserved`, `reconciled`, `released`, `uncertain_held`, `expired_unresolved` | 9 | `budget_ledger.state` |
| `SearchNoticeCode` | `pages_incomplete`, `pages_unattributed`, `nutrition_deadline_passed`, `results_refreshing` | 14 | `SearchSummary.notices` |
| `UnrankableReason` | see section 11 (23 values) | 11 | `UnrankableReasonDetail.code` |
| `UnverifiedReason` | see section 11 (10 values) | 11 | `RankedUnverifiedItem.unverifiedReasons` |
| `FreshnessState` | `fresh`, `stale`, `expired` | 12 | `FreshnessInfo`, `PageSummary` |
| `ProviderErrorKind` | `transient`, `permanent`, `rate_limited`, `outcome_unknown`, `invalid_payload` | 13 | provider adapters |
| `ApiErrorCode` | see section 14 | 14 | `ApiError` |

Contract tests (milestone M1): (a) exhaustive `switch` helpers assert every enum value is handled; (b) a generated list of DB `CHECK (... IN (...))` strings is compared with the TS enum arrays so TS and SQL cannot drift; (c) the leakage grep from section 1.
