# M35: website-first production deployment preparation (NOTHING deployed)

**Start gate:** M34 committed (`cb18d27`), tree clean.

**Boundaries:**
- No deploys, remote D1, resource, DNS or secret changes.
- No provider calls, installs, staging or commits.
- Missing/invalid semantics, the label gate and ranking are frozen.

## Plan (written before implementation)

### Audit (Overseer)
- **Entry point.** `worker/src/index.ts` exports `fetch` (`http/index.ts` `handleHttp`), `queue` and `scheduled`.
  - Every HTTP request builds deps through `http/app-deps.ts` `buildHttpDeps(env)` → `app/compose.ts` `buildAppDeps(env)`.
  - That wires `env.DB`, `producer(env.SEARCH_QUEUE)` and `producer(env.NUTRITION_QUEUE)` unconditionally.
- **Public routes** (`http/router.ts`):
  - `GET /api/health`: no D1.
  - `GET /api/metrics/registry`: static.
  - `POST /api/searches`.
  - `GET /api/searches/{id}`, `/metrics` and `/nutrients`, and `GET /api/products/{id}`: all D1.
  - `/api/admin/*`: D1, and 404 while `ADMIN_TOKEN` is unset.
- **Search creation with `SCRAPING_ENABLED="false"`, uncached query.**
  - It goes through `lookupCache` → `queryStats` → `createGate`, which reads `readCapacityState`.
  - The kill switch then refuses with `429 search_capacity_reached` and capacity `{reason, resetsAt, suggestions: []}`. Nothing
    is written and nothing is enqueued, but three D1 reads are needed to get there.
  - If the capacity state is unreadable, the reason becomes `period_boundary`, which is less honest than `scraping_disabled`.
- **Empty catalog.** There are no searches or products, so every D1 read route can only answer 404.
- **Queues and crons.** Consumers and crons exist only because `wrangler.jsonc` declares them. A config without them
  means `queue` and `scheduled` are never invoked.
- **Static assets.** Assets bypass the Worker (`run_worker_first: ["/api/*"]`). Security headers on HTML currently come
  only from the `<meta>` CSP in `index.html`.
- **Review markers (M34).**
  - In `web/src/pages/ContentPages.tsx`: 10 `<Owner/>` and 8 `<Legal/>`.
  - In `web/src/learn/articles/*`: 11 `kind:"review"` items (verified in the M35 correction cycle; a 12th grep match is
    the type definition in `learn/types.ts`).
  - Every page carries "Editorial draft" status.
- **Privacy page.** It describes D1 query storage and IP rate counters. With no D1 neither exists in production, so the
  page must describe the deployed mode accurately.

### Decision: architecture A, website-first without D1
Reuse the single `valuescope` Worker and `web/dist`. Production config is `worker/wrangler.production.jsonc`.
- **Omitted:** no `d1_databases`, no `queues`, no `triggers`, no `routes`, `workers_dev:false`, `preview_urls:false`.
- **Vars:** `SCRAPING_ENABLED:"false"` and `VALUESCOPE_MODE:"website_first"`.
- **Why not B (empty D1 plus migrations 0001-0005):**
  - It adds remote resources, migrations, backups, stored query texts and IP counters.
  - It still yields only "search unavailable" and 404 answers.
- **Owner confirmation pending:** B stays documented as the path for when the catalog or Creators API arrives.

### Website-first boundary (smallest change; local and tests unchanged)
- **Mode test.** `isWebsiteFirst(env)` is true when `VALUESCOPE_MODE === "website_first"` OR the `DB` binding is absent
  (fail closed).
- **`fetch`.** In that mode it never calls `buildHttpDeps`, and never touches D1 or queues. It uses the existing
  response, header and error builders:
  - `GET /api/health`: 200, same shape.
  - `GET /api/metrics/registry`: 200, same body.
  - `POST /api/searches`: the same request validation (same 400/413 errors; there is no 415: a wrong content type is 400 `invalid_request`). A valid request gets
    `429 search_capacity_reached` with capacity `{reason:"scraping_disabled", resetsAt:null, suggestions:[]}`.
  - `GET /api/searches/{id}` (plus `/metrics` and `/nutrients`) and `GET /api/products/{id}`: 404 `not_found`.
  - `/api/admin/*` and `/api/recent-queries`: 404.
  - Wrong method: 405 as today. Unknown path: 404.
  - All contracts unchanged.
- **`scheduled` and `queue`:** return immediately in website-first mode, as defence in depth; nothing triggers them.
- **Static security headers:**
  - `web/public/_headers` adds nosniff, Referrer-Policy, frame-ancestors/X-Frame-Options and Permissions-Policy, plus
    caching for hashed assets.
  - Only if local `wrangler dev` demonstrably applies it; otherwise documented as a gap.
- **Web (copy only):**
  - Privacy accurately describes website-first: search text is sent only to answer the request and is not stored, and
    there are no rate-limit counters. The future full-mode behaviour is shown as conditional.
  - The capacity copy for `scraping_disabled` drops "Previously saved results may be shown".
  - The `/search` refusal state shows the supported-nutrient list from the registry, as information only.

### Tasks
- **T1, platform-developer:** the boundary, the production config, config-separation tests and a local rehearsal
  (`wrangler dev --local`, `wrangler deploy --dry-run`).
- **T2, frontend-developer:** Privacy and capacity copy, the registry list, and the `_headers` file plus its tests.
- **Overseer:** this document (sections A-N), the owner-action list and verification.
- **QA:** one Opus review.

### Acceptance (frozen)
- **C1** One Worker, plus `wrangler.production.jsonc` with no D1, queues, crons or routes. `wrangler.jsonc` is unchanged.
- **C2** Website-first mode makes no D1 or queue access and no provider path is reachable. `scheduled` and `queue` are
  no-ops. It fails closed when DB is absent.
- **C3** The public API answers honestly. No search is created or accepted. Contracts and missing/invalid semantics are
  unchanged.
- **C4** Local production rehearsal over real HTTP:
  - All public routes, all 10 articles and deep-link refresh work.
  - API answers are as in the mode description, including `/api/recent-queries` 404 and admin 404.
  - No preview or fixture strings, and `sitemap.xml` and `robots.txt` are correct.
- **C5** No secrets are needed. The secret names are documented. No secrets are in assets or responses.
- **C6** This document is complete (A-N), with an owner-action list and GO/NO-GO.
- **C7** Independent Opus QA PASS.

---

## Deployment plan (prepared; NOTHING below in §2 or §3 has been run)

The steps fall into three classes:
- **§1, local and read-only:** agents may run it.
- **§2, remote resource creation:** owner-run, after explicit approval.
- **§3, public domain activation:** owner-run, after a separate explicit approval.

A passing rehearsal does not authorise any of §2 or §3.

### A. Recommended production architecture
- **One Worker `valuescope`:** the same code and entry (`worker/src/index.ts`), deployed with `worker/wrangler.production.jsonc`.
- **Static site:** served from `web/dist` by Workers static assets, with SPA fallback for deep links.
- **API:** only `/api/*` runs the Worker, in **website-first mode** (`VALUESCOPE_MODE=website_first`).
- **Not used:** no D1, queues, crons, providers or secrets.
- **Public origin:** `https://valuescope.shop` only, attached as a Workers Custom Domain in §3. `workers_dev` and
  `preview_urls` are off, so nothing is public before §3.
- **Local dev:** `worker/wrangler.jsonc` and full mode are unchanged.

### B. Local configuration and build commands (§1; agents may run)
```
cd web && npm ci && npm run typecheck && npm test && npm run build        # public bundle -> web/dist (never dist-preview)
cd ../worker && npm ci && npm run typecheck
npx vitest run test/unit/wrangler-production-config.test.ts test/workers/http/website-first.test.ts
WRANGLER_SEND_METRICS=false npx wrangler dev --config wrangler.production.jsonc --local --port 8799   # local rehearsal
```
The owner should also run the deploy dry-run below. The project deny rule (`Bash(npx wrangler deploy:*)`) blocks agents
from it, by design.
```
cd worker && WRANGLER_SEND_METRICS=false npx wrangler deploy --dry-run --config wrangler.production.jsonc --outdir /tmp/vs-dry
```
Expected: the bindings list shows only the two vars (`SCRAPING_ENABLED`, `VALUESCOPE_MODE`) and the assets. There are no
D1, Queue or cron entries.

### C. Worker name and bindings
| Item | Production (`wrangler.production.jsonc`) | Local (`wrangler.jsonc`, unchanged) |
|---|---|---|
| name / main | `valuescope` / `src/index.ts` | same |
| assets | `../web/dist`, `run_worker_first ["/api/*"]`, SPA | same |
| D1 `DB` | **none** | `valuescope-local` (placeholder id) |
| Queues | **none** | 2 producers, 4 consumers |
| Crons | **none** | 3 |
| routes / workers_dev / preview_urls | none / false / false | none / default / default |
| vars | `SCRAPING_ENABLED="false"`, `VALUESCOPE_MODE="website_first"` | `SCRAPING_ENABLED="false"` |

### D. D1 decision: none for the first release
- **Why:**
  - With an empty catalog and scraping off, every D1 route can only answer 404 or "searching is off".
  - Without D1 there are no remote resources, migrations or backups, and no stored query texts or IP counters. This is
    simpler, $0 and more private.
- **Fail-closed safeguard:** if the `DB` binding is ever absent, the Worker runs website-first even without the var.
- **When needed later** (catalog or Creators API; a future milestone with its own approval), follow option B:
  1. `npx wrangler d1 create valuescope` and put the returned id into a reviewed config change. Never the local
     placeholder id.
  2. Run `wrangler d1 export` and record a Time Travel bookmark before every remote migration.
  3. `npx wrangler d1 migrations apply valuescope --remote`, then `migrations list --remote` must show 0001-0005 applied.
  4. Never import development fixtures.

  The sequence is verified locally by the existing test suites. Remote behaviour on a failed migration is UNVERIFIED
  (`launch-checklist.md` §5).

### E. Disabled queues, schedules and providers
- **Config:** no queue or cron bindings, so Cloudflare never invokes `queue` or `scheduled`.
- **Code:** `queue` and `scheduled` also return immediately in website-first mode. They return silently (no log line, since
  the source scan allows console only in `app/compose.ts`) and neither ack nor retry.
- **HTTP:** the website-first handler never builds app deps and never touches D1 or queues. POST `/api/searches` cannot
  create or enqueue anything. Tests assert `globalThis.fetch` is never called, and use envs whose DB and queue getters
  throw.
- **Flags:** `SCRAPING_ENABLED="false"` and `LIVE_TRANSPORT_WIRED=false` (compose.ts:33), unchanged.

### F. Production environment variables and secrets
- **Vars:** `SCRAPING_ENABLED="false"` and `VALUESCOPE_MODE="website_first"`, both in the config file.
- **Secrets required:** none. Do NOT set any of these for this release:
  - `ADMIN_TOKEN`: admin stays 404 regardless.
  - `IP_HASH_SALT`: there are no counters.
  - `FDC_API_KEY`.
  - `BRIGHT_DATA_API_KEY`: gate G-LIVE-SCRAPE.
  - `PRUNE_APPLY`.

### G. Custom-domain attachment (§3; owner-run, separate approval)
1. **Pre-check:** in the Cloudflare dashboard, open the `valuescope.shop` zone → DNS.
   - Note any existing records on the apex and on `www` (parking or registrar defaults).
   - A Custom Domain cannot be added over a conflicting record; the owner removes or keeps such records deliberately.
2. **Attach, option 1 (dashboard):** Workers & Pages → `valuescope` → Settings → Domains & Routes → Add → Custom domain
   → `valuescope.shop`. Cloudflare creates the DNS record and certificate (m34-sources C10, C11).
3. **Attach, option 2 (config):** add the following to `wrangler.production.jsonc` as a reviewed change, then redeploy:
   ```
   "routes": [{ "pattern": "valuescope.shop", "custom_domain": true }]
   ```
   Syntax per Cloudflare custom-domain docs; re-check them before use.
4. **`www` (owner decision):** either leave it unattached, or add a Redirect Rule `www.valuescope.shop/*` →
   `https://valuescope.shop/$1` (301). Canonicals already point at the apex.

### H. DNS and HTTPS verification (after §3)
```
dig +short valuescope.shop                     # Cloudflare addresses
curl -sI https://valuescope.shop/ | head -20   # 200, security headers from web/public/_headers
curl -sI http://valuescope.shop/               # expect a redirect to https (zone setting "Always Use HTTPS"; owner confirms)
```
- **TLS:** the certificate is issued by Cloudflare for the custom domain.
- **HSTS:** not sent (owner decision). Revisit it after a stable period.

### I. Production smoke-test checklist (right after §3)
Base: `https://valuescope.shop`. Expected results match the local rehearsal below.
- [ ] **Pages:**
  - `/`, `/learn`, all 10 `/learn/<slug>`, `/about`, `/methodology`, `/privacy`, `/terms`, `/contact` and
    `/affiliate-disclosure` return 200 on a direct load and on refresh.
  - `/search?q=x`, `/compare` and `/product/x` return 200 with noindex.
  - An unknown path renders the 404 page.
- [ ] **Static files:** `/robots.txt` and `/sitemap.xml` (18 URLs, all `https://valuescope.shop`) and `/favicon.svg`.
- [ ] **API:**
  - `GET /api/health` returns 200, and `GET /api/metrics/registry` returns 200.
  - `POST /api/searches {"query":"whey protein"}` returns 429 `search_capacity_reached` with
    `{"reason":"scraping_disabled","resetsAt":null,"suggestions":[]}`.
  - `GET /api/searches/srch_AAAAAAAAAAAAAAAAAAAA` and `GET /api/products/asin:B000000000` return 404.
  - `GET /api/recent-queries`, `/api/admin/budget` (with and without a bearer) and `/api/whatever` return 404.
  - `DELETE /api/health` returns 405.
- [ ] **Browser:**
  - Submitting a search shows "Fetching new product data is switched off… catalog is currently empty", the supported
    nutrient list, and no rankings or prices.
  - Light and dark themes, a 390 px width and keyboard navigation work.
- [ ] **Bundle:** the served JS contains no "Synthetic", "srch_PREVIEW" or "Preview Co" strings.
- [ ] **Dashboard:** Workers → `valuescope` → Settings shows no D1, Queue or Cron bindings and no secrets.

### J. Security and privacy verification
- **Admin:** `/api/admin/*` returns 404 in all cases; admin needs D1, which is absent.
- **Query privacy:**
  - `/api/recent-queries` returns 404.
  - Capacity responses carry `suggestions: []`.
  - No query text is stored (no D1) or logged by the website-first handler.
- **Responses:**
  - Errors use the existing sanitised envelope with a request id and no stack traces.
  - API responses are `no-store` (the registry is `public, max-age=60`).
- **Static headers** (`web/public/_headers`, verified applied by local `wrangler dev`): `nosniff`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `frame-ancestors 'none'` and a Permissions-Policy. Hashed
  assets get an immutable cache.
- **CSP:** the existing meta CSP in `index.html` is unchanged (`connect-src 'self'`, images only from Amazon hosts).
- **CORS:** the API sends no CORS allow headers and is same-origin only.
- **Bundle:** no secrets, fixtures, OCR images or paths in `web/dist`, verified by bundle tests and a grep.
- **Residual (API only):** the 429 envelope's generic `message` ("…Saved results can still be viewed.") and
  `retryable:true` with `Retry-After: 60` come from the shared error contract, unchanged.
  - The web UI does NOT render that message for `scraping_disabled` (M35 correction cycle). It shows only the
    website-first copy, the supported-nutrient list and links, and does not auto-retry.
  - For other capacity reasons it still renders the API message, as before.

### K. Rollback (untested against real Cloudflare; not guaranteed)
- **Fastest, take the site off the domain:** dashboard → `valuescope` → Domains & Routes → remove `valuescope.shop`.
  Leftover DNS records must be checked.
- **Code:** `cd worker && npx wrangler rollback --config wrangler.production.jsonc` to the previous version (m34-sources
  C22). The first deploy has no previous version, so removing the domain is the rollback.
- **Remove entirely (destructive):** `npx wrangler delete --config wrangler.production.jsonc`.
- **No data rollback:** no D1, so there is no data to restore.

### L. Cloudflare resources and billing
- **Resources created by §2:** one Worker script plus its static assets. §3 adds one Custom Domain, with its DNS record
  and certificate.
- **Workers Free:** 100,000 requests per day (C1).
  - Static-asset requests are free and unlimited (C6), and only `/api/*` invokes the Worker.
  - The Worker does no I/O, so 10 ms CPU per request (C2) is ample.
  - Behaviour when the daily limit is exceeded is UNVERIFIED (likely errors on `/api/*`, not charges, on the Free plan).
- **No D1 or Queues usage:** $0.
- **Logs:** Workers Logs or observability are not enabled in config. Any dashboard log retention or plan limits are
  UNVERIFIED.
- **Expected cost:** $0 plus the domain renewal. Set a billing notification and stay on the Free plan.

### M. Owner, editorial and legal launch blockers (gate: separate from technical readiness)
> **Superseded by `docs/m36-owner-actions.md` (M36).** The table below reflects the M35 tree.
These markers render visibly on the public site today. Launching before they are resolved would publish
"[OWNER REVIEW]" text. Every row blocks launch unless the owner explicitly accepts publishing it as a visible draft.

**Trust and legal pages** (`web/src/pages/ContentPages.tsx`; line numbers as of the M35 correction cycle). The 10 `<Owner/>` and 8 `<Legal/>` markers were verified by count; every one maps to a row:

| Location | Decision or correction needed | Proposed wording (owner to confirm) |
|---|---|---|
| About (~l.70) | Operator name, location, responsible contact | "ValueScope is operated by <name>, <city/country>. Contact: <email>." |
| Privacy: hosting logs | Hosting provider and log retention | "Hosted on Cloudflare. Cloudflare may keep standard request logs under its own policy." Link the Cloudflare policy after the owner verifies it. |
| Privacy: future IP hashing (~l.128, `<Owner/>`) | Whether `IP_HASH_SALT` will be set before search processing is ever enabled; the future-release text describes both cases | Keep the conditional text. The owner commits to setting the salt before enabling full mode |
| Privacy: retention (~l.131, `<Owner/>` `<Legal/>`) | Retention periods for a future release with stored searches and counters (the prune runs as a dry run unless `PRUNE_APPLY="true"`) | Owner and lawyer to set periods before full mode; "Not applicable to the current release" stays accurate now |
| Privacy: controller | Data controller, legal basis, applicable law, privacy request route | Owner and lawyer to supply |
| Terms: not-advice, accuracy, trademarks (~l.144, 146, 148; 3 `<Legal/>`) | Legal review of the not-advice disclaimer, the data-accuracy clause and the trademark clause | Lawyer to review the existing text |
| Terms: operator | Operator identity, liability limit, governing law, acceptable use, effective date | Owner and lawyer to supply |
| Contact (~l.158) | Contact email or form | A domain mailbox, e.g. `hello@valuescope.shop`, once it exists (an email-routing decision) |
| Affiliate: rankings and future update | Confirm the "no payment affects ranking" statement and the future-update promise | Keep as written if true |
| Affiliate: inactive template | Use only after Associates approval | Leave inactive |

**Articles** (`web/src/learn/articles/`; each renders "[REVIEW: …]"). There are 11 items:

| File:line | Item | Proposed resolution |
|---|---|---|
| serving-sizes.ts:19 | RACC definition unverified | Read 21 CFR 101.12 on eCFR and expand the acronym, or keep it unexpanded and delete the flag |
| supplement-facts-label.ts:27 and supplement-forms.ts:19 | "Several units per serving; amounts per serving" not quoted | Verify against the FDA Dietary Supplement Labeling Guide, or keep it as a reading tip and delete the flag |
| supplement-facts-label.ts:45 | Proprietary blend wording paraphrased | Re-check against the FDA page |
| supplement-facts-label.ts:53 | "Other ingredients" placement | Verify (21 CFR 101.4(g)), or drop the detail |
| supplement-facts-label.ts:61 and missing-data.ts:39 | The 2 percent omission rule wording | Re-check against current 21 CFR 101.36 |
| nutrients-per-calorie.ts:59 | Calorie calculation methods | Read 21 CFR 101.9(c)(1)(i), or keep omitted |
| vitamin-mineral-units.ts:36 | IU conversions | Read the ODS vitamin fact sheets manually, or keep omitted |
| nutrient-ratios.ts:76 | Omega-3 context | Read the ODS omega-3 fact sheet manually, or keep omitted |
| package-quantity.ts:61 | Unit pricing has no primary source | Keep arithmetic-only and delete the flag, or cite NIST Handbook 130 after verifying it |

**Also:**
- The "Editorial draft, pending owner review" status on every article and trust page must be removed deliberately once
  approved (`web/src/site/editorial.tsx`).
- The "as returned" quotes in `docs/m34-sources.md` need a verbatim re-check.
- The M34 QA low on `nutrient-ratios.ts:69` ("usually in milligrams per serving") needs owner judgement.

### N. Amazon Associates readiness gaps (not a launch gate; G9)
- **What the website already meets:** original articles are live, About and Methodology are accurate, and there are no
  affiliation or API claims, listings, prices, affiliate links or stored Amazon images.
- **Still required:**
  - Owner applies.
  - 3 qualifying sales in 180 days through genuine traffic (B1, B2).
  - Amazon review (B6, B8).
  - Creators API needs 10 sales in 30 days (B21).
  - The disclosure is activated only after acceptance (B4).
- **Before any Amazon data appears:**
  - Images must not be stored or cached (B15).
  - Price display conditions must be read in full (B12), with a timestamp and disclaimer (B13) and a 24 h cache limit
    (B14).
  - No price tracking (B18). Owner and legal judgement is needed on whether nutrient-per-price ranking counts as that.
  - No reviews or stars (B20).
  - Content must come via the API (B16).
- **Nutrient-per-price ranking:** stays hidden until those points and verified offer/package linkage are resolved.
- Launching the website does not guarantee approval.

## Local production rehearsal (Overseer, 2026-10-20; `wrangler dev --local`, production config, fresh `web/dist`)
- **Pages:** `/`, `/learn`, two articles, `/about`, `/methodology`, `/privacy`, `/terms`, `/contact`,
  `/affiliate-disclosure`, `/search?q=whey`, `/compare`, `/product/abc` and `/nope/deep` all return 200 text/html (SPA).
  - `/product/asin:B000000000` returns a 307 to its `%3A`-encoded form, then 200; this is asset-layer URL normalisation.
  - `/robots.txt` and `/sitemap.xml` return 200 with the correct content types, and `/favicon.svg` returns 200.
- **API:**
  - `GET /api/health` returns 200 and `GET /api/metrics/registry` returns 200.
  - POST of a valid query returns 429 `search_capacity_reached` `{scraping_disabled, null, []}`. POST of a too-short
    query returns 400 `invalid_query`.
  - The three search routes and the product route return 404.
  - `/api/recent-queries`, `/api/admin/budget` (with and without a bearer) and `/api/whatever` return 404.
  - `DELETE /api/health` returns 405.
- **Headers:** `_headers` is applied to HTML (nosniff, no-referrer, DENY, frame-ancestors, Permissions-Policy), and
  `/assets/*` is `immutable`.
- **Bundle:** the served JS has 0 matches for synthetic or preview strings.
- **Rendered page (M35 correction cycle):** headless browser on the local production worker, `/search?q=whey%20protein`
  at 1280 and 390 px. The panel shows only the website-first copy ("Fetching new product data is switched off… The
  product catalog is currently empty.") and the supported-nutrient list. The DOM has 0 matches for "Saved results".
- **Not run:** `wrangler deploy --dry-run`, which is denied to agents by project settings. The owner can run it (§B).
