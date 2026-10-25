# M42: final legal content and Privacy clean-up (local only; NOT legal certification or publication approval)

**Start gate:** M41 committed (`cdbb330`), tree clean.

**Boundaries:**
- No deploy, DNS/Cloudflare changes, Gmail, OAuth, email activation, triggers, providers, dependencies, secrets,
  staging or commits.
- No D1, pruning, ranking, queue or provider code changed.

**Operator:**
- Described only as an individual operating under the ValueScope name.
- No name, address, state/location, private mailbox or account subdomain is published.
- The contact form is the only public channel.

## 1. Decisions (owner)
- **C1-C8:** approved as publication drafts (see §2). Owner approval is not legal certification.
- **C7:** L1 liability without a cap. G1: no governing-law, venue or arbitration clause. No jurisdiction is selected.
- **B6 clarification:**
  - Shared, non-identifying search keywords and reusable cached results are not personal data merely because visitors
    requested them.
  - Identifying or sensitive free text, linkable query records and IP-derived data are bounded separately.
  - Recorded in `docs/m37-b6-retention-audit.md` §8 with the four data classes, the recommendation, the unchanged
    full-mode prerequisites and proposed future Privacy text (not published).

## 2. Wording (`web/src/pages/ContentPages.tsx`; changes in M42, everything else as in M41)
**Privacy, In your browser (C1).** Corrected to match `web/src/site/storage.ts` and `SearchPage.tsx:86-94`:
- one item, `valuescope.recentNutrients.v1`, holding up to eight nutrients chosen to rank by;
- updated when a ranking starts, including one opened from a shared link, even if the ranking then fails;
- the list itself is never sent to the server; only the ranked pair travels with that request;
- no automatic expiry; it stays until site data is cleared;
- it works if storage is blocked.

The M41 timing claim ("only when … finished search") and the duplicate "kept only in local storage" sentence are
removed.

**Privacy, On ValueScope's server.** "In the current release new searches are switched off. Search text you submit
reaches the server only so that it can reply, and it is not stored". This matches `website-first.ts:34-52`.

**Privacy, Contact form (C2).** The page adds: "The mailbox clean-up described below is not running yet either."
- The future-tense activated text is unchanged: monthly clean-up after at least three calendar months, up to about
  four months in the mailbox, Gmail Trash up to 30 days, Google backups and legal hold.
- `[LEGAL REVIEW]` stays.

**Privacy, Who is responsible and your rights (C1).** Brand-only operator sentence, then: "You can ask to access,
correct or delete information we hold about you, including a message you sent, by using the contact form. We will
handle such requests as required by applicable law."
- No response deadline is given.
- `[LEGAL REVIEW]` stays.

**Unchanged from M41:**
- C3: short conditional text.
- C4, C5, C6.
- C7: operator, acceptable use, effective date and L1.
- C8: plus the inactive Amazon template.
- About: brand-only operator line, contact form only.

No contradictions were found between Privacy, Terms, About and Affiliate. The no-advice, no-affiliation and operator
wording agree across them.

## 3. Review markers remaining (trust pages)
**`[OWNER REVIEW]`: 1.** It is on the inactive Amazon template; any future activation is undecided.

**`[LEGAL REVIEW]`: 8.**

| Page | Marked sections |
|---|---|
| Privacy | Operator identity and privacy rights; contact retention, including the legal hold |
| Terms | C4 not-advice; C5 accuracy; C6 trademarks; L1 liability |
| Affiliate | Future disclosure; template |

**Unchanged:**
- The trust-page "Editorial draft, pending owner review" banners stay until the legal content is approved.
- The ten articles stay unchanged, with no banners and with their eCFR and FDA sources.

## 4. Remaining legal uncertainties (qualified counsel)
1. **Brand-only identification:** is "an individual operating under the ValueScope name" adequate as the controller and
   operator statement (CalOPPA N3; N1, N5) and under future programme terms (U8)?
   - If it is not, counsel advises a non-personal route, such as an entity or a registered agent.
   - The identity is not disclosed in the meantime.
2. **Assumed-name registration (N4):** is a filing for "ValueScope" required where the operator lives? The answer
   depends on the jurisdiction, and the location stays private.
3. **L1 enforceability:** browsewrap assent, consumer-law limits on exclusions, and whether to pair L1 with "as is" (L2)
   or drop it (L3) (N5). L1 is not represented as effective.
4. **G1 implications:** with no clause, default conflict-of-laws rules and forum apply. Consumer and privacy statutes
   apply by visitor location anyway (N5).
5. **Rights and retention:**
   - which statutory rights regime applies, if any;
   - whether the Gmail clean-up and Trash expiry serve as the disposal procedure (N1);
   - breach analysis for sensitive message bodies (N8);
   - the scope of legal holds.
6. **Other:** disclaimer effect (N5), nominative fair use and label-photo copyright (N7), commerce status (N2), ADA
   (N6), full-mode reassessment with the B6 classes (N9).

## 5. Tests
- **Web suite:** 505/505 passed (25 files). `npm run typecheck` is clean and `npm run build` succeeds. The m37 identity guard was re-run after the build.
- **New M42 tests (`m37-legal.test.tsx`):**
  - storage timing and the "only the ranked pair is sent" wording;
  - no stale timing claims;
  - the clean-up is inactive;
  - the rights wording has no deadline;
  - searches are switched off.
- **Existing tests:**
  - `search-page.test.tsx` covers the shared-link write (`/search?…&num=&den=`).
  - The m37 identity guard covers 19 routes, metadata and `dist`.
  - The article hash-lock and eCFR tests are unchanged.
- **Known baseline:** the M20 fixture-hash secrets-scan failure in the full Worker suite is pre-existing, documented
  separately and untouched. The Worker was not changed.

## 6. Final publication checklist (owner)
1. **[ ] Counsel review.** Counsel reviews §4. The owner approves the final clauses. A later milestone removes the
   `[LEGAL REVIEW]` markers and the trust-page draft banners.
2. **[ ] Contact delivery** (`docs/m36-owner-actions.md`):
   - a verified Gmail destination, the `CONTACT_EMAIL` binding and the matching private `CONTACT_TO_ADDRESS`;
   - a redeploy and one end-to-end test, with Gmail delivery and Reply-To checked.

   *Update 2026-10-21:* no paid sending-domain onboarding is needed in this account. A live test on the temporary
   Worker returned 202 and was delivered. The production code fix (an explicit recipient) is local and not deployed.

   This is required, because the form is the only rights channel. Until then the form stays fail-closed.
3. **[x] Gmail retention** (`docs/m38-gmail-retention.md`), owner-confirmed by 2026-10-22:
   - labels and the filter;
   - `inspectDryRun`, one manual live run (0 threads trashed) and the monthly trigger, all verified.

   The first scheduled run still needs checking. The C2 sentences change to the present tense only after production
   contact delivery is also live and verified (see `docs/m43-deployment-readiness.md` §3).
4. **[ ] `PUBLICATION_DATE`** in `web/src/site/publication.ts`: set it to the launch date, then rebuild and redeploy
   (owner).
5. **[ ] Domain.** Attach the domain and the `www` redirect, then run the smoke tests (M35 plan §G, §I).

## 7. QA and GO/NO-GO
- **QA:** see the M42 entry in `docs/agent-log.md`. A QA PASS is not legal sign-off.
- **Technical: GO.** Website-first, empty catalog, fail-closed contact, no server storage.
- **Publication: NO-GO** until checklist items 1-4 are done. Item 5 is the publication step itself.
