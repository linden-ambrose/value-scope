# ValueScope owner-action checklist (M36; supersedes `docs/m35-deployment-plan.md` §M)

> **M37 update (2026-10-20):**
> - B1, B2, B3, B4, B7 and the B9 mechanism are applied.
> - The C1-C8 drafts are in the pages, with `[LEGAL REVIEW]` kept.
> - The article flags are re-verified and corrected.
> - The current marker table, the owner approval checklist and GO/NO-GO are in
>   **`docs/m37-legal-editorial-review.md`**, which supersedes sections B and C below for status. The contact activation
>   steps below remain valid.

Status as of the M36 working tree. Line numbers refer to `web/src/pages/ContentPages.tsx` unless stated. Every proposed
wording below is a DRAFT for the owner, and the legal items also need a lawyer. Nothing here is approved. Markers render
publicly as "[OWNER REVIEW]" or "[LEGAL REVIEW]". The "Editorial draft, pending owner review" banner stays on every page
until the owner approves.

## A. Resolved in M36 from implementation facts (no owner input needed; owner may still edit)
| Where | Change |
|---|---|
| Contact (~l.158 in M35) | The placeholder is replaced by the contact form. The marker is removed. |
| Privacy, hosting (~l.122) | Now states "The site is hosted on Cloudflare (Workers)". The marker remains for log retention only (B3). |
| Privacy, new "Contact form" section (~l.125-130) | Describes what is collected, email delivery through Cloudflare's email service, that the Worker neither stores nor logs it, and that replies go to the given address. Mailbox retention is item B4/C2. |
| Affiliate, "no payment… affects which product ranks where" | The marker is removed, because ranking uses label values only (code fact). |
| Website-first API 429 message | Now reads "New searches are switched off in this release; there are no saved results to show." The UI suppresses it in any case. |
| Articles | All 11 `[REVIEW]` flags are resolved, by source (A2.4) or by conservative rewrite with no new claims. See "Articles" below. |

## B. Needs owner-specific information
| # | Where | Decision needed | Proposed wording (fill the <…>) |
|---|---|---|---|
| B1 | About (~l.71) | Who operates ValueScope and where | "ValueScope is an independent website operated by <legal name of person or business>, <city, country>. Questions can be sent through the [contact form](/contact)." |
| B2 | Privacy and Terms, operator/controller (~l.145, ~l.160) | Legal operator identity, the same as B1 | "The operator of ValueScope and controller of personal data described here is <legal name>, <postal address or registered address if legally required>." |
| B3 | Privacy, hosting logs (~l.122) | Accept Cloudflare as the log processor and link its policy | "Cloudflare may process standard request data (such as IP address and requested URL) to deliver and protect the site, under Cloudflare's own privacy policy <link the owner verifies>." |
| B4 | Privacy, contact retention (~l.129) | How long contact emails are kept | "Messages are kept in the operator's mailbox for up to <N months> and then deleted, unless needed to handle a correction or legal request." |
| B5 | Privacy, future IP hashing (~l.138) | Commit to setting `IP_HASH_SALT` before any future search processing | Keep the conditional text. The owner confirms the commitment. |
| B6 | Privacy, future retention (~l.141) | Retention periods for future stored searches and counters | Keep "Not applicable to the current release…". Set periods before full mode. |
| B7 | Affiliate, future update (~l.193) | Confirm the promise to update the page before any affiliate link | Keep as written if the owner commits to it. |
| B8 | Affiliate template (~l.200) | Activate only after Amazon approval | Leave inactive (G9). |
| B9 | Terms effective date (~l.160) | Choose the date the terms take effect | "These terms take effect on <date>." |

## C. Needs legal review (keep `[LEGAL REVIEW]` until signed off)
| # | Where | Clause | Note |
|---|---|---|---|
| C1 | Privacy controller and rights (~l.145) | Legal basis, applicable law, how to exercise privacy rights (via the contact form) | Depends on the owner's jurisdiction and visitors' locations (e.g. EU/UK GDPR, US state laws). |
| C2 | Privacy contact retention (~l.129) | Retention wording (B4) | — |
| C3 | Privacy future retention (~l.141) | Future processing text | — |
| C4 | Terms: not advice (~l.154) | General-information and not-medical-advice disclaimer | The existing text is a reasonable draft. |
| C5 | Terms: accuracy (~l.156) | OCR data may be wrong; no warranty | Liability wording varies by jurisdiction. |
| C6 | Terms: trademarks (~l.158) | Trademarks and no endorsement | — |
| C7 | Terms: operator, liability, governing law, acceptable use (~l.160) | Core terms | Must be written for the owner's jurisdiction. |
| C8 | Affiliate future update and template (~l.193, ~l.200) | Disclosure wording and placement | Confirm against the current Amazon Associates Operating Agreement before activation (m34-sources B4). |

## Contact form activation (owner; NOT done; the form shows "not available yet" until then)
Sources were read on 2026-10-20 at developers.cloudflare.com: `/email-service/configuration/send-bindings/` and
`/email-service/platform/limits/`.
1. **Destination mailbox.** In the Cloudflare dashboard, verify the mailbox that should receive messages as a destination
   address in the account. Only verified destinations are allowed before a sending domain is onboarded.
2. **Sender domain.** Onboard `valuescope.shop` as an Email Service sending domain so `contact@valuescope.shop` can be the
   sender ("The sender address must belong to an onboarded Email Service domain"). This adds DNS records to the zone:
   review them.
3. **Binding.** Add it to `worker/wrangler.production.jsonc` as a reviewed change:
   ```
   "send_email": [{ "name": "CONTACT_EMAIL", "destination_address": "<verified mailbox>",
                    "allowed_sender_addresses": ["contact@valuescope.shop"] }]
   ```
   No secret is needed.
4. **Redeploy:** `npx wrangler deploy --config wrangler.production.jsonc`.
5. **Verify:**
   - `GET /api/contact` returns `{"available":true}`.
   - Send one real test message and confirm it arrives with Reply-To set to the sender.
   - Remove the binding if anything is wrong; the form fails closed again.

**Cost:** "Sends to verified destination addresses are always free." The daily quota and any plan requirement are
UNVERIFIED.

**Abuse limits:** there is no per-IP rate limit, because there is no storage. Options for the owner, which need config,
review and approval:
- Cloudflare Turnstile: a site key, a secret and a CSP change.
- A Workers rate-limiting binding.

## Domain and launch (owner; separate from M36)
- **Attach the domain:** M35 plan §G, step 3. Pre-check existing apex and `www` DNS records.
- **`www` redirect:** owner decision, confirmed. Add a Redirect Rule `www.valuescope.shop/*` → `https://valuescope.shop/$1`
  (301). This needs a proxied DNS record for `www`.
- **Smoke tests and rollback:** M35 plan §I and §K, plus contact checks: `GET /api/contact`, and POST validation returning
  400.
- **Remove the draft banners** (`web/src/site/editorial.tsx`) only after approving B and C and the article content. Then
  rebuild and redeploy.

## Articles: resolved flags and residual items for editorial sign-off
- **Resolved by source:** supplement-facts-label "ingredient statement" (A2.4).
- **Resolved by conservative rewrite, with no new claims:**
  - RACC (left unexpanded).
  - Several units per serving (now conditional; 2 places).
  - Proprietary blends (gist of A2.3 only).
  - The 2 percent omission rule, replaced by the general "Not a significant source" point (2 places).
  - Calorie methods (omitted; rounding note per A4).
  - IU (no claim remains).
  - Unit pricing (arithmetic only).
  - Omega-3 context (conditional).
- **Residual, unflagged text from M34 for the owner to check:**
  - The supplement-panel "per serving" statements (m34-sources A8.2 is unverified).
  - nutrition-facts-label.ts ~l.34 says "usually in milligrams".
  - The "as returned" quotes in `docs/m34-sources.md` need a verbatim re-check before final approval.

## Amazon Associates (not a launch gate)
Unchanged from M35 plan §N. No affiliate links, prices or Amazon data until approval and its licensing constraints are
resolved.
