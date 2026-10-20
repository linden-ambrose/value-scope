# M34: public launch readiness and Amazon Associates preparation (local only; no deploy)

**Start gate:** M33 committed (`86d4888`), tree clean.

**Boundaries:**
- No Amazon, Bright Data, USDA or OFF calls, and no paid research.
- No installs, deploys, remote D1 operations, Cloudflare resource changes or secret changes.
- No staging or commits.
- Missing/invalid codes, the label gate and the ranking engine are frozen.

## Audit (Overseer)
- **M33 QA lows, all open:**
  - **L1** `worker/src/db/label-view-read.ts:91` caps availability at the first 100 products by product_id. Metrics instead
    considers the first 100 in `MATERIALISE_INPUT_SQL` order (`metric-read.ts:49`) and adds a `results_truncated` notice.
  - **L2** `web/src/pages/ContentPages.tsx:84` says Privacy can suggest recent searches; that suggestion feature was removed.
  - **L3** `web/src/search/Results.tsx:211` uses one sentence for every reason code.
  - **L4** The MetricSelect input lacks `autocomplete="off"` and `aria-autocomplete="list"`.
  - **L5** `web/src/preview/client.ts:95` preview availability skips `plausible`.
- **Content:** `/learn` is a single placeholder page. The trust pages are in `ContentPages.tsx`, with `[OWNER REVIEW]` markers.
- **SEO:** `web/src/site/seo.ts` sets the per-route title, description and canonical.
  - The canonical origin is the constant `https://valuescope.shop`.
  - `robots.txt` disallows `/api/`. There is no sitemap and no Open Graph.
- **Hosting:**
  - One Worker serves the API plus static assets (`web/dist`, SPA fallback); see `worker/wrangler.jsonc`.
  - Bindings are local only, and the staging config is a template.
  - The preview builds separately (`dist-preview`) and renders only on loopback.

## Decisions and assumptions
- **Palette:** the M34 brief lists four accents and "no green darker than #36A34A". The M33 user decision (2026-10-19) added
  the logo teal #1D9E75, and M34 says "preserve the M33 design" and the existing logo. The teal therefore stays. Owner can
  reverse this.
- **Domain:**
  - `valuescope.shop` was named by the owner in the M33 brief but has not been confirmed as registered or pointed. The
    origin becomes ONE build-time setting (`VITE_SITE_ORIGIN`, default `https://valuescope.shop`).
  - Confirming it is a launch gate. The sitemap and canonical URLs derive from that setting.
- **Editorial status:** articles and legal pages ship marked "Editorial draft, pending owner review". Nothing is presented as
  final legal text.

## Design
1. **L1 fix.**
   - The nutrients route considers exactly the products the metrics route ranks: the same SQL order and the same
     `MAX_METRIC_PRODUCTS` cap.
   - Additive `consideredProducts` and `truncated` on `SearchNutrientsResponse` (frozen below).
   - The UI says "based on the first N of M products" when `truncated` is set.
2. **L2-L5:**
   - Fix the copy.
   - Add per-reason-code explanations for the existing codes, with counts. No code changes.
   - Add the input attributes.
   - Make preview availability use the worker `plausible`/`measurementBasis` helpers.
3. **Learn.**
   - 10 articles as typed data modules (`web/src/learn/articles/*.ts`) rendered by one `ArticlePage` template.
   - Routes `/learn/<slug>`, with an index at `/learn`.
   - Each article has a title, description, updated date, "Editorial draft" status, an on-page contents list, h2/h3
     structure, a "Sources" list (stable primary URLs only, from the research fact sheet), and related links.
   - Facts come only from `docs/m34-sources.md`. Anything unverified is phrased generally or flagged `[REVIEW]`.
   - No CMS and no markdown dependency.
4. **Trust pages:** rewrite for accuracy:
   - Capabilities now vs not yet.
   - Ratios are maths, not advice; not medical advice.
   - Future-tense affiliate wording with no current participation.
   - `[OWNER REVIEW]` and `[LEGAL REVIEW]` markers.
5. **SEO.**
   - Unique titles and descriptions, a canonical URL from the origin, and Open Graph/Twitter tags.
   - `sitemap.xml` generated at build from the route and article list (public pages only).
   - `robots.txt` allows public pages, disallows `/api/`, `/search`, `/compare` and `/product/`, and gives the sitemap URL.
   - `/search`, `/compare`, `/product/*` and the 404 page carry `noindex`. The preview build is noindex everywhere with no
     sitemap.
   - JSON-LD only where truthful: `Organization`/`WebSite` without a SearchAction, and `Article` with no ratings or reviews.
   - Head tags are set client-side (SPA). Prerendering is out of scope; this is noted in the checklist.
6. **Launch checklist:** `docs/launch-checklist.md` (Overseer), covering:
   - Domain/DNS, owner details and legal sign-off, builds, preview protection (Cloudflare Access).
   - Production vars and secrets, remote D1 migrations, smoke tests and rollback, cost/free tier.
   - Amazon Associates and Creators API readiness, and go/no-go gates.

## Frozen contract (additive; Overseer)
`SearchNutrientsResponse.consideredProducts: number` and `.truncated: boolean`. `eligibleProducts` now counts within the
considered set.

## Tasks
- **R0, research** (general-purpose, read-only web, free public primary sources only).
  - Writes `docs/m34-sources.md`: verified facts with URL, quote and access date for the articles; Amazon Associates site
    requirements; Cloudflare Workers/D1 free-tier and Access facts.
- **T1, platform-developer:** L1 (worker plus test).
- **T2, frontend-developer:** L2-L5, Learn, trust pages, SEO, polish and tests. Runs after R0.
- **Overseer:** the launch checklist and integration.
- **QA:** one Opus review.

## Acceptance (frozen)
- **B1** L1-L5 are fixed with tests, and existing codes and ranking behaviour are unchanged.
- **B2** 10 distinct, substantive articles with their own URL and metadata, sourced, linked internally and marked as drafts.
- **B3** Trust pages describe only current capabilities, with no Amazon affiliation claims and owner/legal placeholders
  explicit.
- **B4** Titles, descriptions, canonical URLs, Open Graph, sitemap (public pages only), robots and noindex boundaries are
  verified by tests. The preview is never indexable.
- **B5** The public build has no synthetic data, and the preview stays locked off loopback.
- **B6** Ranking, compare, URL state, no autocomplete and the hidden price metrics are preserved, as are accessibility and
  contrast in both themes.
- **B7** `docs/launch-checklist.md` is complete with go/no-go gates and owner actions.
- **B8** Independent Opus QA PASS.
