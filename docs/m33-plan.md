# M33: public website foundation and nutritional ranking UI (local only; no deploy)

Start gate: M32 committed (`4fc081e`), tree clean apart from the untracked `website_images/`. Boundaries:
- No Amazon, Bright Data, USDA or OFF calls, and no external image downloads.
- No remote Cloudflare changes, deploys, installs or secret changes.
- No staging or commits.
- Missing/invalid semantics, the label gate and the ranking engine are frozen.
- No R2, and no stored product, label or gallery images.

## Audit (Overseer)
- **Frontend.** `web/` is Preact 10 plus Vite, with Vitest/jsdom tests. There is a single page today: `App.tsx`, the search
  state machine, `MetricPanel`, `ResultSections` and `ItemCard`. There is no router. Colour tokens have a contrast test.
- **Assets and CSP.** Static assets are served by the Worker (`wrangler.jsonc` assets) with SPA fallback, so path routes need
  no Worker change. The CSP in `web/index.html` allows Amazon-hosted images only (`m.media-amazon.com`,
  `images-na.ssl-images-amazon.com`).
- **API.**
  - `POST /api/searches` and `GET /api/searches/{id}` (E2, ranks 0 products until offer linkage exists).
  - `GET /api/searches/{id}/metrics?numerator&denominator&direction&limit<=100` (E1): the label-gated generalized engine.
    Price operands give `unverifiable`, net_mass gives `package_quantity_unverified`.
  - `GET /api/metrics/registry`: the canonical nutrients with label and unit, plus operands and presets.
  - `GET /api/products/{id}`: facts plus `nutrients`. No label evidence was exposed before M33.
- **Fixtures.**
  - `web/src/fixtures/sample.ts` and `m18-e2e-metrics.json` are synthetic/test data.
  - `real-demo.ts` and `real-profiles.json` (`?demo=1`) rank USDA reference foods. That conflicts with label-first
    eligibility on a public site, so it moves to the private preview only, clearly labelled.
- **Logo.** `website_images/valuesight_logo_original_eye_first_version_size.png` is 2720x1280 RGBA. It shows an eye with a "$"
  pupil and four tick marks, in teal `#1D9E75`. The wordmark "Value" is charcoal `#2C2C2A` and the rest of the wordmark is
  teal. The image sits inside a framed white card (`#D3D1C7` border).

## Decisions (user, 2026-10-19)
- **Name:** the site shows **ValueScope**. The eye mark is kept exactly. The wordmark is rendered "Value" (charcoal) +
  "Scope" (teal) in the same two-tone style. The PNG stays as the reference source.
- **Colour:** the palette adds the logo teal **#1D9E75**, alongside #36A34A, #9EC83D, #D9D83C and #F1CF32. No green darker
  than the logo teal.
- **Colour use:** greens and teal on white fail 4.5:1 for body text. Text therefore stays charcoal/black, or white in dark
  mode. Accents are used for fills, borders, focus rings and rank badges, with charcoal text on accent fills.

## Design
1. **Brand.**
   - An inline SVG recreates the mark (same geometry and proportions, teal, no card frame) plus the "ValueScope" wordmark.
   - A favicon is derived from the mark. The original PNG is not shipped.
   - Light and dark themes follow `prefers-color-scheme`. The neutral base is white, charcoal and black.
2. **Routing.**
   - A small in-house History-API router: no new dependency.
   - Routes: `/`, `/search`, `/product/:id`, `/compare`, `/learn`, `/about`, `/methodology`, `/privacy`, `/terms`,
     `/contact`, `/affiliate-disclosure`, plus a 404 page.
   - The header shows Search and Learn plus a menu. Every page has the footer.
3. **Search** (`/search?q=&num=&den=&dir=&view=&page=&f.*`).
   - No autocomplete; the query is submitted explicitly.
   - The two metric selectors (numerator and denominator) are searchable listboxes built from the registry.
   - **Option order:**
     - Nutrients available in this search come first, from `GET /api/searches/{id}/nutrients`.
     - Recently used nutrients follow, from per-browser `localStorage` (no server storage).
     - Registry preset operands come next.
     - "Browse all nutrients" is offered last.
   - Price and net-mass operands are hidden.
   - No results are shown until both selectors are set. Ranking always comes from E1, and reversing the sort sends
     `direction=lower_is_better`.
   - Items E1 marks unrankable are never shown as ranked. An empty result explains the E1 reason counts and suggests
     nutrients available in this search. The metric is never switched silently.
   - Card/table toggle. "Load more" reveals 24 at a time from at most 100 fetched results; the `results_truncated` notice is
     surfaced.
4. **Filters** (an explicit Apply button; a panel on desktop, a drawer on mobile).
   - Min/max thresholds apply to the selected operand amounts returned by E1. This filters display only; no recomputation.
   - "Label evidence" (all ranked items are label-derived and unverified) is shown as information.
   - Product form, dietary attributes and price range are disabled, each with an honest "not yet available" note.
5. **Product page.**
   - Summary-first, using the summary and `label` from `GET /api/products/{id}`.
   - Grouped, searchable nutrient table: macronutrients, vitamins, minerals, fats, other. Groups come from a presentation map
     keyed by registry id; unknown ids fall into Other.
   - Warnings: OCR unverified, missing data, extraction and variant (non-blocking).
6. **Compare.**
   - Checkboxes, at most 4, limited to the current search; cleared when the search changes.
   - A bottom bar, then `/compare?search=&ids=`. It shows the selected ratio and component nutrients by default, with a
     toggle for all nutrients.
   - Basis differences are flagged, never converted in the UI.
7. **Images.**
   - Hot-linked `ProductSummary.imageUrl` (Amazon-hosted, as already allowed by the CSP) with lazy loading and
     `referrerpolicy=no-referrer`, and a placeholder when absent.
   - No downloading, resizing or caching of Amazon images. Storing one optimised cover image waits on confirmation of
     Amazon licensing.
8. **Public vs private preview.**
   - The public build (`vite build`) contains no fixture data; a bundle test enforces this.
   - The private preview (`vite build --mode preview`, `outDir dist-preview`) bundles a fixture `ApiClient` with clearly
     labelled synthetic products.
     - It ranks them through the real worker domain engine; there is no separate frontend maths.
     - It renders only on loopback hosts and otherwise fails closed to a locked notice.
     - Every page has a "Synthetic preview data" banner and `noindex`.
   - A hosted preview would need Cloudflare Access plus deploy approval; it is out of scope for M33.
9. **SEO and accessibility.**
   - Per-route titles and descriptions, and a canonical `https://valuescope.shop` path.
   - `robots.txt`: public pages allowed, `/api/` disallowed. The preview build is noindex.
   - Semantic landmarks, a skip link, visible focus, ARIA listbox/combobox patterns, a table with `scope` headers, and
     contrast tests for both themes.
10. **Trust content.** About, Methodology (label-first eligibility, OCR uncertainty, bases, missing data, limits), Privacy,
    Terms, Contact and Affiliate disclosure.
    - Owner-dependent details are marked `[OWNER REVIEW]`.
    - No claim of Amazon Associates approval or API access, and no invented citations or credentials.

## Frozen contracts (additive; Overseer)
In `packages/contracts/src/public/metrics.ts`:
- `SearchNutrientsResponse` and `SearchNutrientAvailability`, for `GET /api/searches/{id}/nutrients`.
- `ProductLabelView`, as `GetProductResponse.label?`.

Nothing existing changes.

## Tasks
- **T1, platform-developer.** Worker additive reads only: the nutrients route (reusing the M29 label-gate reads) and the
  `label` field on the product handler, with tests. No migration, and no change to ranking or the engine.
- **T2, frontend-developer.** Everything under `web/` (site, router, branding, pages, preview mode, tests).
- **QA.** One Opus review at the end.

## Acceptance (frozen)
- **A1** The real logo mark is integrated in both themes, with the palette as decided.
- **A2** All 11 routes plus a 404 render, with navigation, deep links and back/forward.
- **A3** Search has no autocomplete. Both selectors are populated from the registry and availability. Any nutrient pair is
  requestable. Results come only from E1, never with a client-side ratio.
- **A4** Cards/table, sorting direction, Load more, Apply-only filters, and empty explanations without metric switching.
- **A5** The product page carries label provenance, OCR "unverified" labelling and grouped searchable nutrients.
- **A6** Compare has at most 4 products from the current search and clears on a new search.
- **A7** URL state round-trips: query, metric, direction, view, page and filters.
- **A8** The public bundle has no fixtures, invented prices or affiliate claims. The preview fails closed off loopback.
- **A9** USDA/OFF-only products never rank or count as available. Missing/invalid semantics are unchanged.
- **A10** Typecheck, focused tests and the production build pass. Accessibility and contrast tests pass in both themes.
  Visual check at desktop and mobile widths where tooling allows.
- **A11** Independent Opus QA PASS.
