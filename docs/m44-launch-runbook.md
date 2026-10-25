# M44 Minimum viable public launch: readiness and runbook

Status (2026-10-25): local work complete. Nothing has been deployed, no DNS has been changed and no email has been
sent. Every remote step below needs the owner's separate explicit approval. A QA PASS is neither legal clearance nor
authorisation to deploy.

## 1. What a visitor gets at launch
An independently operated educational website (website-first mode):
- the homepage;
- the 10 approved Learn articles;
- About, Methodology, Privacy, Terms, Contact and Affiliate disclosure;
- a working contact form once the contact-enabled Worker is deployed.

Product search, rankings and comparison are described as being developed. They are never shown as working. The
catalog is empty, acquisition is off (`SCRAPING_ENABLED=false`), and there is no D1, no queues, no crons and no
provider calls. `/search` still exists (noindex) and answers honestly that new searches are switched off. It is no
longer linked from the header or footer.

## 2. Content decisions applied (M44)
- **Removed from every public page:** draft banners, the footer "editorial draft" sentence, all 8 `[LEGAL REVIEW]` and
  1 `[OWNER REVIEW]` markers, and the inactive Amazon Associates template. The template phrase is kept here only:
  "As an Amazon Associate I earn from qualifying purchases."
- **Disclaimer clauses kept as written** (they were already qualified): information only / not medical advice,
  accuracy, trademarks, and limitation of liability with the "cannot be excluded by law" carve-out. There is still no
  governing-law clause (decision G1). Nothing claims legal review or counsel approval.
- **Affiliate page:** "Affiliate links and commissions are not active."
- **Privacy, contact form:** one present-tense wording that is true whether or not the form is switched on:
  - the Contact page shows whether the form is available, and nothing can be sent while it is not;
  - messages go to the operator's designated Gmail mailbox, and the server neither stores nor logs them;
  - a monthly clean-up runs, with eligibility after three calendar months since the latest message;
  - a reply restarts the period;
  - eligible threads move to Trash, about four months at most in the active mailbox, and Gmail Trash is ordinarily
    deleted about 30 days later;
  - a legal hold suspends the clean-up, and unthreaded replies are handled by hand;
  - the localStorage paragraph is unchanged and exact.

  **Consequence: ONE build serves both launch and rollback.** The M43 two-build procedure, and its ordering problem,
  are retired: rolling back the contact form changes only the Worker config, never the Privacy text.
- **Homepage, About and Methodology** are reframed: what ValueScope offers today (guides, methodology, contact) and what
  is being developed. The article author in the structured data is now "ValueScope".
- **Articles are unchanged.** "How ValueScope reads labels" describes the designed process in the present tense, while
  the site-wide footer and the About and Methodology pages state that rankings are not available yet. Rewording the
  article is the owner's editorial call and is not a blocker.

## 3. Blocking status
**Nothing technical blocks publication** once the owner sets `PUBLICATION_DATE` (step 3), approves the remote steps and
confirms that `valuescope.shop` is a zone in the same Cloudflare account.

Not blockers (owner may act at any time):
- **Repository visibility.** The git remote and every commit carry personal identifiers. If the repository is public,
  it links the operator to ValueScope. Check that it is private. This was not verifiable locally (`gh` is not installed).
- **First scheduled Gmail retention run:** check `lastRunSummary` after day 1 of next month (`docs/m38-gmail-retention.md`).

### Legal: what is an obligation and what is uncertain (not legal advice)
- **Obligations that apply only when triggered, and are not triggered by this launch:**
  - Affiliate links would require a clear and conspicuous disclosure near the links (FTC Endorsement Guides,
    16 CFR Part 255).
  - Amazon's Operating Agreement requires the Associate statement above once the operator is an Associate.
  - The affiliate page already promises an update before any link appears.
- **Already met by the current text:** California's online privacy law (CalOPPA) is the commonly cited reason a site
  collecting contact details needs a conspicuous privacy policy with categories, an effective date and a Do Not Track
  statement. The Privacy page has all of these, and the footer links to it.
- **Uncertain, and the owner may consult counsel:**
  - whether brand-only operator identification suffices in every visitor's jurisdiction;
  - whether an assumed-name (DBA) filing is needed, especially once income starts;
  - how enforceable the liability limitation is;
  - having no governing-law clause;
  - which privacy-rights regime applies to non-US visitors.

  None of these is a technical or verified legal prerequisite for an informational site with no sales and no
  affiliate links. Forming an LLC, registering a business and Amazon approval are NOT launch prerequisites.

## 4. Runbook (owner-run)
Run commands from `worker/` unless noted. Never paste output that shows the Gmail address, a var value or a
workers.dev URL: `wrangler deploy` prints var values in its bindings list.

1. **Owner inputs (mandatory):**
   - choose the publication date, which is the day you will do step 5;
   - confirm that `valuescope.shop` is an active zone in this Cloudflare account (dashboard → Websites);
   - approve steps 4–8.
2. **Private contact config:** done locally in M44. `worker/wrangler.production.contact.jsonc` exists, is gitignored
   and has mode 600. Its recipient equals `destination_address`, it has no placeholders, and it has no routes, D1,
   queues or crons. Re-check without printing the address:
   ```sh
   python3 -c 'import re;s=open("wrangler.production.contact.jsonc").read();a=re.findall(r"\"destination_address\"\s*:\s*\"([^\"]+)\"",s);b=re.findall(r"\"CONTACT_TO_ADDRESS\"\s*:\s*\"([^\"]+)\"",s);print("match:",len(a)==1 and a==b,"placeholders:",s.count("example.invalid"))'   # match: True placeholders: 0
   git -C .. check-ignore -q wrangler.production.contact.jsonc && echo ignored            # ignored
   ```
3. **Set the date and build** (local, from the repo root):
   ```sh
   # edit web/src/site/publication.ts:  export const PUBLICATION_DATE: string | null = "YYYY-MM-DD";  (the real date)
   (cd web && npm run typecheck && npx vitest run && npm run build)
   grep -rhoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' web/dist | sort -u   # expect nothing
   grep -rlE 'workers\.dev|example\.invalid|localhost|LEGAL REVIEW|OWNER REVIEW|Amazon Associate|pending owner review' web/dist   # expect nothing
   find web/dist -name '*.map'                                                         # expect nothing
   grep -c 'effect on the date' web/dist/assets/index-*.js   # 0 once the date is set (1 means PUBLICATION_DATE is still null)
   grep -c 'YYYY-MM-DD' web/dist/assets/index-*.js           # substitute your real date: >= 1 (Vite emits it in backticks)
   ```
   If launch slips past that date, set the new date and rebuild before deploying. Never back-date it.
4. **Deploy the contact-enabled Worker** (remote; not public yet, because there is no domain and `workers_dev` is false):
   ```sh
   npx wrangler deploy --config wrangler.production.contact.jsonc   # name "valuescope"; do not paste the bindings list
   npx wrangler deployments list --config wrangler.production.contact.jsonc
   ```
   In the dashboard, `valuescope` → Settings should show:
   - the `CONTACT_EMAIL` binding, and the vars `CONTACT_TO_ADDRESS`, `SCRAPING_ENABLED` and `VALUESCOPE_MODE`;
   - no D1, Queues, Cron, secrets, workers.dev or preview URLs;
   - Observability and Workers Logs OFF.
5. **Connect the domain and www** (dashboard):
   - **Apex:**
     1. Websites → `valuescope.shop` → DNS. Note any existing apex or `www` record and remove only conflicting ones.
     2. Workers & Pages → `valuescope` → Settings → Domains & Routes → Add → Custom domain → `valuescope.shop`.
        Cloudflare creates the DNS record and the certificate.
   - **www:**
     1. In DNS, add `AAAA www 100::`, Proxied. This placeholder lets Cloudflare receive the request.
     2. Rules → Redirect Rules → create a rule from the template "Redirect from WWW to root". Use a 301, keep the
        query string, and target `https://valuescope.shop` with the path kept.
   - SSL/TLS → Edge Certificates → **Always Use HTTPS: On**. HSTS stays off, as already decided.
   - The dashboard names, the `100::` placeholder and the redirect template follow Cloudflare's documentation as last
     known; they were not verified against this account, so follow what the dashboard actually shows.
   - The config declares no routes. Whether a later `wrangler deploy` keeps the dashboard custom domain is UNVERIFIED,
     so re-check Domains & Routes after every deploy.
6. **HTTPS and public smoke tests** (any machine):
   ```sh
   curl -sI https://valuescope.shop/ | head -15            # 200 + nosniff, no-referrer, DENY, frame-ancestors, Permissions-Policy
   curl -sI http://valuescope.shop/ | grep -i location     # https://valuescope.shop/
   curl -sI 'https://www.valuescope.shop/privacy?x=1' | grep -iE '^(HTTP|location)'   # 301 -> https://valuescope.shop/privacy?x=1
   curl -s https://valuescope.shop/robots.txt              # Disallow /api/ /search /compare /product/ + Sitemap line
   curl -s https://valuescope.shop/sitemap.xml | grep -c '<loc>'   # 18
   curl -s https://valuescope.shop/api/contact; echo       # {"available":true}
   curl -s -o /dev/null -w '%{http_code}\n' https://valuescope.shop/api/recent-queries   # 404
   ```
   In a browser, open the home page, all 10 articles (the footer lists them), About, Methodology, Privacy (check the
   effective date), Terms, Contact and Affiliate disclosure.
7. **One real contact delivery test:** on `/contact`, send a message with the subject "Launch check".
   - The page shows "Message sent".
   - Gmail receives it, so check Inbox and Spam. The subject has the `[ValueScope contact]` prefix and the
     `ValueScope/Contact` label is applied.
   - "Show original" shows From `contact@valuescope.shop`, and Reply-To is the address you entered.
8. **Rollback:**
   - **Contact fails** (no delivery, or a 503): re-deploy without the binding. Use the same build; no Privacy edit is
     needed.
     ```sh
     npx wrangler deploy --config wrangler.production.jsonc
     curl -s https://valuescope.shop/api/contact; echo   # {"available":false}; the form shows "not available"
     ```
     Then re-check Domains & Routes.
   - **Site broken:** remove the custom domain in Domains & Routes, which takes the site offline fastest. Or run
     `npx wrangler rollback --config wrangler.production.jsonc` to return to the previous version.
   - Keep logging off: no `wrangler tail` or Workers Logs on production without a privacy review, because contact
     bodies would be visible.
9. **After launch:**
   - **Delete the temporary Worker** (separate approval):
     1. Run `npx wrangler delete --config wrangler.contact-test.jsonc` and confirm the prompt names
        `valuescope-contact-test`, NOT `valuescope`.
     2. Then delete `worker/wrangler.contact-test.jsonc`, `worker/.contact-test-token` and `~/.valuescope-contact-test-*`.
   - **Amazon Associates.** Apply when the site is public and stable:
     1. Read the current programme rules at affiliate-program.amazon.com and the Operating Agreement first. Requirements
        change, so nothing here is verified.
     2. Sign up there and list `https://valuescope.shop` as the website.
     3. Describe it truthfully: an educational site about nutrition labels and nutrient ratios, with product comparison
        in development.
     4. The application asks for your legal name, address and tax details. These go to Amazon only and are never
        published on the site.
     5. Place NO links and change NO page until you are accepted. Then update the Affiliate disclosure page (C8) and add
        the Associate statement before the first link appears.
     6. Amazon has historically required qualifying sales within a set period after acceptance, and Product
        Advertising API access has depended on referred sales. Confirm the current thresholds before planning on API
        access.

## 5. Verification (2026-10-25)
See the M44 entry in `docs/agent-log.md` for the test, build, bundle-scan, local rehearsal and QA results.
