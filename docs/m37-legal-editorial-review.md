# M37: legal, privacy, retention and editorial readiness (local only; NOT legal sign-off)

**Start gate:** M36 committed (`1a16538`), tree clean.

**Boundaries:**
- No deploys, Cloudflare/DNS changes, service activation, remote D1 or secret changes.
- No provider calls, new dependencies, staging or commits.
- Nutrition, ranking and missing/invalid semantics are frozen.

**Disclaimer:** this document is agent research and drafting. It is NOT a lawyer's professional advice or sign-off. A QA
PASS does not authorise publication.

**Privacy rule for this repo:** the operator's street address is never written in any file, log or artifact. Only the
state level may appear in internal analysis only (superseded; see the final owner decision).

## Plan
1. **R-legal (general-purpose, opus; web research, read-only).**
   - Primary-source register (`docs/m37-legal-sources.md`), covering:
     - NC G.S. 75-1.1, 75-64 and 75-65, plus SB 1022 status.
     - Virginia: VCDPA scope and thresholds, breach notification, consumer-protection law.
     - Federal: FTC Act §5 and the Endorsement Guides (16 CFR 255).
     - Visitor-location laws with no size threshold, e.g. CalOPPA.
     - Children's privacy, accessibility, Terms enforceability, and medical/OCR disclaimers.
   - For each entry: URL, section, scope and thresholds, status (enacted, proposed, guidance or interpretation) and the
     date checked.
2. **R-editorial (general-purpose, sonnet; web research, read-only).** Check the article claims (Supplement Facts "per
   serving", "usually in milligrams", proprietary blends, the "as returned" quotes) against primary FDA, eCFR/govinfo and
   NIH sources. Output: `docs/m37-editorial-verification.md`, with verbatim quotes and a list of corrections.
3. **A-B6 (data-developer, sonnet; read-only code audit).** D1 schema, migrations, search records, counters, dedup and
   caches, prune and scheduled cleanup, categorised as required. Output: `docs/m37-b6-retention-audit.md`.
4. **Overseer.** Synthesise this document:
   - Owner decisions B1-B9.
   - The contact-retention policy and how to enforce it.
   - The NC vs VA jurisdiction analysis.
   - The C1-C8 review and the proposed final wording.
   - The editorial checklist, owner approvals and blockers.
   - Update `docs/m36-owner-actions.md`.
5. **T-web (frontend-developer, sonnet).**
   - Apply the approved decisions and draft wording to About, Privacy, Terms and Affiliate.
   - Apply the editorial corrections.
   - Keep `[LEGAL REVIEW]` wherever applicability or enforceability is unresolved, and keep the draft banners.
   - Add a single launch-date mechanism for the Terms effective date (unset means "takes effect on the public launch
     date", with no invented date).
   - Tests.
6. **QA.** One Opus review.

## Owner decisions (confirmed 2026-10-20; authorised for local drafting)
| # | Decision |
|---|---|
| B1/B2 | Operated by an individual (the operator; name withheld) under the ValueScope brand. The street address is private and never published here. Whether a public postal address is legally required is answered by the research below. |
| B3 | Approved Cloudflare disclosure (exact text in the Privacy section below, with a verified policy URL). |
| B4 | Contact messages are retained for 3 months after the last substantive message in the thread, then deleted, subject to legal exceptions. It applies once contact delivery is activated. |
| B5 | `IP_HASH_SALT` is required before enabling any processing that uses IP-derived identifiers. |
| B6 | Audit first. Future retention periods stay conditional until approved. |
| B7/B8 | Update the disclosures before any affiliate link. Amazon templates stay inactive. No membership or API claims, and no prices. |
| B9 | The Terms take effect on the actual public launch date, which the owner sets at publication. Nothing is invented. |

## Supporting documents (M37)
- `docs/m37-legal-sources.md`: the legal source register (L1-L37), applicability, UNVERIFIED (U1-U11) and NEEDS COUNSEL
  (N1-N9). Checked 2026-10-20.
- `docs/m37-b6-retention-audit.md`: the B6 technical retention audit (read-only).
- `docs/m37-editorial-verification.md`: primary-source editorial verification (E-register, the m34 quote re-check and
  the per-article findings).
- **Cloudflare Privacy Policy (B3):** `https://www.cloudflare.com/privacypolicy/`, effective date shown November 4, 2025,
  checked 2026-10-20 by the Overseer. Section 2: "Cloudflare processes End Users' interactions with Customer's Internet
  Properties and the Services" (as returned), covering IP addresses and traffic data.

## Jurisdiction analysis (summary; detail and citations in m37-legal-sources §2-§4)
- **The operator is an individual (home state withheld).** North Carolina is NOT assumed to be the domicile or
  the governing law. NC law reaches the site mainly through NC visitors' data.
- **Enacted law that likely applies once the contact form is live:**
  - **N.C.G.S. § 75-64** (disposal of personal information; L6). There is no size threshold. A sole proprietorship
    counts "whether or not organized to operate at a profit" (L2), and name + email of an NC resident is personal
    information (L3, L4).
  - Whether an unpaid individual operator is a "business" is N1 (counsel). Treat it as applying. The 3-month retention
    and a written deletion procedure (below) are consistent with it.
- **Likely does not apply now:**
  - NC § 75-65 breach notice: name + email is excluded.
  - Virginia breach statute § 18.2-186.6: email is not a listed element.
  - VCDPA: below the 100,000 / 25,000 consumer thresholds.
  - VCPA: no consumer transaction.
  - COPPA: not child-directed.
  - CAN-SPAM: replies are not commercial.
- **Not law:** NC SB 1022 (and SB 757 and HB 462) are proposed bills only, not ratified as of 2026-10-20. SB 1022's
  $25M revenue threshold would exclude ValueScope anyway. No threshold was recorded for SB 757 or HB 462 (L11).
- **Applies in substance (benchmark):**
  - FTC Act § 5: every public statement, including privacy promises, must be true.
  - CalOPPA has no threshold. Whether a free site counts as "commercial" is uncertain (N3), so the policy is drafted to
    its elements as a prudent choice.
- **Uncertain or needs counsel:**
  - NC § 75-1.1 reach (N1, N2).
  - Assumed/fictitious-name filing for "ValueScope" in the operator's home state (N4; an owner action with the relevant state filing office or counsel, not a website item).
  - Governing law and browsewrap enforceability (N5).
  - ADA Title III (N6; WCAG 2.1 AA is the voluntary target, and the site already tests contrast and keyboard access).
  - Trademark and copyright edge cases (N7).
- **Postal address:** no verified source requires a postal address on this website (m37-legal-sources §4(a)). Residual
  status: UNVERIFIED / NEEDS COUNSEL.
  - Recommendation: publish the operator's name and state only, "[state withheld]". Never the street address.
  - If counsel later requires a postal address, use a non-residential mailing address (e.g. a PO box or mail service);
    that would be an owner blocker.

## B4: contact-message retention (prepared; operational only once contact delivery is activated)
**Policy (owner-approved):** keep each correspondence for three months after the last substantive message in the
thread, then delete it, unless a legal obligation or a legal claim requires keeping it longer.

**What the system actually does** (M36 code, `worker/src/http/contact.ts`):
- The Worker validates the message and hands it to Cloudflare's email service binding for delivery to ONE configured
  mailbox.
- The Worker stores nothing, logs no message content, and shows success only after the hand-off is accepted.
- **No automatic deletion exists.** Retention happens in the operator's mailbox and is the operator's manual
  responsibility. The policy must not claim automatic deletion.

**Practical enforcement (manual; nothing configured):**
1. **Separate the messages.** Before activation, create a dedicated folder or label in the destination mailbox, and a
   filter that files messages from `contact@valuescope.shop`, or with subject prefix `[ValueScope contact]`, into it.
   Keep replies in the same thread.
2. **Monthly review.** Once a month, set as a calendar reminder: open the folder and find threads whose most recent
   substantive message is more than 3 months old. Most mail apps can search by date, but a search by age matches single
   messages, so confirm the thread's latest date.
3. **Delete permanently.** Delete those threads, then empty the mailbox's deleted-items or trash folder. The provider
   may keep deleted items or backups for its own period. The policy says so; that period is not stated because it is
   provider-specific and unverified.
4. **Exceptions.** If a thread must be kept (legal obligation or claim), move it to a separate "retained, reason, date"
   folder, and review that folder at the same monthly check.
5. **Other copies.** Do not forward contact messages to other accounts or devices outside the mailbox. If you do, apply
   the same deletion to those copies.
6. **Messages from children.** If a message is evidently from a child under 13, delete it and do not collect more
   information (COPPA caution, m37-legal-sources L23-L24).

**Optional automation** (not configured; needs owner approval and is provider-specific): mailbox retention rules (e.g.
Microsoft 365 retention policies) or a script (e.g. Google Apps Script) that deletes threads in the label older than 3
months by last-message date. Test before relying on it.

## B5: IP_HASH_SALT (documented; no code change in M37)
- **Production website-first** reads no IP header and stores nothing (`docs/m37-b6-retention-audit.md`).
- **Full mode today:**
  - Enabling scraping through the admin route is refused without the salt (`readiness_blocked:ip_hash_salt_missing`).
  - The public search rate counters and admin lockout still run with an unsalted SHA-256 bucket and raise an alert on
    each request.
  - So the salt is only partly enforced.
- **Owner decision B5:** set `IP_HASH_SALT` before enabling ANY processing that uses IP-derived identifiers.
- **Recommendation for that future milestone:** make full mode fail closed when the salt is missing, i.e. refuse to
  write IP-derived counters, rather than fall back. Not changed in M37, per the brief.

## B6: future search-data retention (audit only; full report in docs/m37-b6-retention-audit.md)
- **Today in production:** nothing is stored. There is no D1, queue or cron, and `isWebsiteFirst` fails closed.
- **In full mode** (not deployed), the retention rules exist in `worker/src/db/prune.ts`, but the daily cron is a DRY RUN
  unless `PRUNE_APPLY === "true"`, which is not set anywhere. So, if full mode ran today:
  - Visitor-related records (`recent_queries` texts, `searches` query texts, `rate_limit_counters` with hashed IP keys and
    `fail:<searchKey>` query-derived keys) would be kept indefinitely.
  - Even with the prune applied, `recent_queries` always keeps the newest 200 rows regardless of age.
  - Products, nutrition and label evidence are never pruned.
  - There is no erasure-on-request path.
- **Recommendation before full mode** (qualitative; the owner sets numbers later):
  - Visitor-related records get the shortest period compatible with dedup and cooldown windows, with no keep-N exemption
    for visitor text.
  - The salt is mandatory (B5).
  - Add an erasure path.
  - Apply the prune, or replace it.
  - Then update the Privacy policy BEFORE enabling.
  - Re-assess VCDPA "reasonably linkable" data (N9).
- **The Privacy page states:** search storage is disabled in this release, and future retention stays conditional.

## C1-C8 clause review and proposed public wording
These are proposed final drafts. They are not legal sign-off. `[LEGAL REVIEW]` stays where enforceability or
applicability is unresolved. `PUBLICATION_DATE` refers to the launch-date mechanism, which is unset until the owner
publishes.

| # | Clause | Finding | Proposed public wording | Marker |
|---|---|---|---|---|
| C1 | Privacy: operator and rights | CalOPPA elements apply as a prudent baseline (L32). VCDPA rights do not apply (L13). FTC § 5 requires accuracy. | "ValueScope is operated by the operator, an individual based in [state withheld], who decides how the information described on this page is used. To ask what we hold about you, or to correct or delete a message you sent, use the contact form." Plus the CalOPPA items: categories collected; third parties (Cloudflare for hosting and email delivery); changes ("We will post any change on this page and update the effective date"); effective date (PUBLICATION_DATE); Do Not Track: "ValueScope does not track visitors across other websites, so it does not change its behaviour in response to Do Not Track signals." | Keep `[LEGAL REVIEW]` (N1, N3). Owner confirms the state-level location. |
| C2 | Contact retention | B4 is approved. NC § 75-64 likely applies (L6). No automatic deletion. | "When the contact form is active, messages you send through it are delivered by email to the operator's mailbox; the ValueScope website itself does not store them. We keep a message and our replies for three months after the last substantive message in that conversation, then delete them, unless we must keep them longer to meet a legal obligation or to establish or defend a legal claim. Deleted messages may remain for a limited time in our email provider's deleted-items or backup systems under that provider's policies. Please do not include health or other sensitive information in your message." | Keep `[LEGAL REVIEW]` (N8). Owner marker resolved. |
| C3 | Future search retention | B6 audit: nothing stored now. Future periods are not approved. | Keep the existing conditional block, worded as: "This release does not store your searches. If a future release stores search data, this page will state what is kept and for how long before that release goes live." | Keep `[OWNER REVIEW]` and `[LEGAL REVIEW]`. |
| C4 | Not medical advice | No specific statute. FTC § 5 net impression (L19). | "ValueScope provides general information about nutrition labels for comparison only. It is not medical, nutritional or dietary advice and is not a substitute for advice from a qualified health professional. A ratio is arithmetic on label values, not a recommendation." | Keep `[LEGAL REVIEW]` (browsewrap; N5). |
| C5 | OCR accuracy and warranties | No statute. Disclaimers do not cure false claims. Liability limits need counsel (N5). | "Values are read automatically from images of product labels and may be incomplete or wrong. They are not independently verified. ValueScope does not promise that any value, ranking or comparison is accurate, complete or current; check the product's own label before relying on it." No "as is" or liability-cap language until counsel drafts it. | Keep `[LEGAL REVIEW]`. |
| C6 | Trademarks and non-endorsement | Lanham § 1125(a) (L29). Nominative use is case law (N7). | "Product names, brands and trademarks belong to their owners and are used only to identify products. ValueScope is not affiliated with, endorsed by or sponsored by any manufacturer, brand or retailer, and showing a product is not an endorsement of it." | Keep `[LEGAL REVIEW]` (N7). |
| C7 | Operator, acceptable use, liability, governing law | The operator identity is an owner decision. Liability and governing law need counsel (N5). | Operator: "These terms apply to the ValueScope website (valuescope.shop), operated by the operator, [state withheld]." Acceptable use: "Please do not misuse the site, for example by trying to disrupt it or get around its limits, or by sending unlawful, abusive or automated messages through the contact form." Effective date: PUBLICATION_DATE. Liability and governing law: placeholder retained, NOT drafted. | Keep `[OWNER REVIEW]` and `[LEGAL REVIEW]` on liability and governing law. Operator line resolved. |
| C8 | Affiliate disclosures | Not yet applicable. When live: 16 CFR 255.5 "clearly and conspicuously", close to the link (L20-L22). Amazon contractual terms not reviewed (U8). | Current: "ValueScope does not take part in any affiliate program and earns nothing from links on this site." Future commitment (B7): "Before any affiliate link appears, this page will be updated and a clear disclosure will appear next to the links themselves." The Amazon template stays inactive. | Keep `[LEGAL REVIEW]` on the template and future wording. B7 owner marker resolved. B8 stays inactive. |

**Approved B3 text** (Privacy, hosting; factual): "ValueScope is hosted using Cloudflare Workers. Cloudflare may process
technical information, including IP addresses, requested URLs, and security-related information, to deliver, operate,
and protect the website. For details, see Cloudflare's Privacy Policy," linked to
`https://www.cloudflare.com/privacypolicy/`. No retention period is claimed.

**Launch-date mechanism (B9):** one constant, `PUBLICATION_DATE`, is null until the owner sets it in one place.
- While null, the pages say "These terms (this policy) take effect on the date ValueScope is publicly launched."
- When set, they show "Effective <date>".
- No date is invented.

## Editorial sign-off (detail: docs/m37-editorial-verification.md §4 and §6)
- **Scope:** 72 statements checked. 62 are supported by primary sources, 10 need correction (applied in M37 where the
  primary text supports it), and 0 are unsupported.
  - The only CFR contradiction: the simplified format does not require the 2,000-calorie footnote (21 CFR 101.9(f)(5)).
  - All arithmetic is correct.
- **M36 residual items, resolved:**
  - Supplement Facts amounts per serving: verified (21 CFR 101.36).
  - "Usually in milligrams": accurate.
  - Blend wording: corrected to the primary text.
- **Quote re-check:**
  - The m34-sources Section A "as returned" quotes are verbatim except A2.3 and A2.6 (paraphrase; real text in the
    verification doc).
  - The m34 A8.3/A9 citation of 21 CFR 101.105 is wrong. The current Title 21 structure has no 101.105 (Overseer checked
    the eCFR structure API, 2025-10-01 edition); net quantity is 21 CFR 101.7.
  - No public page cites 101.105.
- **Blocked:** ODS returned 403, so the vitamin D IU conversion stays unverified. No article states it.
- **Owner must read and approve:** each of the 10 articles end to end, using the checklist in
  m37-editorial-verification §6. Then remove the draft banners deliberately.

## State after M37 (web/src/pages/ContentPages.tsx; line numbers as of M37)
There are 5 `[OWNER REVIEW]` and 10 `[LEGAL REVIEW]` markers. They still render publicly, and the draft banners remain
on every page.

| Line | Page and item | Marker | What resolves it |
|---|---|---|---|
| ~72 | About: state-level location | Owner | Owner confirms publishing "[state withheld]" (no street address). |
| ~130 | Privacy: contact retention (C2) | Legal | Counsel reviews the wording. Owner marker resolved (B4 approved). |
| ~139 | Privacy: future IP hashing (B5) | Owner | B5 is approved. The owner may drop the marker. It describes a future mode only. |
| ~142 | Privacy: future retention (C3/B6) | Owner + Legal | Future retention periods are approved later (B6 audit first). |
| ~146 | Privacy: who is responsible and your rights (C1) | Legal | Counsel: N1 and N3. |
| ~148 | Privacy: categories and third parties (CalOPPA) | Legal | Counsel: N3. |
| ~161, ~163, ~165 | Terms: not advice (C4), accuracy (C5), trademarks (C6) | Legal | Counsel: N5 and N7. |
| ~173 | Terms: limitation of liability and governing law (C7) | Owner + Legal | Counsel drafts them (N5). Not drafted here. |
| ~207 | Affiliate: future disclosure (C8) | Legal | Counsel. Applies only once links exist. |
| ~214 | Affiliate: inactive Amazon template (B8) | Owner + Legal | Stays inactive until Associates approval. |

**Resolved in M37 by owner decisions:** About operator identity (B1), Privacy controller identity (B2), Cloudflare logs
(B3), contact retention owner input (B4), Terms operator (C7 operator line) and the Affiliate future commitment (B7).

**Effective date (B9):** `web/src/site/publication.ts` `PUBLICATION_DATE = null`. Privacy and Terms say they take
effect on the public launch date. The owner sets the ISO date there at launch, then rebuilds.

## Remaining legal uncertainties (counsel)
These are N1-N9 in `docs/m37-legal-sources.md` §5:
- NC "business" status and reach.
- "In or affecting commerce".
- CalOPPA "commercial".
- The assumed-name filing in the operator's home state (N4).
- Governing law and browsewrap enforceability.
- ADA Title III.
- Trademark and copyright (including label photographs).
- Breach analysis if message bodies contain sensitive data.
- Re-assessment before any search or IP storage.

Unverified sources are U1-U11, mainly the current eCFR text, the California statutes (403) and other states' privacy-
policy laws.

## Owner approval checklist (in order)
1. **Legal review.** Have counsel review the 10 `[LEGAL REVIEW]` clauses and N1-N9. Counsel drafts the C7 liability and
   governing-law text.
2. **Location disclosure.** Confirm publishing "[state withheld]". Decide on the home-state assumed-name question
   (N4) with the relevant state filing office or counsel.
3. **Articles.** Read and approve each of the 10 articles (m37-editorial-verification §6 checklist). Then remove the
   draft banners deliberately (`web/src/site/editorial.tsx`).
4. **Retention procedure.** Before activating contact delivery, set up the mailbox folder, filter and monthly deletion
   routine (B4 above). Then follow the activation steps in `docs/m36-owner-actions.md`.
5. **Effective date.** At launch, set `PUBLICATION_DATE`, rebuild and redeploy.
6. **Before any full-mode search processing:**
   - Set `IP_HASH_SALT` (B5).
   - Approve retention periods (B6).
   - Add an erasure path.
   - Update Privacy first.

## Publication GO/NO-GO
- **Technical (site, API, contact fail-closed, no storage):** ready. M35 and M36 passed QA.
- **Publication: NO-GO** until:
  - the `[LEGAL REVIEW]` clauses are reviewed (or the owner knowingly accepts publishing them as drafts with visible
    markers);
  - the editorial approvals are done;
  - the draft banners are removed by the owner;
  - `PUBLICATION_DATE` is set.
- **Contact delivery:** optional for launch. The form honestly shows "not available yet" until activated.
- **This document and any QA PASS are not legal sign-off.**

## Owner decision update (2026-10-20, after QA): no operator name or location on the site
- **Decision:** the owner directed that the operator's name and address must not appear anywhere on the site. This
  supersedes the B1/B2 publication wording above.
- **Final approved publication policy (supersedes every earlier proposal in this document):**
  - Publicly identify the operator only as an individual operating under the ValueScope brand.
  - Do NOT publish the operator's personal name, residential address or state/location.
  - Whether any additional operator disclosure is legally required stays OPEN for qualified legal review (N5; see below).
- **Superseded, not to be published:** the earlier proposals to publish the operator's state or location are withdrawn.
  - ~l.14: the repo rule that the state "may appear" now applies to internal analysis only, never public text.
  - ~l.98: the recommendation to publish name and state.
  - ~l.171: the C1 operator wording, "based in [state withheld]".
  - ~l.177: the C7 operator line, "[state withheld]".
  - ~l.215: the About "state-level location" `[OWNER REVIEW]` row, now resolved with no location published.
  - ~l.250: checklist item 2, "Confirm publishing '[state withheld]'". Only the assumed-name question (N4)
    remains.
  - Mentions of Virginia law in the jurisdiction analysis stay. They are internal legal analysis, not publication
    wording.
- **Pages:** About, Privacy and Terms now say "operated by an individual under the ValueScope name", with the contact
  form as the channel. The About location `[OWNER REVIEW]` is resolved (no location published).
- **Markers:** 4 `[OWNER REVIEW]` and 10 `[LEGAL REVIEW]`.
- **Tests:** they assert that no public page contains the name or the state.
- **Counsel item (add to N5):** whether anonymous, brand-only operation is acceptable for the Privacy controller
  statement and for enforceability of the Terms. No verified source in m37-legal-sources requires a name or address on
  the site (§4(a)), but this is UNVERIFIED / NEEDS COUNSEL.
- **Privacy fixes after QA 0da1e2eb33f7:**
  - The categories paragraph includes search text and the mailbox provider, with no "only third party" claim.
  - The cookies line is narrowed to "ValueScope's own code".
