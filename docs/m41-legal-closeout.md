# M41: final legal content integration (local only; NOT legal sign-off or publication approval)

**Start gate:** M40 committed (`32f8814`), tree clean.

**Boundaries:**
- No deploy, DNS/Cloudflare changes, Gmail, OAuth, contact activation, providers, dependencies, secrets, staging or
  commits.
- **Operator:** "an individual operating under the ValueScope name". No name, address, state/location, account subdomain
  or private mailbox is published. The contact form is the only public channel.

**Sources:** `docs/m40-legal-drafts.md` (C1-C8, options and N1-N9), `docs/m39-publication-signoff.md`.

## 1. Applied wording (`web/src/pages/ContentPages.tsx`)
| # | Page and section | Applied text (summary; exact text on the page) | Marker |
|---|---|---|---|
| C1 storage | Privacy, In your browser | One localStorage item, `valuescope.recentNutrients.v1`. It holds up to eight recently ranked nutrient keys (e.g. `protein`) so they can be listed first. It holds no search text, message or identifier, and is never sent to the server. It is updated only when the results of a finished search are ranked. No claim is made that it stays empty, since that would depend on deployment state. It has no expiry and lasts until site data is cleared. The site works if storage is blocked. Verified against `web/src/site/storage.ts` (`KEY`, `MAX = 8`, try/catch) and `SearchPage.tsx` (written only on ranking). | none |
| C1 collect | Privacy, Information collected | The C1 "What we collect" text. It drops the present-tense "provides … email delivery", says Cloudflare "will deliver contact messages", and adds that the nutrient list stays in the browser. | removed (factual) |
| C1 no tracking | Privacy, No tracking | Sets no cookies and loads no analytics. "Its only use of browser storage is the recently used nutrients list." | none |
| C1 controller and rights | Privacy, Who is responsible | Unchanged: the brand-only controller sentence, with rights requests via the contact form. The draft's "respond within a reasonable time" promise is NOT added; it is a counsel question. | `[LEGAL REVIEW]` kept |
| C1 DNT, changes | Privacy | Unchanged (already the C1 text). The effective date comes from `PUBLICATION_DATE`. | none |
| C2 | Privacy, Contact form | "The contact form is currently switched off and nothing is sent." This replaces the present-tense "is delivered" line. The activated-state text (future tense) is unchanged: monthly clean-up after ≥3 calendar months, up to about four months in the mailbox, Trash after up to 30 days, Google backups outside our control, legal hold. | `[LEGAL REVIEW]` kept (legal hold; N1, N8) |
| C3 | Privacy, future releases and Retention | The SHORT text only: no searches are stored, and future retention will be stated before it goes live. The full-mode description (stored queries, IP-hash counters, dry-run pruning) is removed. | `[OWNER REVIEW]` ×3 removed (owner chose short text; B5 decided); `[LEGAL REVIEW]` removed (factual for this release; N9 applies before full mode) |
| C4 | Terms, Information only | The full C4 text (doctor or registered dietitian; "not a recommendation to buy or consume"). | `[LEGAL REVIEW]` kept (N5 enforceability) |
| C5 | Terms, Accuracy | The full C5 text, including "A missing value is not a zero". | `[LEGAL REVIEW]` kept (N5: effect of a disclaimer in browsewrap terms) |
| C6 | Terms, Names and trademarks | Unchanged (already the C6 text). | `[LEGAL REVIEW]` kept (N7) |
| C7 factual | Terms, Operator, Acceptable use, Effective date | Unchanged (already the C7 text). | none |
| C7 liability | Terms, Limitation of liability | **L1 draft:** "To the fullest extent permitted by law, the operator is not liable for loss arising from your use of, or reliance on, information on this site. Nothing in these terms excludes or limits any liability that cannot be excluded or limited by law." No cap and no "as is" text. | `[OWNER REVIEW]` removed (owner chose L1/G1); `[LEGAL REVIEW]` kept |
| C7 governing law | Terms | **G1:** no governing-law, venue or arbitration clause, by owner decision subject to legal review. Nothing is published about it. | covered by the liability marker and §3 |
| C8 | Affiliate disclosure | Unchanged (already the C8 text). The Amazon template stays inactive (`data-active="false"`). | `[LEGAL REVIEW]` kept on the future-disclosure line; `[OWNER REVIEW]` and `[LEGAL REVIEW]` kept on the template (future activation is undecided) |

**Marker counts across the trust pages:**
- `[OWNER REVIEW]`: 4 → 1.
- `[LEGAL REVIEW]`: 10 → 8.
- The trust-page "Editorial draft, pending owner review" banners are unchanged.
- No `[F]`/`[J]` labels appear on the pages; a test checks this.

**Editorial content:**
- The ten approved articles are unchanged (hash-locked).
- The articles carry no draft banners.
- The eCFR and FDA sources are unchanged.

## 2. Owner approvals
**Complete:**
- C1-C6 factual text, the C7 factual parts and C8 current.
- C2 retention (B4) and C3 short text.
- C7 preferences: L1 liability and G1 governing law.
- The B3 Cloudflare disclosure.
- B5 (salt mandatory), B7/B8 (no affiliate links; template inactive), B9 (launch-date mechanism).
- All ten articles (M40).

**Not complete:**
- The launch date value.
- The final acceptance of every `[LEGAL REVIEW]` clause after counsel.
- Any future affiliate programme.

## 3. Unresolved counsel questions
1. **L1 liability**, as drafted. Is it effective and appropriate for a free, anonymous, browsewrap site? Does consumer law
   override it? Should it be paired with an "as is" disclaimer (L2) or dropped (L3)? It is NOT presented as enforceable
   or approved (N5).
2. **G1, no governing-law clause.** Is omitting it acceptable, and what are the default-forum risks? Venue and
   arbitration are deliberately not drafted (N5).
3. **Anonymous operator identification.** Is "an individual operating under the ValueScope name" adequate as the privacy
   controller statement (CalOPPA N3, N1, N5) and for any future programme terms (U8)? Is an assumed-name filing needed
   (N4)? If anonymity is inadequate, counsel advises on a non-personal alternative, such as an entity or a registered
   agent. Nothing personal is published meanwhile.
4. **C1 rights:** whether to promise a response time, and which statutory regime, if any, applies.
5. **C2:** whether the clean-up and Trash expiry serve as the disposal procedure (N1), and the breach analysis for
   sensitive message bodies (N8).
6. **C4/C5:** the effect of disclaimers in browsewrap terms (N5).
7. **C6:** nominative fair use, and copyright in label photographs (N7).
8. **Other:** commerce status (N2), ADA (N6), full-mode reassessment (N9).

## 4. Remaining owner actions and blockers
1. Counsel reviews §3. The owner then approves or edits, and a later milestone removes the remaining `[LEGAL REVIEW]`
   markers.
2. **Contact delivery** (`docs/m36-owner-actions.md`):
   - a verified Gmail destination, the onboarded sending domain and the `CONTACT_EMAIL` binding;
   - a redeploy and one end-to-end test message.

   Until then the form stays fail-closed (503 `contact_unavailable`; unchanged). This is required because the form is
   the only rights channel.
3. **Gmail retention** (`docs/m38-gmail-retention.md`):
   - labels and the filter;
   - `inspectDryRun`, then one manual run with `DRY_RUN = false`, then the monthly trigger.

   Only after the clean-up is verified may the Privacy text move from "will" to the present tense.
4. **`PUBLICATION_DATE`** in `web/src/site/publication.ts`: set it to the launch date, then rebuild and redeploy (owner).
5. Attach the domain and the `www` redirect, then run the smoke tests (M35 plan §G, §I).
6. Decide whether to remove the trust-page draft banners. They stay until the owner approves.

## 5. GO/NO-GO
- **Technical: GO.** Website-first, empty catalog, fail-closed contact, no server storage.
- **Publication: NO-GO** until §4 items 1-4 are done. Item 5 is the publication step itself.
