# M43: production deployment readiness (local only; NOT deployment, publication or legal approval)

> **Superseded for launch by `docs/m44-launch-runbook.md` (2026-10-25):** the Privacy wording is now state-independent, so one build serves launch and rollback; the two-build procedure in §3 and §6 step 2 and 9 is retired.

**Start gate:** HEAD `b6beec0` (contact explicit-recipient fix committed), tree clean.

**Boundaries:**
- No deploy, DNS, Cloudflare remote actions, Gmail access, emails, secrets, deletion of the temporary Worker, staging or
  commits.
- Operator: "an individual operating under the ValueScope name". Nothing personal is published.

## 1. Repository and deployment audit (2026-10-22)
| Check | Result |
|---|---|
| Worker name and entry | `valuescope`, `src/index.ts` (both production configs) |
| Static assets and `/api/*` | `assets.directory ../web/dist`, `run_worker_first: ["/api/*"]`, SPA not-found handling |
| Mode | `VALUESCOPE_MODE=website_first`, `SCRAPING_ENABLED=false`. Search answers 429 `search_capacity_reached` (`scraping_disabled`); product, search and recent-query routes return 404; admin returns 404 |
| Exposure | `workers_dev:false`, `preview_urls:false`, no `routes`; the domain is attached separately (§6) |
| Disabled infrastructure | No D1, queues, crons, providers or secrets in either production config (config tests enforce this) |
| Contact config | `wrangler.production.jsonc` has no binding, so the form fails closed. That is the rollback config. `wrangler.production.contact.example.jsonc` is the same config plus one `send_email` binding and `CONTACT_TO_ADDRESS`, both holding the placeholder |
| Private files | `wrangler.production.contact.jsonc`, `wrangler.contact-test.jsonc` and `.contact-test-token` are gitignored and not tracked |
| Build output (`web/dist`, fresh) | `index.html`, hashed JS/CSS, `_headers`, `robots.txt` (disallows `/api/`, `/search`, `/compare`, `/product/`), `sitemap.xml` with 18 `https://valuescope.shop` URLs, `favicon.svg`, no source maps |
| Bundle scan | No email addresses, `workers.dev`, `localhost`, `example.invalid`, `CONTACT_TO_ADDRESS`, synthetic or preview strings. `[LEGAL REVIEW]` and `[OWNER REVIEW]` strings ARE present; they render on the trust pages (§5 C) |
| Canonicals and SEO | Set client-side per route (`web/src/site/seo.ts`) from the single origin `https://valuescope.shop`. Crawlers that do not run JS see only the generic title and description; this is accepted for the SPA design |
| Headers | `_headers`: nosniff, `no-referrer`, `DENY`, `frame-ancestors 'none'`, Permissions-Policy, immutable `/assets/*`. Meta CSP: `connect-src 'self'`. No HSTS (owner decision) |
| Rollback path | The `valuescope` Worker already exists (owner-deployed binding-free on 2026-10-20, not reachable), so `wrangler rollback` has a target. Redeploying `wrangler.production.jsonc` returns to fail-closed contact. Removing the custom domain takes the site offline |

## 2. Contact activation readiness
**Code (QA PASS, commit b6beec0; re-checked here):**
- The recipient comes only from `CONTACT_TO_ADDRESS` (`worker/src/http/contact.ts` `contactTransportFrom`). It must be
  one plain address; anything else makes the form unavailable without sending.
- The binding pins `destination_address` and `allowed_sender_addresses: ["contact@valuescope.shop"]`.
- The outgoing message is exactly `{to, from: contact@valuescope.shop, replyTo: <validated visitor email>, subject,
  text}`. Unknown visitor keys (`cc`, `bcc`, `headers`, `to`, `from`, …) are rejected with 400. A provider error
  becomes a plain 503 with no detail.
- **Frontend** (`web/src/pages/ContactForm.tsx`):
  - The form is usable only after `GET /api/contact` returns `{available:true}`.
  - "Message sent" appears only for a 202 with `accepted:true`.
  - A 503 switches the form to unavailable.
  - Nothing is stored in the browser.

**Local rehearsal** (`wrangler dev --local`, fresh `web/dist`, emulated binding with the placeholder address):

| Config | `GET /api/contact` | Valid POST | Honeypot POST | POST with a `cc` key |
|---|---|---|---|---|
| `wrangler.production.contact.example.jsonc` | `{"available":true}` | 202 | 400 | 400 |
| `wrangler.production.jsonc` | `{"available":false}` | 503 `service_unavailable` | not run | not run |

Pages, `robots.txt` and `sitemap.xml` returned 200. `/api/recent-queries`, `/api/admin/budget` and
`/api/products/...` returned 404, and search returned 429 `search_capacity_reached`.

**Private production config:**
- The owner prepares it (§6 step 1) by copying the example and setting both placeholders to the verified Gmail
  destination.
- It never needs to be displayed or committed. Its checks print only counts.
- The deploy output lists the var's value, so do not paste it anywhere.

## 3. Retention and Privacy
- **Retention:** owner-confirmed active (`docs/m38-gmail-retention.md`). Labels, filter, dry run, first live run (0
  threads trashed) and the monthly trigger are all done. The first scheduled run still needs checking.
- **Privacy statements that must change when contact delivery goes live.** These are proposals only. Nothing is
  changed, and every `[LEGAL REVIEW]` marker stays.

| `web/src/pages/ContentPages.tsx` | Current | Proposed (after production delivery is verified) |
|---|---|---|
| l.128 | "The contact form is currently switched off and nothing is sent. The mailbox clean-up described below is not running yet either." | Delete the bullet. |
| l.128, interim (rollback build only) | same | "The contact form is currently switched off and nothing is sent. The monthly mailbox clean-up described below is already running." |
| l.130 | "When the contact form is switched on, your message will be delivered … A monthly clean-up will move … Messages under a legal hold will be kept …" | "Your message is delivered by Cloudflare's email service to the operator's Gmail mailbox. The ValueScope website stores no message bodies. A monthly clean-up moves conversations whose latest message is at least three calendar months old to the mailbox's Trash, so a conversation can stay in the active mailbox for up to about four months. Gmail permanently deletes Trash after up to 30 days. Copies in Google's own backup systems are governed by Google's policies, and ValueScope does not control them. Messages under a legal hold are kept as long as legally necessary. Please do not include health or other sensitive information in your message." `<Legal />` kept |
| l.137 | "How contact messages will be handled is described under Contact form above." | "How contact messages are handled is described under Contact form above." |
| l.143 | "… and, once the contact form is switched on, what you type into it … Cloudflare, which hosts the site and will deliver contact messages … When the contact form is switched on, your message will also be held by Gmail …" | "… and what you type into the contact form (name if given, email address, subject and message). Cloudflare, which hosts the site and delivers contact messages, … Your message is also held by Gmail, the email provider that hosts the operator's mailbox, under Google's policies." |
| `ContactForm.tsx` l.16 (optional) | "The contact form is not available yet." | "The contact form is not available at the moment." |

- **Already stale (owner decision):** the l.128 phrase "The mailbox clean-up … is not running yet" is no longer true,
  because retention is active. The site is not public, so this misleads no one yet. It must not ship as is.
- **For counsel:** whether the Privacy page should mention that unthreaded visitor replies are not cleaned
  automatically (`docs/m38-gmail-retention.md`, Limitations).
- **Timing problem:** delivery can only be verified on the public domain, because the Worker has no other URL. §6
  therefore puts the present-tense Privacy build into the launch deploy itself, with a prepared rollback build.

## 4. Local verification (2026-10-22)
- **Web:**
  - `npm run typecheck` passed.
  - `npx vitest run`: 505/505 passed.
  - `npm run build` succeeded.
- **Worker:**
  - `npm run typecheck` passed (4 projects).
  - `npx vitest run`: 3,912 passed, 7 skipped, 1 failed.
  - The failure is the known baseline `test/unit/providers/secrets.test.ts` "repo scan of test/fixtures", which is
    documented separately and untouched.
  - The contact, harness, emulator and production-config tests all pass.
- **Configuration:** `wrangler types` (scratch output) passed for both production configs on 2026-10-21. Both configs
  passed the local `wrangler dev` rehearsal above.
- **Not run:** `wrangler deploy --dry-run`, which is denied to agents.

## 5. Publication GO/NO-GO
**Technical: GO for a deploy that is not publicly reachable.** Public launch: **NO-GO** until items in B and C are
closed. QA PASS is not legal clearance.

**A. Completed and verified**
- Website-first Worker and SPA, with an empty catalog and disabled search; tests and build pass.
- Ten articles are owner-approved.
- Contact explicit-recipient fix: QA PASS, emulator regression and local rehearsal. Workers Free delivery was proven
  on the temporary Worker (202, delivered to Gmail, no paid onboarding).
- Gmail retention is active (owner-confirmed).

**B. Technical blockers before public launch**
1. Private production contact config (§6 step 1). This is owner-only.
2. Privacy present-tense build (§3 wording, once approved), plus a rollback build with the current wording.
3. `PUBLICATION_DATE` in `web/src/site/publication.ts` must be set to the launch date, then rebuilt.
4. The temporary Worker `valuescope-contact-test` (`workers_dev:true`, token-gated) should be deleted before launch.
   This needs the owner's approval.
5. First scheduled retention run: check it when it happens. This is monitoring only and does not block launch.

**C. Legal and owner decisions**
1. Eight `[LEGAL REVIEW]` markers and one `[OWNER REVIEW]` marker are visible on the trust pages, and the
   "Editorial draft, pending owner review" banners are still shown. Publishing them visibly is an owner decision;
   removing them needs counsel and owner approval (`docs/m42-publication-closeout.md` §4).
2. Brand-only operator identification, any assumed-name filing, L1 enforceability, no governing-law clause (G1), and
   the rights regime. These are counsel questions.
3. Privacy wording in §3: the launch (present-tense) wording, and the interim rollback wording that corrects the stale clean-up sentence.
4. **Operator anonymity risk outside the site:** the git remote is a GitHub repository under a personal account name.
   All 51 commits carry a personal author name and email. If that repository is or becomes public, it links the site
   to the operator. Check its visibility. Fixing existing history would need a rewrite, which is not done here.
5. `www` handling: either leave it unattached, or add a 301 Redirect Rule (decided earlier: redirect).

**D. Remote actions needing explicit authorisation:** §6 steps 3, 5, 6, 8, 9 and 10, and deleting the temporary
Worker.

**E. Post-deployment smoke tests and rollback:** §6 steps 6-10.

## 6. Deployment runbook (owner-run; each remote step needs separate approval)
All commands run from `worker/` unless noted. Never paste output that shows the Gmail address or a workers.dev URL.

### Before publication (the site stays unreachable)
1. **Private contact config** (local):
   ```sh
   cp wrangler.production.contact.example.jsonc wrangler.production.contact.jsonc
   # edit the copy: replace BOTH "verified-recipient@example.invalid" with the verified Gmail destination
   grep -c 'verified-recipient@example.invalid' wrangler.production.contact.jsonc   # 0
   python3 -c 'import re;s=open("wrangler.production.contact.jsonc").read();a=re.findall(r"\"destination_address\"\s*:\s*\"([^\"]+)\"",s);b=re.findall(r"\"CONTACT_TO_ADDRESS\"\s*:\s*\"([^\"]+)\"",s);print("match:",len(a)==1 and a==b)'   # match: True
   grep -c '"workers_dev": false' wrangler.production.contact.jsonc; grep -c '"preview_urls": false' wrangler.production.contact.jsonc   # 1, 1 (0 may only mean different spacing: look, without pasting)
   grep -cE '"(routes|route|d1_databases|queues|triggers)"' wrangler.production.contact.jsonc   # 0
   git -C .. status --short   # must NOT list wrangler.production.contact.jsonc
   ```
2. **Builds** (local). Two builds are needed, both with `PUBLICATION_DATE` set:
   - **Contact rollback build:** Privacy says the form is switched off, with the l.128 sentence corrected to say the
     mailbox clean-up is active (owner-approved interim wording; the current text must NOT ship, see §3). Save it
     outside the repo:
     ```sh
     (cd ../web && npm run build) && rm -rf ~/valuescope-dist-rollback && cp -r ../web/dist ~/valuescope-dist-rollback
     ```
   - **Launch build:** the present-tense Privacy wording (§3), committed after owner approval:
   ```sh
   (cd ../web && npm run typecheck && npx vitest run && npm run build)
   grep -rhoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' ../web/dist | sort -u   # expect nothing
   grep -rlE 'workers\.dev|example\.invalid|localhost' ../web/dist                      # expect nothing
   ```
3. **Deploy the contact-enabled production Worker** (remote; not yet public, because there is no domain and
   `workers_dev` is false):
   ```sh
   npx wrangler deploy --config wrangler.production.contact.jsonc   # confirm the name is "valuescope"
   npx wrangler deployments list --config wrangler.production.contact.jsonc   # new version listed
   ```
   In the dashboard, Workers & Pages → `valuescope` → Settings should show: a `CONTACT_EMAIL` email binding, vars
   `CONTACT_TO_ADDRESS`, `SCRAPING_ENABLED` and `VALUESCOPE_MODE`, no D1, Queues or Cron, no workers.dev or preview
   URLs, and no secrets.
4. **Delete the temporary test Worker** (remote; separate approval), from `worker/`:
   `npx wrangler delete --config wrangler.contact-test.jsonc` (or `--name valuescope-contact-test` if the private config
   is gone). At the prompt, confirm it names `valuescope-contact-test`, NOT `valuescope`. Then remove the `~/.valuescope-contact-test-*` files and the
   test private files.

### Publication (makes the site publicly accessible)
5. **Attach the domain** (M35 plan §G):
   - Dashboard → `valuescope` → Domains & Routes → Add → Custom domain → `valuescope.shop`.
   - First check for conflicting apex and `www` DNS records.
   - Optionally add the `www` 301 Redirect Rule.
   - The config has no `routes`. Whether a later `wrangler deploy` keeps a dashboard-added custom domain is
     UNVERIFIED, so re-check Domains & Routes after every redeploy.
6. **HTTPS and routing:**
   ```sh
   dig +short valuescope.shop
   curl -sI https://valuescope.shop/ | head -20     # 200 plus the _headers security headers
   curl -sI http://valuescope.shop/                 # redirect to https
   ```
7. **Smoke tests:** M35 plan §I. That covers all pages, the 10 articles, `robots.txt`, `sitemap.xml` (18 URLs), the
   API 429/404/405 checks, noindex on `/search`, `/compare` and `/product`, and a bundle check. Then:
   ```sh
   curl -s https://valuescope.shop/api/contact; echo   # {"available":true}
   ```
8. **One real contact submission** through the `/contact` page in a browser, using a test subject such as
   "Launch check":
   - The page shows "Message sent".
   - In Gmail, the message arrives (check Inbox and Spam) with the `[ValueScope contact]` prefix.
   - "Show original" shows From `contact@valuescope.shop`, and Reply goes to the address entered. Note SPF and DKIM.
   - The ValueScope/Contact label is applied by the filter.
9. **Rollback if contact fails.** If the contact rollback build from step 2 does not exist, remove the custom domain
   instead (whole-site rollback). Never redeploy a build whose Privacy text is inaccurate. With the rollback build, the
   form goes back to fail-closed:
   ```sh
   rm -rf ../web/dist && cp -r ~/valuescope-dist-rollback ../web/dist   # "switched off" Privacy wording
   npx wrangler deploy --config wrangler.production.jsonc
   curl -s https://valuescope.shop/api/contact; echo   # {"available":false}
   ```
   - Whole-site rollback: remove the custom domain (fastest).
   - To return to the previous version: `npx wrangler rollback --config wrangler.production.jsonc`.
10. **Logs and privacy:**
    - Observability is not enabled in config, and the handlers log nothing.
    - Do not enable Workers Logs or `wrangler tail` on production without a privacy review: the request bodies of
      contact POSTs would be visible to a tail.
    - In the dashboard, confirm there are no Logpush jobs or Workers Logs.
    - Do not paste deploy output that lists the var's value, or any workers.dev URL.

## 7. QA
See the M43 entry in `docs/agent-log.md`. A QA PASS does not authorise deployment or publication.
