# ValueScope first-launch checklist (M34; nothing here has been executed)

Every step is human-run and needs the owner's explicit approval. Agents never deploy, create resources, set secrets or
apply remote migrations.

**Detail sources:**
- `docs/deployment-readiness.md` (M8) has the bindings, crons, secrets, rollout and rollback. Its migration list (§2.6) is
  stale; use §5 below.
- `docs/m34-sources.md` has the Cloudflare and Amazon facts. IDs such as C12 and B15 below refer to entries there.

**Launch scope:** a content-and-tool site with an honest, empty public catalog.
- `SCRAPING_ENABLED="false"`.
- Live transport unwired.
- No affiliate links.
- No prices.

## 1. Domain and DNS
- [ ] **Confirm the domain.** Confirm `valuescope.shop` is registered to the owner, with auto-renew and registrar lock on.
  It is the build default `VITE_SITE_ORIGIN` but is unconfirmed.
- [ ] **DNS.** Put DNS on Cloudflare: Custom Domains need an active Cloudflare zone (C10).
- [ ] **Hostnames.** Decide the canonical host (apex or `www`) and redirect the other one.
  - Build with `VITE_SITE_ORIGIN` set to the chosen origin.
  - Canonicals, `og:url` and `sitemap.xml` all derive from it.
- [ ] **Worker binding.** Attach the domain to the `valuescope` Worker as a Custom Domain, which covers all paths and issues
  a certificate (C10, C11).
  - This is a reviewed `wrangler.jsonc` change, made only at launch.
  - Today the config has no routes, by design.
- [ ] **Email.** Decide on a contact mailbox for the domain (needed for §2).

## 2. Owner details and approvals (blocking)
- [ ] **Owner markers.** Resolve every `[OWNER REVIEW]` marker. To list them:
  `grep -rn "OWNER REVIEW" web/src`
  - Operator name or entity, jurisdiction, contact address or email, effective dates.
- [ ] **Legal review.** Have every `[LEGAL REVIEW]` clause in Privacy and Terms reviewed by a qualified professional. Those
  pages are drafts, not final legal text.
- [ ] **Articles.** Editorial review of all 10 `/learn` articles and the trust pages. Remove the "Editorial draft" status
  only after review.
  - Resolve each `[REVIEW: …]` flag.
  - Re-check the quotes marked "as returned" in `m34-sources.md` against the primary pages. ODS and eCFR could not be read
    in M34.
- [ ] **Privacy accuracy.** The Privacy page must match the deployed behaviour: IP hashes are salted only once `IP_HASH_SALT` is set; query texts are never shown to other visitors; the
  query log and retention.
- [ ] **OFF user agent.** Set a real contact before any OFF traffic: `OFF_USER_AGENT` is still `(contact pending)`.

## 3. Builds: public vs private preview
- [ ] **Public build.**
  ```
  cd web && VITE_SITE_ORIGIN=https://<host> npm run build
  ```
  Output goes to `web/dist`, which the Worker serves as assets.
  - The bundle test proves there are no fixtures.
  - `dist/sitemap.xml` and `dist/robots.txt` must name `<host>`.
- [ ] **Preview build.** `npm run build:preview` writes to `web/dist-preview`.
  - It is NEVER deployed to the public Worker.
  - It renders only on loopback and is noindex.
- [ ] **Hosted preview (optional).** Deploy it only as a separate Worker or Pages project on its own hostname, behind
  Cloudflare Access with an allow-list policy (C24).
  - The loopback guard would show "Preview locked" there. Allowing the preview host needs a reviewed code change plus
    Access, never one without the other.
  - The Zero Trust Free seat limit is UNVERIFIED (C23 counts seats per authenticated user); check it in the dashboard.

## 4. Environment, secrets and permissions
- [ ] **Vars.** `SCRAPING_ENABLED="false"`, the only var. `PRUNE_APPLY` stays unset (dry run).
- [ ] **Secrets** (`wrangler secret put`, owner only):
  - `ADMIN_TOKEN`: admin routes return 404 while it is unset.
  - `IP_HASH_SALT`: before public traffic.
  - Do NOT set `BRIGHT_DATA_API_KEY` (gate G-LIVE-SCRAPE).
  - `FDC_API_KEY` is optional and only matters once nutrition enrichment is enabled.
- [ ] **Token.** Use a Cloudflare API token scoped to this account, limited to Workers, D1 and Queues. 2FA must be on the
  account.
- [ ] **Leak check.** `wrangler secret list` shows only the expected names, and no secret appears in the repo or bundle.

## 5. Remote D1 (production database)
- [ ] **Create resources.**
  - Create the D1 database: the Free plan allows 10 databases, 500 MB each and 5 GB in total (C12).
  - Put its id into a reviewed config change. The placeholder id must never be deployed.
  - Create the queues `vs-search`, `vs-nutrition` and both DLQs. Queues are on the Free plan with 10,000 operations a day
    and 24 h retention (C15, C16). An absent DLQ is auto-created (C17).
- [ ] **Before applying.**
  - Run `wrangler d1 export` (C21).
  - Record a Time Travel bookmark: 7-day retention on Free (C20).
- [ ] **Apply in order, never skipping:**
  1. `0001_init`
  2. `0002_job_failure_provider_disabled`
  3. `0003_nutrition_nutrients`
  4. `0004_label_evidence`
  5. `0005_label_source_key`

  Command: `wrangler d1 migrations apply <db> --remote`. It prompts for confirmation and records progress in
  `d1_migrations` (C18, C19).
  - Failure and transaction behaviour is UNVERIFIED; stop at the first error.
- [ ] **After applying.** `wrangler d1 migrations list <db> --remote` shows all five applied, with no pending.
- [ ] **Staging first.** Do all of this in staging (the `vs-staging-` prefix, its own D1) before production, per
  `deployment-readiness.md` §3.1.

## 6. Smoke tests (after each deploy)
- [ ] `GET /api/health` returns 200 with `ok:true`.
- [ ] Query privacy:
  - `GET /api/recent-queries` returns 404.
  - A capacity-exhausted response carries `suggestions: []`.
  - No other visitor's query text appears on any page.
- [ ] Pages:
  - `/`, `/learn`, one article, `/methodology`, `/privacy`, `/terms`, `/contact` and `/affiliate-disclosure` render on a
    deep link and on reload (SPA fallback).
  - An unknown path renders the 404 page with noindex.
- [ ] `/robots.txt` and `/sitemap.xml` are served, with the correct host and no `/search`, `/product` or preview URLs.
- [ ] View-source and the JS bundle contain no "Synthetic" strings. The preview banner is absent.
- [ ] Search:
  - A search returns the honest empty/unavailable catalog state.
  - No prices or price metrics are visible anywhere.
  - No outbound provider traffic: Bright Data/USDA/OFF are not called while scraping is off.
- [ ] `/api/admin/*`:
  - Returns 404 while `ADMIN_TOKEN` is unset.
  - Once it is set, returns 401 without a bearer token and 403 with a wrong one. Repeated failures give 429.
- [ ] Light and dark themes and a 390 px mobile width checked by eye. Keyboard tab order on home and search.
- [ ] SEO rendering. Titles, descriptions, canonicals, Open Graph and JSON-LD are set client-side (SPA); the static
  `index.html` carries only defaults.
  - Use a search engine's URL inspection to confirm rendered pages are indexed with the right title and canonical.
  - If not, prerendering the public content routes is a follow-up task (not done in M34).

## 7. Rollback
- **Code.** `wrangler rollback` to the previous version (C22). It does not change D1 or queues, and it is blocked if a
  connected resource was deleted or modified.
- **Schema/data.**
  - There are no down migrations. Use a Time Travel restore to the recorded bookmark (C20). This is destructive and
    in-place, and it returns an undo bookmark.
  - Alternatively, apply a forward-fix migration.
- **Kill switches** (`deployment-readiness.md` §3.2):
  - Scraping is already off.
  - Remove the Custom Domain to take the site offline.

## 8. Costs and free tier (expected launch cost: $0 plus the domain)
- **Workers Free:**
  - 100,000 requests a day (C1).
  - 10 ms CPU per request (C2).
  - Static-asset requests are free and unlimited (C6).
  - Over-limit behaviour is UNVERIFIED.
- **D1 Free:** 5 M rows read and 100 k rows written a day. Queries fail until 00:00 UTC once a limit is hit (C13, C14).
- **Queues Free:** 10,000 operations a day (C15). That traffic only exists if searches enqueue work; with scraping off
  it is minimal.
- **Crons:** 3 of the 5 allowed on Free (C4).
- **Bright Data:** no spend. Its key is unset and transport unwired; the free allowance is untouched.
- [ ] **Billing alert.** Set a Cloudflare billing notification, and stay on the Free plan unless the owner chooses
  otherwise.

## 9. Amazon Associates and Creators API (what a website cannot do on its own)
- **Owner action.**
  - Apply for Associates. The disclosure phrase "As an Amazon Associate I earn from qualifying purchases." goes live only
    after acceptance (B4); the inactive template is on `/affiliate-disclosure`.
  - Never misrepresent the relationship (B5).
- **Genuine traffic and qualifying referrals.** 3 qualifying sales within 180 days of applying, then review (B1, B2).
  - Real, organic visitors are required. No self-purchases (B10) and no artificial clicks (B9).
  - The 2026-04-14 shipped-and-paid rule is UNVERIFIED.
- **Amazon review.** Amazon may crawl the site (B6) and checks suitability (B8). Ten articles and a finished site do NOT
  guarantee approval.
- **Creators API.** Access needs 10 qualifying sales in the past 30 days (B21). Credentials are account-specific and are
  never stored in the repo.
- **Design constraints to resolve before any Amazon data is shown:**
  - **Images:** must not be stored or cached (B15). The "one stored optimised cover thumbnail" preference is therefore
    NOT permitted under the licence as read. Use Amazon-hosted images via the API, linked to the product page (B17).
  - **Prices:** may be shown only under conditions not yet captured (B12). They need a date/time stamp and the exact
    disclaimer (B13). Non-image content may be cached for at most 24 h (B14). No price tracking or alerts (B18).
  - **Lowest price:** a price comparison must show the lowest new price, and the lowest used price if Amazon provides it
    (B19).
  - **Reviews:** no Amazon reviews or star ratings (B20).
  - **Owner and legal judgement needed:** whether price-per-nutrient ranking counts as "price comparison" or "tracking".
  - **Data source:** all Amazon content must come from Creators/PA API (B16). Bright Data-scraped listing data must not be
    shown as Amazon content after joining; the owner must decide how scraped data relates to the agreement.

## 10. Go/no-go gates
| Gate | Go when |
|---|---|
| G1 Domain | §1 is complete and `VITE_SITE_ORIGIN` matches the live host |
| G2 Owner and legal | No `[OWNER REVIEW]` or `[LEGAL REVIEW]` markers remain; written sign-off is recorded |
| G3 Editorial | All articles are reviewed, `[REVIEW: …]` flags are resolved and draft status is removed deliberately |
| G4 Build | Typecheck, tests, the public build and the bundle/fixture test pass on the release commit |
| G5 Staging | Staging is deployed, migrations 0001-0005 applied and §6 smoke tests pass |
| G6 Secrets | Only the expected secret names are set; no Bright Data key |
| G7 Rollback ready | A version to roll back to exists, plus a D1 export and Time Travel bookmark |
| G8 Preview | Not deployed, or deployed only behind Access on a separate hostname |
| G9 Amazon | NOT a launch gate. No affiliate links, disclosure activation or Amazon data until approval and §9 are resolved |

Launch proceeds only when G1 through G8 are all "go". Any "no-go" stops the launch.
