# M32: marketplace image acquisition into the M31 pipeline (local only; no provider calls, no deploy)

Start gate: M31 committed (`0bbc002`), tree clean.

## Audit (Overseer, aggregate only)
- Search provider normalisation keeps ONE `imageUrl` per listing (`providers/search/normalize.ts:64,427`, aliases
  image/image_url/image_link, https only); capability `images: "yes"`, `nutritionLabels: "unknown"`.
- Local Bright Data cache `.cache/brightdata_amazon.sqlite3`: 193 items, every one has exactly 1 image URL, all
  `https://m.media-amazon.com/...`, none with a query string. These are main listing images; label images (the
  product-detail image gallery) are NOT in any cached record. Getting them needs a product-detail fetch, which spends
  allowance and is out of scope.
- Budget safeguards unchanged and untouched: allowance 5,000/month, usable ceiling 4,500 (provider-budget.md),
  `LIVE_TRANSPORT_WIRED=false`, `SCRAPING_ENABLED=false`. M32 makes zero provider calls.
- M31 pipeline: manifest v1 (local paths), staging/cleanup, source_key (importer-aware), extraction_limited,
  reused_stored, source_unavailable, real ingest + local HTTP checks.

## Design
1. Manifest `valuescope.label_pipeline_manifest.v2` (v1 still accepted): per product `marketplace` ("US"), `asin`,
   `title?`, `variant?`, `source?` {provider: str<=40, acquired_at: ISO-8601?}, `images`: 1..12 of
   {"url": https URL} | {"path": relative path}. Association = as given (API-provided); never inferred. Strict
   validation: https only, no userinfo, no IP-literal hosts, no non-default port, length caps, duplicates allowed
   across ASINs.
2. Acquisition adapter (Python stdlib only): OFF unless `--fetch` and at least one `--allow-host` (exact hostnames, e.g.
   m.media-amazon.com). Per request: resolve DNS, require every address to be globally routable (no
   loopback/private/link-local/CGNAT/multicast/reserved/metadata), connect to the vetted IP with TLS verification and SNI
   for the hostname (pinning defeats rebinding), GET only, no cookies/credentials/proxy env, fixed headers; redirects
   <= 3, each re-validated (https, allowed host, public IP). Limits: connect/read timeouts, per-image wall clock,
   max bytes streamed (abort beyond cap), image count, pixel cap and decompression-bomb guard (Pillow MAX_IMAGE_PIXELS +
   header check before decode), content sniffing (JPEG/PNG/WebP magic + Pillow verify; Content-Type advisory only).
   Sequential, one connection at a time. URLs are logged only as host + sha256(url)[:12]; never full URL/query/headers.
3. Lifecycle: downloads land in the M31 staging dir (same caps, cleanup, signal handling); sources on disk untouched.
4. Cache: unchanged URL != unchanged bytes: images are fetched and hashed every run (OCR is skipped on key match).
   Fetch failure for a product => `fetch_failed` (like source_unavailable: no OCR, no import, D1 untouched,
   retained_not_reconfirmed). Bounded retry for deterministic `extraction_limited`: local ledger (git-ignored .cache,
   keyed by ASIN + source_key; compact): retry on the next 2 runs, then `limited_suppressed` until the key changes or
   `--retry-limited`; never imported, never eligible. Genuine no_label stays reusable negative evidence.
5. Ingestion/ranking: unchanged M31 exporter/importer/D1/HTTP checks.
6. Smoke without network: hidden test/smoke-only replay transport (`--fetch-replay <dir under .cache or OS temp>`)
   that serves captured bytes keyed by URL hash and still runs validation, redirect, size and content checks
   (DNS/IP checks replaced by a recorded-address table). Never used by default.

## Acceptance (frozen)
P1 v2 manifests with marketplace URL images accepted; malformed/unsafe refs rejected. P2 network only with --fetch and
allow-listed hosts; SSRF, redirect, rebinding, size, bomb, format and timeout protections tested with mocked
resolver/transport. P3 fetched images flow through the real M31 extraction -> exporter -> importer -> local D1 -> HTTP.
P4 temp images removed; sources untouched; nothing image-like in D1/summary (no URLs with queries, paths, bytes).
P5 reuse without OCR on unchanged bytes + importer; invalidation on byte/importer change; fetch failure and
infra failure leave D1 unchanged; limited retry bounded and never eligible; shared images across ASINs OK.
P6 count/mass serving ratios rank; USDA/OFF-only excluded; price/package blocked; contracts and missing/invalid unchanged.
P7 zero provider calls; independent Opus QA PASS.

## How to run (M32)
    node worker/scripts/label-pipeline.mjs --manifest labels-v2.json --summary .cache/m30-label-pipeline/summary.json \
      --fetch --allow-host m.media-amazon.com [--allow-host <exact.host> ...] [--retry-limited] [--limited-ledger-dir <dir>] \
      [--persist-to <dir>] [--staging-cap-bytes N] [--dry-run] [--demo-controls] [--cache-dir <dir> | --no-cache]
Manifest v2 (associations exactly as given by the source; never inferred; placeholder URLs):
    {"schema": "valuescope.label_pipeline_manifest.v2", "marketplace": "US", "products": [
      {"asin": "B0EXAMPLE1", "title": "Example", "source": {"provider": "amazon_api", "acquired_at": "2026-10-01T12:00:00Z"},
       "images": [{"url": "https://images.example.com/I/label-1.jpg"}, {"path": "local/label-2.png"}]},
      {"asin": "B0EXAMPLE2", "images": [{"url": "https://images.example.com/I/label-1.jpg"}]}]}
- Validation (exit 2, URL never echoed): https only, printable ASCII, no userinfo, no IP literal in any spelling, no
  trailing-dot / unicode host, TLD letters or `xn--`, no port except 443, no fragment, URL <= 2048 chars, 1..12 refs,
  no duplicate ref within a product (shared across ASINs OK). Query strings are allowed, never logged or persisted.
- Flags: network ONLY with `--fetch` and >= 1 `--allow-host` (exact lowercase hostname; `--fetch` alone, `--allow-host`
  alone or a malformed host is exit 2). `--retry-limited`: one more attempt for suppressed products. `--limited-ledger-dir`
  (under .cache/ or the OS temp dir; default `<cache dir>/limited-ledger/`, disabled with `--no-cache`). Hidden
  `--fetch-replay <dir>` (tests / offline smoke only; dir under the OS temp dir or .cache/; needs `--fetch` + `--allow-host`):
  `<sha256(url)>.json` {status, headers?, redirect?, addresses, stall_after_bytes?} + `<sha256(url)>.body`; replaces only DNS
  (recorded addresses, still vetted) and the socket/TLS layer.
- Per request (`src/value_scope/labels/acquire.py`): allow-list -> one getaddrinfo, every address globally routable ->
  connect to that pinned IP, verified TLS (SNI/Host = hostname) -> GET (fixed headers, no cookies/auth/proxy env) -> <= 3
  redirects, each fully re-validated with a fresh vetted resolution -> status 200 only -> Content-Length precheck + streamed
  byte cap (20 MB, and the staging cap) -> connect 10 s / read 15 s / 30 s wall per image -> JPEG/PNG/WebP magic + clean end
  marker + header pixel cap (25 MP) before decode + Pillow verify/decode. Sequential, one connection at a time.
- Outcomes (new): `fetch_disabled` (URL images without --fetch; no network), `fetch_failed` (reasons: bad_url,
  host_not_allowed, dns_failed, dns_blocked, connect_failed, tls_error, timeout, redirect_unsafe, http_status, bad_response,
  too_large, staging_cap, bad_content, pixel_cap), `limited_suppressed`. All three: no OCR, not exported, D1 untouched for that
  product, `source_key: null`, `stored_evidence: retained_not_reconfirmed` when D1 has evidence (it may still rank). A fetch
  failure is per product, never a batch abort. URL images are fetched and hashed on every run; OCR is skipped on a key match
  (`reused_stored`). `extraction_limited` is attempted on the first 3 runs per (product, source_key), then `limited_suppressed`
  (still fetched + hashed) until the key changes or `--retry-limited`; genuine `no_label` stays reusable.
- Summary: per product `acquisition` {images, bytes_downloaded, fetch_ms, failures: [{ref: "<host>#<sha256(url)[:12]>",
  reason}]} and `limited_attempts`; run level `acquisition` {enabled, replay, allow_hosts, products_with_urls, requests,
  images, bytes_downloaded, fetch_ms, failures, fetch_failed, fetch_disabled} and `limited_retry`.
- Exit codes unchanged: 0 ok (also with fetch_failed / fetch_disabled products), 1 a check failed, 2 input / usage / bundle,
  3 environment / incomplete extraction, 5 cleanup failed, 130 interrupted. Provider calls: none (SCRAPING_ENABLED=false,
  LIVE_TRANSPORT_WIRED=false); Bright Data / Amazon API not touched.

## Correction cycle (user-authorised, after QA a4b77d59e289 FAIL)
- Malformed responses are isolated per image. Content-Length must be ASCII digits only, at most 12 of them, and is then
  checked against the size caps. A Location that cannot be joined is `redirect_unsafe`. Any other Exception at the fetch
  boundary becomes `bad_response`; interrupts are re-raised. A body shorter or longer than a valid Content-Length is
  `bad_response`. Each case gives that product `fetch_failed`; the other products keep processing, and D1 and the caches
  are unchanged for the failed product.
- One absolute 30 s deadline per image, shared across redirect hops. The deadline sets the socket timeout before the TLS
  handshake, the send and every read (status line, headers, chunk lines, body). DNS (stdlib resolver) is checked straight
  after the lookup. On a timeout the socket and response are closed and the partial file is deleted.

## Remaining limitation (not authorised in M32)
Real marketplace label images still need product-detail acquisition. Cached search records carry only the main listing
image. Fetching gallery or label images per ASIN would spend Bright Data delivered-record allowance, which M32 does not
authorise. Until that work is authorised, `--fetch` is exercised only through replay and mocked transports. The real
DNS/TLS path has never been run against a live host.
