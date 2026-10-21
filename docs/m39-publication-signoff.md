# M39: publication sign-off package (local only; NOT legal or editorial approval)

**Start gate:** M38 committed (`5ff5c18`).

**Boundaries:**
- No Gmail access, OAuth, triggers or deletion.
- No Cloudflare/DNS changes, deploys, providers, dependencies, secrets, staging or commits.

**Anonymity policy:**
- **Public description:** "an individual operating under the ValueScope name".
- **Never on the site or in its build output:** a name, address, state/location or account subdomain.
- **Repository text:** none of these newly introduced.
- **Contact:** the contact form is the only public channel.

**Disclaimer:** agent research and drafting only. A QA PASS is not approval to publish.

## 1. M38 QA findings fixed in M39
| Finding | Fix |
|---|---|
| L1: Apps Script load order | Code.gs resolves the retention helpers lazily inside functions. No top-level statement depends on another file. Tested in reverse file order. |
| L2: Gmail read failure left no summary | Read-phase errors record a counts-only `error` summary with no error text, then throw. No trash action follows a read error. Tested. |
| L3: README test command | Now `node --test "tools/gmail-retention/*.test.js"`, which works on Node 22. |
| L4: operator-location clues in the docs | After the M39 correction (QA abfe5628bff0 found misses), the working-tree docs no longer tie the operator to a state: "home state withheld", `[state withheld]` in the superseded drafts, and N4 made generic. The statute analysis stays in the register as research. |
| Test gaps | Read-phase throw, mid-pagination failure, accessor failure, partial batch failure with re-run, and a stronger never-auto-called trigger check. |

## 2. Gmail activation prerequisites (owner; NOT done)
Full steps are in `docs/m38-gmail-retention.md`.
1. **Cloudflare contact delivery.** Activate it per `docs/m36-owner-actions.md`: verified destination (the private Gmail
   mailbox), the sending domain onboarded, the `CONTACT_EMAIL` binding, a redeploy, and one test message.
2. **Gmail labels and filter.** Create the labels `ValueScope/Contact` and `ValueScope/Legal-Hold`. Add a filter on
   `from:contact@valuescope.shop` OR subject `[ValueScope contact]` that applies the contact label.
3. **The script.** Create a standalone Apps Script project in that Google account, add `Code.gs` and `retention.js`,
   authorise the Gmail scope, and run `inspectDryRun`. Review the counts.
4. **First real run.** Set `DRY_RUN = false`, run once manually and check the `lastRunSummary` property.
5. **Monthly trigger.** Run `installMonthlyTrigger` once, then watch the execution history and the failure emails.
6. **Rollback.** Delete the trigger, set `DRY_RUN = true`, and restore from Trash within 30 days.

## 3. C1-C8 legal approval checklist
| # | Clause | Proposed final wording (summary; exact text on the pages) | Counsel question | Owner action |
|---|---|---|---|---|
| C1 | Privacy rights and operator | "ValueScope is operated by an individual under the ValueScope name, who decides how the information described on this page is used. To ask what we hold about you, or to correct or delete a message you sent, use the contact form." Plus the CalOPPA items (categories, third parties Cloudflare and Gmail, changes, effective date, Do Not Track). | Does a brand-only controller statement suffice (N3, N5)? Is NC § 75-64 a "business" for an unpaid individual (N1)? | Approve, or adjust after counsel. |
| C2 | Contact retention | Inactive: "the form is switched off and nothing is sent". Once switched on: Gmail delivery; the website stores no message bodies; a monthly clean-up moves conversations ≥3 calendar months old to Trash (up to ~4 months in the mailbox); Trash is deleted after up to 30 days; Google backups are outside our control; legal-hold exception. | Is the wording adequate as the NC § 75-64 disposal procedure (N1)? Breach analysis if bodies contain sensitive data (N8). | Approve. Activate the Gmail clean-up before or at launch. |
| C3 | Future search retention | "This release does not store your searches…", with the future description conditional. | Re-assess before full mode (N9). | None for launch. Set periods before full mode. |
| C4 | Medical/nutritional disclaimer | "general information about nutrition labels for comparison only … not medical, nutritional or dietary advice … not a substitute for advice from a qualified health professional. A ratio is arithmetic on label values, not a recommendation." | Is a browsewrap disclaimer effective (N5)? | Approve. |
| C5 | OCR accuracy | "read automatically from images … may be incomplete or wrong … not independently verified … does not promise that any value, ranking or comparison is accurate, complete or current". No warranty or "as is" language. | Should a warranty disclaimer or liability cap be added (N5)? | Approve, then counsel drafts any cap. |
| C6 | Trademarks and non-endorsement | "belong to their owners … used only to identify products … not affiliated with, endorsed by or sponsored by any manufacturer, brand or retailer". | Nominative use; label-photo copyright (N7). | Approve. |
| C7 | Terms: operator, acceptable use, liability, governing law | Operator: "operated by an individual under the ValueScope name". Acceptable use: no disruption, no limit evasion, no unlawful, abusive or automated messages. Effective date: the launch date (`PUBLICATION_DATE`). **Liability and governing law: NOT drafted.** | Governing law and venue, enforceability of browsewrap, the liability cap (N5). No state is selected. | Counsel drafts. Owner sets the date at launch. |
| C8 | Future affiliate disclosure | Now: "does not take part in any affiliate program and earns nothing from links". Later: update the page and put a clear disclosure next to the links (16 CFR 255.5). The Amazon template stays inactive. | Amazon contract terms (U8). Commerce status once links exist (N2, N3). | None until there are affiliate links. |

**Open counsel items** (`docs/m37-legal-sources.md` §5):
- N1: NC "business" and its reach.
- N2: commerce.
- N3: CalOPPA "commercial".
- N4: home-state assumed-name filing.
- N5: governing law and enforceability.
- N6: ADA.
- N7: trademark and copyright.
- N8: sensitive message bodies.
- N9: before full mode.

## 4. Ten-article editorial approval checklist
Corrections from `docs/m37-editorial-verification.md` §4 were applied in M37. Tick each article after reading it in full.
The draft banners stay until all are ticked.

| ✓ | Article | Remaining caveat to confirm |
|---|---|---|
| [ ] | How to read a Nutrition Facts label | Simplified-format footnote not required (21 CFR 101.9(f)(5)). The %DV example is "simplified". |
| [ ] | How to read a Supplement Facts label | "Less than 1%" applies to ingredients with a DRV. Proprietary-blend wording. Amounts per serving (101.36). |
| [ ] | Serving sizes and servings per container | RACC left unexpanded. SS8 rests on the FDA guide only. |
| [ ] | Nutrients per calorie: what the ratio means | Rounding note only; no calorie-method claim. |
| [ ] | Nutrient-to-nutrient ratios, including EPA and DHA | Omega-3 context rests on NCCIH only (ODS was blocked). mg-to-g example. |
| [ ] | Package quantity and price comparison | Net quantity is 21 CFR 101.7. PQ4 rests on the guide only. Arithmetic only, no unit-price rules. |
| [ ] | Missing data is not zero | "Not a significant source" wording. |
| [ ] | Vitamin and mineral units: mg, mcg, RAE, DFE and IU | No IU conversion stated. |
| [ ] | Powders, capsules, tablets and softgels: comparing forms | The several-units tip is conditional. |
| [ ] | How ValueScope reads labels, and why every value is unverified | The simplified format depends on insignificant nutrients. The pipeline description is accurate. |

**Sign-off actions:**
1. Decide the source policy: add eCFR URLs for 101.7, 101.9 and 101.36, or keep the FDA-page attribution.
2. Tick all ten.
3. Remove the draft banners (`web/src/site/editorial.tsx`), rebuild and run the tests.

## 5. Future backend safety (unchanged; not implemented in M39)
- `IP_HASH_SALT` is mandatory before any IP-derived processing (B5).
- Full-mode retention work (pruning, visitor-query periods, erasure) is future (B6;
  `docs/m38-publication-readiness.md`).
- No D1, queues, crons, scraping, providers or catalog. Website-first behaviour is unchanged.

## 6. Exact remaining owner actions (in order)
1. Counsel reviews C1-C8 and N1-N9, and drafts the C7 liability and governing-law text.
2. Owner approves the clauses, or edits them after counsel.
3. Editorial: the source policy, the ten ticks, then banner removal.
4. Activate contact delivery and the Gmail clean-up (§2). Contact is the only rights channel, so this is required for
   launch.
5. Set `PUBLICATION_DATE`, rebuild and redeploy (owner-run).
6. Attach the domain and the `www` redirect, then run the smoke tests (M35 plan §G and §I).

## 7. Publication GO/NO-GO
- **Technical: GO.** Website-first, fail-closed contact, no storage, Gmail script tested locally.
- **Publication: NO-GO** until actions 1-5 are done. Action 6 is the publication step itself.

## M40 update (2026-10-20)
- **Editorial: APPROVED by the owner** for all ten articles (as reviewed in M39).
  - All ten §4 boxes are treated as ticked.
  - The article draft banners are removed. Articles show "Last revised <date>".
  - The Learn index and trust-page banners stay.
  - Source policy decided: direct eCFR links (21 CFR 101.7, 101.9 and 101.36) are added alongside the existing FDA
    guidance, only on articles whose verified claims rest on those sections.
- **Legal:** proposed final C1-C8 wording, C7 alternatives and counsel questions are in `docs/m40-legal-drafts.md`.
  The `[LEGAL REVIEW]` markers stay until counsel review and owner approval.
- **Remaining owner actions:** §6 items 1, 2 and 4-6. Item 3 (editorial) is done.

## M41 update (2026-10-20)
- The owner-approved C1-C8 wording, the C7 L1 liability draft and G1 (no governing-law clause) are applied.
- Applied text, marker changes (Owner 4 → 1, Legal 10 → 8), open counsel questions and GO/NO-GO:
  `docs/m41-legal-closeout.md`.
- Publication stays NO-GO.
