# M40: proposed final legal wording, C1-C8 (DRAFT for owner and counsel; NOT legal advice or sign-off)

**Status:**
- Prepared 2026-10-20 from existing research: `docs/m37-legal-sources.md` (L-IDs, U-IDs, N-IDs) and
  `docs/m39-publication-signoff.md`. No new legal sources were needed.
- The pages currently show the M37/M38 drafts with `[LEGAL REVIEW]` markers (4 `[OWNER REVIEW]`, 10 `[LEGAL REVIEW]`).
- Nothing below is applied to the site. When approved, each clause replaces the current draft and its marker is removed.

**Owner privacy rule (binding on every clause):**
- The operator is "an individual operating under the ValueScope name".
- No personal name, address, state/location or account subdomain.
- The contact form is the only public channel.
- Where anonymity may be legally inadequate, this document flags it for counsel instead of disclosing anything.

**Key:**
- **[F]** factual disclosure: true of the implementation today, verified against code, so it needs owner approval only.
- **[J]** jurisdiction-dependent legal provision: needs counsel before publication.

## C1: privacy controller, collected data and visitor rights
**Proposed final text:**
> **Who is responsible.** ValueScope is operated by an individual under the ValueScope name, who decides how the
> information described on this page is used. **[F]**
>
> **What we collect.** In this release, the server receives only (a) the search text you submit, used to answer that
> request and not stored; and (b) what you type into the contact form (your name if given, email address, subject and
> message), once that form is switched on. Cloudflare, which hosts the site and will deliver contact messages, processes
> technical information as described above. When the contact form is on, messages are also held by Gmail, the operator's
> mailbox provider, under Google's policies. The site sets no cookies of its own and loads no analytics or advertising.
> **[F]**
>
> **Your choices and requests.** You can ask what information we hold about you, or ask us to correct or delete a message
> you sent, using the contact form. We will respond within a reasonable time. **[J]** (no statutory rights regime is
> confirmed to apply; see the counsel questions)
>
> **Do Not Track.** ValueScope does not track visitors across other websites, so it does not change its behaviour in
> response to Do Not Track signals. **[F]**
>
> **Changes.** We will post any change on this page and update the effective date. This policy takes effect on the date
> ValueScope is publicly launched. **[F]** (the date comes from `PUBLICATION_DATE`)

**Basis:**
- CalOPPA elements: L31-L37, the prudent baseline. Applicability to a free site is uncertain (N3).
- VCDPA does not apply (L13-L14).
- FTC § 5 truthfulness (L19).
- NC § 75-64 disposal (L6).

**Counsel:**
- N3: is the site "commercial" under CalOPPA?
- N1, N5: is a brand-only controller statement adequate?
- Is a "reasonable time" response promise appropriate?

## C2: Gmail contact retention and deletion
**Proposed final text** (current state: delivery NOT active):
> The contact form is currently switched off and nothing is sent. **[F]** When it is switched on: your message will be
> delivered by Cloudflare's email service to the operator's Gmail mailbox; the ValueScope website will not store it. A
> monthly clean-up will move conversations whose latest message is at least three calendar months old to the mailbox's
> Trash, so a conversation may remain in the mailbox for up to about four months. Gmail permanently deletes items in
> Trash after up to 30 days. Copies in Google's backup systems are governed by Google's policies, which ValueScope does
> not control. Messages under a legal hold are kept for as long as legally necessary. Please do not include health or
> other sensitive information in your message. **[F]**

**Basis:**
- B4 (owner decision).
- `tools/gmail-retention` (dry-run, tested, not activated).
- Gmail Trash, 30 days (https://support.google.com/mail/answer/7401, checked 2026-10-20).
- NC § 75-64 disposal procedure (L6).

**Wording note:** only the "legal hold" phrase is [J], because what counts as necessary depends on law.

**Counsel:** N1 (does § 75-64 apply to an unpaid individual?) and N8 (sensitive content in message bodies).

**Owner:**
- Approve.
- When activating, run the dry-run first. Until the clean-up is live, change "will" to present tense ONLY after it has
  been verified.

## C3: future search-data retention
**Proposed final text:**
> This release does not store your searches. If a future release stores search data, this page will state what is kept
> and for how long before that release goes live. **[F]**

**Basis:** B6 audit (`docs/m37-b6-retention-audit.md`). Nothing is stored in website-first mode.

**Owner:** approve. The longer "if search processing is enabled" description can stay as conditional text, or be
removed to keep the page short (an owner choice; both are accurate).

**Counsel:** N9, before any full-mode launch only.

## C4: medical and nutritional disclaimer
**Proposed final text:**
> ValueScope provides general information about nutrition and supplement labels for comparison only. It is not
> medical, nutritional or dietary advice, and it is not a substitute for advice from a doctor, registered dietitian or
> other qualified health professional. A ratio is arithmetic on label values, not a recommendation to buy or consume any
> product. Talk to a qualified professional before changing your diet or supplements. **[F]** with **[J]** enforceability

**Basis:**
- No statute requires this disclaimer.
- FTC § 5 net-impression principle (L19).
- 21 U.S.C. 343-2 likely not relevant (L30).

**Counsel:** N5, whether browsewrap disclaimers bind visitors. The disclaimer still helps avoid a misleading impression.

## C5: OCR accuracy and warranties
**Proposed final text:**
> Values on ValueScope are read automatically from images of product labels. They can be incomplete or wrong and are
> not independently verified. A missing value is not a zero. ValueScope does not promise that any value, ranking or
> comparison is accurate, complete or current. Always check the label on the product itself before relying on a value.
> **[F]**

Optional warranty disclaimer, **[J]** and only with counsel; see C7 option L2.

**Basis:** the implementation (label-first, OCR unverified, missing is not zero) and FTC § 5.

## C6: trademarks and non-endorsement
**Proposed final text:**
> Product names, brands and trademarks belong to their owners and are used only to identify products. ValueScope is not
> affiliated with, endorsed by or sponsored by any manufacturer, brand or retailer, and showing a product is not an
> endorsement of it. **[F]**

**Basis:** Lanham Act § 1125(a) (L29).

**Counsel:** N7, nominative fair use and copyright in label photographs (not researched).

## C7: Terms, acceptable use, liability and governing law
**Factual parts:**
> **Operator and scope.** These terms apply to the ValueScope website (valuescope.shop), operated by an individual
> under the ValueScope name. **[F]**
>
> **Acceptable use.** Please do not misuse the site, for example by trying to disrupt it or get around its limits, or by
> sending unlawful, abusive or automated messages through the contact form. **[F]**
>
> **Effective date.** These terms take effect on the date ValueScope is publicly launched. **[F]** (`PUBLICATION_DATE`)

**Liability: alternatives (all [J]; counsel chooses or drafts; none is selected here):**
- **Option L1, minimal (no cap):**
  > To the fullest extent permitted by law, the operator is not liable for loss arising from your use of, or reliance on,
  > information on this site. Nothing in these terms excludes or limits any liability that cannot be excluded or limited
  > by law.

  *Assumptions:* a free information service; consumer-protection law may override exclusions; works without choosing a
  jurisdiction.
- **Option L2, warranty disclaimer plus cap:**
  > The site and its information are provided "as is" and "as available", without warranties of any kind, express or
  > implied, including accuracy, merchantability and fitness for a particular purpose. To the extent permitted by law,
  > the operator's total liability for any claim relating to the site is limited to [US$ amount set by counsel].

  *Assumptions:*
  - The disclaimer must be conspicuous.
  - Some states restrict disclaimers of implied warranties or liability caps for consumers.
  - With no consideration (a free site), a cap may add little.
  - Browsewrap assent is uncertain (N5).
- **Option L3:** no liability clause; rely on the C4 and C5 disclaimers only. *Assumption:* the lowest drafting risk;
  the least protection.

**Governing law: alternatives (all [J]; NO jurisdiction is selected):**
- **Option G1, no governing-law clause:** rely on default conflict-of-laws rules.
  - *Assumptions:* browsewrap terms may not bind visitors anyway (N5).
  - Consumer and privacy statutes apply by visitor location regardless of any clause.
  - **Keeps the operator's location private.**
- **Option G2, the operator's home state:** "These terms are governed by the laws of [state], without regard to
  conflict-of-laws rules."
  - **Privacy conflict:** publishing the state reveals the operator's location, contrary to the owner rule.
  - Counsel must advise whether that disclosure is worth it. This document does not fill in the state.
- **Option G3, a state chosen for neutrality:** a state with no connection to the operator.
  - *Assumption:* courts may refuse a choice of law with no reasonable relation to the parties or transaction (general
    conflict-of-laws principle; needs counsel).
  - Not recommended without advice.
- **Venue or arbitration:** not drafted. Arbitration clauses in browsewrap terms carry particular enforceability risk
  (general interpretation; N5).

**Counsel:** N5, governing law, venue, browsewrap enforceability and the liability cap.

## C8: current and future affiliate disclosures
**Proposed final text (current):**
> ValueScope does not take part in any affiliate program and earns nothing from links on this site. Rankings are
> calculated only from label values; no payment, link or relationship affects which product ranks where. **[F]**

**Proposed future text** (only after an approved programme and before any link appears):
> **[Before activation]** Some links on this page are affiliate links: if you buy through them, ValueScope may earn a
> commission at no extra cost to you. This does not affect rankings, which are calculated only from label values.

The disclosure must appear next to the links themselves, not only on this page (16 CFR 255.5, L20-L22). Any
programme-specific required wording, e.g. the Amazon template, stays inactive until approval and is confirmed against
that programme's current terms (U8). **[J]**

**Basis:** B7/B8 (owner decisions) and the FTC Endorsement Guides (L20-L22).

## Exact owner decisions needed for final approval
1. Approve or edit each of the [F] texts: C1 (except rights), C2, C3, C4, C5, C6, the C7 factual parts and C8 current.
2. Choose, with counsel, among C7 liability L1/L2/L3 and governing law G1/G2/G3. G2 conflicts with the privacy rule.
3. Decide whether to keep the conditional full-mode text in Privacy (C3) or shorten it.
4. After counsel review, authorise replacing each draft on the pages and removing its `[LEGAL REVIEW]` marker. An agent
   applies it in a later milestone.

## Questions for qualified counsel
- **N1:** is an unpaid individual a "business" under N.C.G.S. § 75-61(1), and can NC law reach an operator outside NC?
- **N2, N3:** "in or affecting commerce" (NC § 75-1.1, FTC Act), and "commercial Web site" (CalOPPA), before and after
  monetisation.
- **N4:** a home-state assumed-name filing for "ValueScope".
- **N5:**
  - Is a brand-only operator and controller identification adequate?
  - Governing-law, venue and liability options.
  - Browsewrap enforceability.
- **N6:** ADA Title III exposure (WCAG 2.1 AA is the voluntary target).
- **N7:** nominative fair use and copyright in label photographs.
- **N8:** breach analysis if contact messages contain sensitive data.
- **N9:** re-assessment before any search or IP storage.
- **Whether anonymity is legally sufficient** for any required disclosure (e.g. future affiliate programme terms, U8).
  If not, counsel advises on a non-personal alternative, such as a registered business entity or agent, before anything
  is published.
